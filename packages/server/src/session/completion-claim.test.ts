import { describe, expect, test } from 'bun:test'
import {
  claimsFileChange,
  MUTATING_TOOLS,
  toolResultSucceeded,
  UNVERIFIED_EDIT_NOTE,
  unverifiedEditNote,
} from './completion-claim.js'

describe('completion-claim guard', () => {
  test.each([
    'The fix has been applied. roundCents now uses Math.round.',
    "I've changed Math.floor to Math.round.",
    'I have successfully updated src/util/money.ts.',
    'Let me fix it. The fix is confirmed and in place.',
    'The change was made on line 4.',
    "I'll change Math.floor to Math.round. The fix is confirmed.",
  ])('flags a claimed change: %s', (t) => {
    expect(claimsFileChange(t)).toBe(true)
    expect(unverifiedEditNote(t, 0)).toBe(UNVERIFIED_EDIT_NOTE)
  })

  test.each([
    'I could not edit the file (read-only). Proposed diff: -Math.floor +Math.round.',
    'The bug is on line 4 of src/util/money.ts; change Math.floor to Math.round.',
    'It was fixed upstream in v2.1.',
    'No changes were made.',
  ])('does not flag: %s', (t) => {
    expect(unverifiedEditNote(t, 0)).toBeNull()
  })

  test('a successful write-type call clears the flag', () => {
    expect(unverifiedEditNote('The fix has been applied.', 1)).toBeNull()
  })

  test('does not double-append', () => {
    const t = `The fix has been applied.\n\n${UNVERIFIED_EDIT_NOTE}`
    expect(unverifiedEditNote(t, 0)).toBeNull()
  })

  test('mutating set covers write-type tools and bash', () => {
    for (const n of ['write', 'edit', 'patch', 'bash']) expect(MUTATING_TOOLS.has(n)).toBe(true)
    expect(MUTATING_TOOLS.has('read')).toBe(false)
  })

  test('refused or errored tool results do not count as success', () => {
    expect(toolResultSucceeded({ isError: false, result: { ok: true, replaced: 1 } })).toBe(true)
    expect(toolResultSucceeded({ isError: false, result: { ok: false, error: 'no match' } })).toBe(
      false,
    )
    expect(toolResultSucceeded({ isError: false, result: { error: 'denied' } })).toBe(false)
    expect(toolResultSucceeded({ isError: true, result: { ok: true } })).toBe(false)
    expect(toolResultSucceeded({ isError: false, result: 'done' })).toBe(true)
  })
})
