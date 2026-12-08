import { describe, expect, test, afterEach } from 'bun:test'
import { Bus } from './index.js'

describe('Bus monotonic sequence numbers and catch-up', () => {
  const bus = new Bus()

  afterEach(() => {
    bus.clear()
  })

  test('assigns strictly monotonic sequence numbers on publish()', () => {
    const received: number[] = []
    const unsub = bus.subscribeAll((ev) => {
      if (typeof ev.sequence === 'number') received.push(ev.sequence)
    })

    bus.publish({ type: 'session.created', payload: { id: 's1' }, timestamp: Date.now() })
    bus.publish({ type: 'message.created', sessionID: 's1', payload: { id: 'm1' }, timestamp: Date.now() })
    bus.publish({ type: 'todo.updated', sessionID: 's1', payload: [], timestamp: Date.now() })
    unsub()

    expect(received).toEqual([1, 2, 3])
    expect(bus.currentSequence()).toBe(3)
  })

  test('recent() supports sinceSequence catch-up filtering', () => {
    bus.publish({ type: 'session.created', payload: { id: 's1' }, timestamp: Date.now() })
    bus.publish({ type: 'message.created', sessionID: 's1', payload: { id: 'm1' }, timestamp: Date.now() })
    bus.publish({ type: 'message.updated', sessionID: 's1', payload: { id: 'm1' }, timestamp: Date.now() })
    bus.publish({ type: 'todo.updated', sessionID: 's1', payload: [], timestamp: Date.now() })

    const missed = bus.recent(50, undefined, 2)
    expect(missed.map((e) => e.sequence)).toEqual([3, 4])
    expect(missed.map((e) => e.type)).toEqual(['message.updated', 'todo.updated'])

    bus.clear()
    expect(bus.currentSequence()).toBe(0)
    expect(bus.recent(50)).toEqual([])
  })
})
