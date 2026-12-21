import { describe, expect, test } from 'bun:test'
import { playbookPatchTargets } from './patch-targets.js'

describe('playbookPatchTargets', () => {
  test('collects ---/+++ paths, strips a/ b/, ignores /dev/null', () => {
    const d =
      '--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+x\n--- a/src/old.ts\n+++ /dev/null\n'
    expect(playbookPatchTargets(d).sort()).toEqual(['src/new.ts', 'src/old.ts'])
  })
  test('collects git headers, rename/copy and Index lines', () => {
    const d =
      'Index: lib/x.ts\ndiff --git a/a.ts b/b.ts\nrename from a.ts\nrename to c.ts\ncopy to d.ts\n'
    expect(playbookPatchTargets(d).sort()).toEqual(['a.ts', 'b.ts', 'c.ts', 'd.ts', 'lib/x.ts'])
  })
  test('tab-separated timestamps are trimmed; text with no headers yields nothing', () => {
    expect(playbookPatchTargets('--- a/x.ts\t2024-01-01\n')).toEqual(['x.ts'])
    expect(playbookPatchTargets('hello')).toEqual([])
  })
})

describe('playbookPatchTargets resists pathological input', () => {
  test('long tab runs finish quickly', () => {
    const evil = `--- ${'\t'.repeat(50_000)}x\nIndex:\t${'\t'.repeat(50_000)}\ncopy\tto\t${'\t'.repeat(50_000)}\n`
    const t0 = Date.now()
    playbookPatchTargets(evil)
    expect(Date.now() - t0).toBeLessThan(200)
  })
  test('a huge number of lines is capped, not scanned without bound', () => {
    const many = '--- a/x.ts\n'.repeat(200_000)
    const t0 = Date.now()
    expect(playbookPatchTargets(many)).toEqual(['x.ts'])
    expect(Date.now() - t0).toBeLessThan(1000)
  })
})

describe('header variants', () => {
  test('tab after marker is still a header', () => {
    expect(playbookPatchTargets('---\tb/config/x.ts\n+++\tb/config/x.ts\n')).toEqual([
      'config/x.ts',
    ])
  })
  test('four-dash and five-plus lines are content, not headers', () => {
    expect(playbookPatchTargets('----x\n+++++y\n')).toEqual([])
  })
})

describe('proof regression checks', () => {
  test('scoped_diff_verified rejects absolute patch targets even when cwd is inside allowlist', async () => {
    const { evaluatePlaybookProof } = await import('./proof.js')
    const bundle = await evaluatePlaybookProof({
      sessionID: 's-abs',
      playbook: {
        id: 'pb-abs',
        version: '1.0.0',
        title: 't',
        category: 'development',
        state: 'approved',
        preflight: {
          dimensions: [],
          requiredFields: [],
          riskTier: 'low',
          explainStopTemplate: '',
        },
        toolbox: {
          permissionsCap: 'standard',
          leanProfile: false,
          allowedTools: [],
          deniedTools: [],
          bashAllowlist: [],
          pathAllowlist: ['src'],
        },
        steps: [],
        proof: {
          requiredChecks: ['scoped_diff_verified'],
          failMissionOnUnverified: true,
        },
        metadata: { triggers: [], negativeTriggers: [] },
        instructions: '',
      },
      playbookHash: 'h',
      mutatingToolCallCount: 1,
      toolCalls: [
        {
          tool: 'patch',
          args: {
            cwd: 'src',
            patch: '--- /etc/passwd\n+++ /etc/passwd\n@@ -1 +1 @@\n-a\n+b\n',
          },
          status: 'ok',
        },
      ],
      cwd: '/repo',
    })
    const checks = JSON.parse(bundle.checksJson) as Record<string, boolean>
    expect(checks['scoped_diff_verified']).toBe(false)
  })

  test('zero_mutations preserves null gitDiffEmpty and distinguishes unavailable evidence', async () => {
    const { evaluatePlaybookProof } = await import('./proof.js')
    const bundle = await evaluatePlaybookProof({
      sessionID: 's-unk',
      playbook: {
        id: 'pb-unk',
        version: '1.0.0',
        title: 't',
        category: 'audit',
        state: 'approved',
        preflight: {
          dimensions: [],
          requiredFields: [],
          riskTier: 'low',
          explainStopTemplate: '',
        },
        toolbox: {
          permissionsCap: 'readonly',
          leanProfile: true,
          allowedTools: [],
          deniedTools: [],
          bashAllowlist: [],
          pathAllowlist: [],
        },
        steps: [],
        proof: {
          requiredChecks: ['zero_mutations'],
          failMissionOnUnverified: true,
        },
        metadata: { triggers: [], negativeTriggers: [] },
        instructions: '',
      },
      playbookHash: 'h',
      mutatingToolCallCount: 0,
      toolCalls: [],
      cwd: '/nonexistent-no-git-dir-for-test',
    })
    const checks = JSON.parse(bundle.checksJson) as Record<string, boolean>
    const compliance = JSON.parse(bundle.toolComplianceJson) as {
      snapshotCount: number
      gitDiffEmpty: boolean | null
    }
    const risks = JSON.parse(bundle.unresolvedRisksJson) as string[]
    expect(checks['zero_mutations']).toBe(false)
    expect(compliance.snapshotCount).toBe(-1)
    expect(compliance.gitDiffEmpty).toBe(null)
    expect(risks[0]).toContain('unavailable')
  })
})

