const enc = new TextEncoder()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const log: string[] = []
const msgs: any[] = []
const session = {
  id: 's1',
  title: 'Flash test',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  model: 'mock/model',
}
let seq = 0
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } })
const sse = (gen: (send: (id: boolean, ev: string, d: unknown) => void) => Promise<void>) =>
  new Response(
    new ReadableStream({
      async start(c) {
        const send = (withId: boolean, ev: string, d: unknown) => {
          seq++
          c.enqueue(
            enc.encode(
              `${withId ? `id: st1:${seq}\n` : ''}event: ${ev}\ndata: ${JSON.stringify({ stream_id: 'st1', event_sequence: seq, message_id: 'a1', conversation_id: 's1', ...(d as object) })}\n\n`,
            ),
          )
        }
        await gen(send)
        c.close()
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  )
Bun.serve({
  port: 4199,
  idleTimeout: 60,
  async fetch(req) {
    const u = new URL(req.url)
    const p = u.pathname
    log.push(`${req.method} ${p}`)
    if (p === '/__log') return json(log)
    if (p === '/auth/token' || p === '/__mira/token') return json({ token: 'x' })
    if (p === '/session' && req.method === 'GET') return json([session])
    if (p === '/session' && req.method === 'POST') return json(session)
    if (p === '/session/s1') return json(session)
    if (p === '/session/s1/message') return json(msgs)
    if (p === '/session/s1/stream/status')
      return json({ sessionId: 's1', activeStream: null, pendingQuestions: [] })
    if (p === '/session/s1/queue') return json([])
    if (p === '/session/s1/prompt' && req.method === 'POST') {
      const body: any = await req.json().catch(() => ({}))
      const text = body.prompt ?? body.text ?? body.message ?? 'hi'
      msgs.push({
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        content: text,
        createdAt: new Date().toISOString(),
      })
      return sse(async (send) => {
        send(true, 'stream_status', { status: 'running' })
        await sleep(300)
        send(true, 'step_start', { step: 1 })
        await sleep(500)
        send(true, 'tool_call', { toolCallID: 't1', tool: 'read', args: { path: 'a.ts' } })
        send(true, 'tool_execute', { toolCallID: 't1', tool: 'read' })
        await sleep(600)
        send(true, 'tool_result', { toolCallID: 't1', tool: 'read', result: 'ok', isError: false })
        await sleep(400)
        let acc = ''
        for (let i = 0; i < 40; i++) {
          const t = `word${i} `
          acc += t
          send(true, 'text_delta', { text: t })
          await sleep(60)
        }
        send(true, 'finish', {})
        msgs.push({
          id: 'a1',
          sessionId: 's1',
          role: 'assistant',
          content: acc,
          createdAt: new Date().toISOString(),
        })
        send(true, 'stream_status', { status: 'completed' })
      })
    }
    if (p === '/health' || p.endsWith('/health')) return json({ ok: true })
    if (p.includes('/jobs')) return json([])
    if (p.startsWith('/config') || p.includes('provider')) return json({})
    if (req.headers.get('upgrade') === 'websocket') return new Response('no', { status: 426 })
    return json([])
  },
})
console.log('mock up')
