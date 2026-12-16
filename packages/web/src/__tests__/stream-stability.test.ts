// @ts-nocheck
import { describe, expect, test } from 'bun:test'
import { createStableFlagMachine } from '../hooks/stableFlag'
import { assignClientKeys, keyed } from '../stores/message-keys'
import { groupIntoTurns } from '../components/turns'

function fakeTimers() {
  let now = 0
  let nextId = 1
  const pending = new Map<number, { at: number; fn: () => void }>()
  return {
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++
      pending.set(id, { at: now + ms, fn })
      return id
    },
    clearTimer: (id: number) => void pending.delete(id),
    advance(ms: number) {
      const end = now + ms
      for (;;) {
        const due = [...pending.entries()]
          .filter(([, t]) => t.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        pending.delete(due[0])
        now = due[1].at
        due[1].fn()
      }
      now = end
    },
  }
}

describe('stable flag machine', () => {
  const make = (t) =>
    createStableFlagMachine({ showDelayMs: 160, hideDelayMs: 120, ...t }, () => {})

  test('a condition that flips on and off inside the show delay never paints', () => {
    const t = fakeTimers()
    const m = make(t)
    m.update(true)
    t.advance(100)
    m.update(false)
    t.advance(1000)
    expect(m.value).toBe(false)
  })

  test('turns on after the delay and is held briefly after the condition clears', () => {
    const t = fakeTimers()
    const m = make(t)
    m.update(true)
    t.advance(159)
    expect(m.value).toBe(false)
    t.advance(2)
    expect(m.value).toBe(true)
    m.update(false)
    t.advance(100)
    expect(m.value).toBe(true)
    t.advance(30)
    expect(m.value).toBe(false)
  })

  test('re-asserting during the hide hold keeps it on (no blink)', () => {
    const t = fakeTimers()
    const m = make(t)
    m.update(true)
    t.advance(200)
    expect(m.value).toBe(true)
    m.update(false)
    t.advance(60)
    m.update(true)
    t.advance(500)
    expect(m.value).toBe(true)
  })

  test('onChange fires only on real transitions', () => {
    const t = fakeTimers()
    const seen: boolean[] = []
    const m = createStableFlagMachine({ showDelayMs: 10, hideDelayMs: 10, ...t }, (v) =>
      seen.push(v),
    )
    m.update(true)
    m.update(true)
    t.advance(50)
    m.update(false)
    t.advance(50)
    expect(seen).toEqual([true, false])
  })
})

describe('stable render keys across the optimistic -> server id swap', () => {
  const optimistic = [
    { ...keyed('tmp-1'), sessionId: 's', role: 'user', content: 'fix the bug', createdAt: '' },
    { ...keyed('asst-1'), sessionId: 's', role: 'assistant', content: 'working', createdAt: '' },
  ]
  const server = [
    { id: 'u-100', sessionId: 's', role: 'user', content: 'fix the bug', createdAt: '' },
    { id: 'a-101', sessionId: 's', role: 'assistant', content: 'working on it', createdAt: '' },
  ]

  test('server messages adopt the optimistic keys', () => {
    const out = assignClientKeys(optimistic, server)
    expect(out.map((m) => m.id)).toEqual(['u-100', 'a-101'])
    expect(out.map((m) => m.clientKey)).toEqual(['tmp-1', 'asst-1'])
  })

  test('the turn id does not change when ids are swapped, so the turn is not remounted', () => {
    const before = groupIntoTurns(optimistic, true).map((t) => t.id)
    const after = groupIntoTurns(assignClientKeys(optimistic, server), false).map((t) => t.id)
    expect(after).toEqual(before)
  })

  test('already-keyed messages keep their key on later reloads', () => {
    const first = assignClientKeys(optimistic, server)
    const second = assignClientKeys(first, server)
    expect(second.map((m) => m.clientKey)).toEqual(['tmp-1', 'asst-1'])
  })

  test('different text does not steal an optimistic key; unmatched messages key on their id', () => {
    const other = [{ ...server[0], content: 'something else' }, server[1]]
    const out = assignClientKeys(optimistic, other)
    expect(out[0].clientKey).toBe('u-100')
    expect(out[1].clientKey).toBe('a-101')
  })

  test('two identical prompts are claimed in order', () => {
    const prev = [
      { ...keyed('u-1'), sessionId: 's', role: 'user', content: 'go', createdAt: '' },
      { ...keyed('tmp-2'), sessionId: 's', role: 'user', content: 'go', createdAt: '' },
    ]
    const next = [
      { id: 'u-1', sessionId: 's', role: 'user', content: 'go', createdAt: '' },
      { id: 'u-2', sessionId: 's', role: 'user', content: 'go', createdAt: '' },
    ]
    expect(assignClientKeys(prev, next).map((m) => m.clientKey)).toEqual(['u-1', 'tmp-2'])
  })
})
