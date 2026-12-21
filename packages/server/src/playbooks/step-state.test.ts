import { describe, test, expect } from 'bun:test'
import { replayStepState, unfinishedSteps } from './step-state.js'

const ok = (tool: string) => ({ tool, args: {}, result: 'ok', status: 'ok' })
const bad = (tool: string) => ({ tool, args: {}, result: 'x', status: 'error' })
const refused = (tool: string) => ({ tool, args: {}, result: { ok: false }, status: 'ok' })

const steps = [
  { id: 'inspect', requiredTools: ['read', 'grep'] },
  { id: 'note' },
  { id: 'review', requiredTools: ['review_coverage'] },
]

describe('replayStepState', () => {
  test('completes steps in order; a step without requiredTools is unverifiable', () => {
    const r = replayStepState(steps, [ok('read'), ok('grep'), ok('review_coverage')])
    expect(r.map((x) => x.state)).toEqual(['completed', 'unverifiable', 'completed'])
    expect(unfinishedSteps(r)).toEqual([])
  })

  test('a later tool called early does not complete the later step', () => {
    const r = replayStepState(steps, [ok('review_coverage'), ok('read'), ok('grep')])
    expect(r.map((x) => x.state)).toEqual(['completed', 'unverifiable', 'incomplete'])
  })

  test('failed and refused calls never satisfy a step', () => {
    const r = replayStepState(steps, [bad('read'), refused('grep')])
    expect(r[0].state).toBe('failed')
    expect(r[0].reason).toContain('read')
    expect(r[2].state).toBe('pending')
  })

  test('partial progress is incomplete and blocks later steps', () => {
    const r = replayStepState(steps, [ok('read')])
    expect(r.map((x) => x.state)).toEqual(['incomplete', 'unverifiable', 'pending'])
    expect(unfinishedSteps(r).map((x) => x.id)).toEqual(['inspect', 'review'])
  })

  test('a retry after a failure completes the step', () => {
    const r = replayStepState(steps.slice(0, 1), [bad('read'), ok('read'), ok('grep')])
    expect(r[0].state).toBe('completed')
  })

  test('no calls: every verifiable step is unfinished', () => {
    expect(unfinishedSteps(replayStepState(steps, [])).length).toBe(2)
  })
})
