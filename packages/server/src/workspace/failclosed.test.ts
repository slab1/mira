import { describe, test, expect } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getEffectiveIsolatedCwd, type AgentProjectContext } from './project-context.js'
import { assertDelegationIsolation } from './delegation-guard.js'
import { WorkspaceConfinementError, WorkspaceLifecycleError } from './permissions.js'

function ctxFor(root: string, selectedSubpath?: string): AgentProjectContext {
  return {
    projectId: 'p1',
    projectName: 'P1',
    repositoryRoot: root,
    selectedWorkingDirectory: root,
    selectedSubpath,
    workspaceId: 'ws1',
    isolatedWorkingDirectory: root,
    branch: 'b',
    baseCommit: 'c',
    rolePolicy: 'writable',
    autonomyLevel: 'L2',
  } as AgentProjectContext
}

describe('getEffectiveIsolatedCwd fails closed', () => {
  test('returns the selected folder when it exists, the root when none is selected', () => {
    const root = mkdtempSync(join(tmpdir(), 'mira-fc-'))
    try {
      mkdirSync(join(root, 'app'))
      expect(getEffectiveIsolatedCwd(ctxFor(root))).toBe(root)
      expect(getEffectiveIsolatedCwd(ctxFor(root, 'app'))).toBe(join(root, 'app'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a selected folder that disappeared is an error, not the workspace root', () => {
    const root = mkdtempSync(join(tmpdir(), 'mira-fc-'))
    try {
      expect(() => getEffectiveIsolatedCwd(ctxFor(root, 'gone'))).toThrow(WorkspaceLifecycleError)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a selected folder escaping the workspace is refused', () => {
    const root = mkdtempSync(join(tmpdir(), 'mira-fc-'))
    try {
      expect(() => getEffectiveIsolatedCwd(ctxFor(root, '../outside'))).toThrow(
        WorkspaceConfinementError,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('assertDelegationIsolation', () => {
  const prod = { NODE_ENV: 'production' } as NodeJS.ProcessEnv
  const dev = { NODE_ENV: 'test' } as NodeJS.ProcessEnv

  test('manager present: always fine', () => {
    expect(() =>
      assertDelegationIsolation({
        hasWorkspaceManager: true,
        agent: 'coder',
        explicitTarget: true,
        label: 't',
        env: prod,
      }),
    ).not.toThrow()
  })

  test('explicit project target without a manager is refused even in dev', () => {
    expect(() =>
      assertDelegationIsolation({
        hasWorkspaceManager: false,
        agent: 'researcher',
        explicitTarget: true,
        label: 't',
        env: dev,
      }),
    ).toThrow(WorkspaceLifecycleError)
  })

  test('writable agent without a manager is refused in production, allowed in dev', () => {
    const base = { hasWorkspaceManager: false, agent: 'coder', explicitTarget: false, label: 't' }
    expect(() => assertDelegationIsolation({ ...base, env: prod })).toThrow(WorkspaceLifecycleError)
    expect(() => assertDelegationIsolation({ ...base, env: dev })).not.toThrow()
  })

  test('read-only helper without a manager is allowed in production', () => {
    expect(() =>
      assertDelegationIsolation({
        hasWorkspaceManager: false,
        agent: 'researcher',
        explicitTarget: false,
        label: 't',
        env: prod,
      }),
    ).not.toThrow()
  })
})
