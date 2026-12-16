import { describe, expect, test } from 'bun:test'
import {
  consumeChatSseStream,
  isTerminalChatSseEvent,
  parseChatSseFrame,
  runChatResumeLoop,
} from '../src/chatSse'

describe('Mira chat SSE frames', () => {
  test('reads delta from the actual text_delta event/data shape', () => {
    expect(parseChatSseFrame('event: text_delta\ndata: {"delta":"hello Mira"}')).toEqual({
      type: 'delta',
      text: 'hello Mira',
    })
  })

  test('supports CRLF and multiple data lines', () => {
    expect(
      parseChatSseFrame('event: text_delta\r\ndata: {\r\ndata: "delta":"hello"\r\ndata: }\r\n'),
    ).toEqual({ type: 'delta', text: 'hello' })
  })

  test('extracts id, reasoning, tool events, permissions, doom_loop, aborted, and stream_status', () => {
    const reasoning = parseChatSseFrame(
      'id: s1:1\nevent: reasoning_delta\ndata: {"delta":"thinking..."}',
    )
    expect(reasoning?.id).toBe('s1:1')
    expect(reasoning?.type).toBe('reasoning_delta')
    expect(reasoning?.text).toBe('thinking...')

    const toolCall = parseChatSseFrame(
      'id: s1:2\nevent: tool_call\ndata: {"name":"read","args":{"path":"a.ts"}}',
    )
    expect(toolCall?.id).toBe('s1:2')
    expect(toolCall?.type).toBe('tool_call')
    expect(toolCall?.text).toContain('read')

    const toolExec = parseChatSseFrame(
      'id: s1:3\nevent: tool_execute\ndata: {"name":"read","toolCallID":"tc1"}',
    )
    expect(toolExec?.type).toBe('tool_execute')
    expect(toolExec?.text).toContain('Running read')

    const toolRes = parseChatSseFrame(
      'id: s1:4\nevent: tool_result\ndata: {"name":"read","result":{"ok":true}}',
    )
    expect(toolRes?.type).toBe('tool_result')
    expect(toolRes?.text).toContain('read completed')

    const perm = parseChatSseFrame(
      'id: s1:5\nevent: permission_ask\ndata: {"tool":"bash","toolCallID":"tc2","nonce":"n1"}',
    )
    expect(perm?.type).toBe('permission_ask')
    expect(perm?.text).toContain('bash')

    const doom = parseChatSseFrame(
      'id: s1:6\nevent: doom_loop\ndata: {"tool":"bash","reason":"3x repeat"}',
    )
    expect(doom?.type).toBe('doom_loop')
    expect(doom?.text).toContain('3x repeat')

    const aborted = parseChatSseFrame('id: s1:7\nevent: aborted\ndata: {"reason":"user cancelled"}')
    expect(aborted?.type).toBe('aborted')
    expect(isTerminalChatSseEvent(aborted!)).toBe(true)

    const termStatus = parseChatSseFrame(
      'id: s1:8\nevent: stream_status\ndata: {"status":"completed"}',
    )
    expect(termStatus?.type).toBe('stream_status')
    expect(isTerminalChatSseEvent(termStatus!)).toBe(true)
  })

  test('consumeChatSseStream tracks lastEventId and terminal completion', async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('id: st1:1\nevent: text_delta\ndata: {"delta":"hi"}\n\n'))
        controller.enqueue(
          encoder.encode('id: st1:2\nevent: stream_status\ndata: {"status":"completed"}\n\n'),
        )
        controller.close()
      },
    })
    const events: string[] = []
    const res = await consumeChatSseStream(stream, (ev) => events.push(ev.type))
    expect(events).toEqual(['delta', 'stream_status'])
    expect(res).toEqual({ lastEventId: 'st1:2', sawTerminal: true })
  })

  test('parses stream_resync_required, stream_overflow, terminal error, and deduplicates replayed sequences', async () => {
    const resync = parseChatSseFrame(
      'id: st2:9\nevent: stream_resync_required\ndata: {"stream_id":"st2","reason":"replay_window_expired"}',
    )
    expect(resync?.type).toBe('stream_resync_required')
    expect(resync?.text).toContain('replay_window_expired')

    const overflow = parseChatSseFrame(
      'event: stream_overflow\ndata: {"code":"SUBSCRIBER_QUEUE_OVERFLOW"}',
    )
    expect(overflow?.type).toBe('stream_overflow')

    const termErr = parseChatSseFrame(
      'id: st2:10\nevent: error\ndata: {"error":"boom","terminal":true}',
    )
    expect(termErr?.type).toBe('error')
    expect(isTerminalChatSseEvent(termErr!)).toBe(true)

    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'id: st2:5\nevent: stream_resync_required\ndata: {"stream_id":"st2","reason":"replay_window_expired"}\n\n',
          ),
        )
        controller.enqueue(encoder.encode('id: st2:3\nevent: text_delta\ndata: {"delta":"A"}\n\n'))
        controller.enqueue(
          encoder.encode('id: st2:3\nevent: text_delta\ndata: {"delta":"DUP"}\n\n'),
        )
        controller.enqueue(encoder.encode('id: st2:4\nevent: text_delta\ndata: {"delta":"B"}\n\n'))
        controller.enqueue(
          encoder.encode('id: st2:5\nevent: error\ndata: {"error":"fatal","terminal":true}\n\n'),
        )
        controller.close()
      },
    })
    const seen: Array<{ type: string; text: string }> = []
    const res = await consumeChatSseStream(stream, (ev) =>
      seen.push({ type: ev.type, text: ev.text }),
    )
    expect(seen.map((e) => `${e.type}:${e.text}`)).toEqual([
      'stream_resync_required:Stream resync required (replay_window_expired)',
      'delta:A',
      'delta:B',
      'error:fatal',
    ])
    expect(res).toEqual({ lastEventId: 'st2:5', sawTerminal: true })
  })
})

describe('runChatResumeLoop (REG-08: resume without a terminal event)', () => {
  const noSleep = async () => {}
  const base = () => ({
    progress: { lastEventId: 'st1:5', streamId: 'st1', sawTerminal: false } as any,
    signal: new AbortController().signal,
    sleep: noSleep,
    onEvent: () => {},
  })

  test('404 on resume with a terminal server status reconciles instead of quietly completing', async () => {
    const verified: string[] = []
    const o = base()
    await runChatResumeLoop({
      ...o,
      resume: async () => ({ ok: false, status: 404, statusText: 'Not Found', body: null }),
      fetchStatus: async () => ({ activeStream: { status: 'interrupted' } }),
      onVerifiedTerminal: (s) => verified.push(s),
    })
    expect(verified).toEqual(['interrupted'])
    expect(o.progress.sawTerminal).toBe(true)
  })

  test('404 with a still-running or unknown status throws instead of resolving', async () => {
    for (const status of [{ activeStream: { status: 'running' } }, null]) {
      const o = base()
      await expect(
        runChatResumeLoop({
          ...o,
          resume: async () => ({ ok: false, status: 404, statusText: 'Not Found', body: null }),
          fetchStatus: async () => status as any,
          onVerifiedTerminal: () => {},
        }),
      ).rejects.toThrow(/STREAM_RECOVERY_EXHAUSTED/)
      expect(o.progress.sawTerminal).toBe(false)
    }
  })

  test('three 200 responses that close early without a terminal event never resolve cleanly', async () => {
    let calls = 0
    const o = base()
    await expect(
      runChatResumeLoop({
        ...o,
        resume: async () => {
          calls++
          return { ok: true, status: 200, statusText: 'OK', body: new Response('').body }
        },
        fetchStatus: async () => ({ activeStream: { status: 'running' } }),
        onVerifiedTerminal: () => {},
      }),
    ).rejects.toThrow(/STREAM_RECOVERY_EXHAUSTED/)
    expect(calls).toBe(3)
  })

  test('a resume that delivers the terminal event resolves without a status lookup', async () => {
    let looked = false
    const o = base()
    const enc = new TextEncoder()
    const body = new ReadableStream({
      start(c) {
        c.enqueue(
          enc.encode(
            'id: st1:6\nevent: stream_status\ndata: {"status":"completed","stream_id":"st1","event_sequence":6}\n\n',
          ),
        )
        c.close()
      },
    })
    await runChatResumeLoop({
      ...o,
      resume: async () => ({ ok: true, status: 200, statusText: 'OK', body }),
      fetchStatus: async () => {
        looked = true
        return null
      },
      onVerifiedTerminal: () => {},
    })
    expect(o.progress.sawTerminal).toBe(true)
    expect(looked).toBe(false)
  })

  test('an aborted signal stops quietly (user cancel is not a recovery failure)', async () => {
    const ac = new AbortController()
    ac.abort()
    const o = { ...base(), signal: ac.signal }
    await runChatResumeLoop({
      ...o,
      resume: async () => {
        throw new Error('should not be called')
      },
      fetchStatus: async () => null,
      onVerifiedTerminal: () => {},
    })
  })
})
