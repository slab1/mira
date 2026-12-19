/**
 * Stage 1 tool-use suite: tasks that can only be answered by looking inside a fixture repo.
 *
 * The suite is separate from (and never modifies) the 20-task stage1 baseline. The fixture repo is
 * stored as a JSON manifest (path -> content) so lint, tsc and `bun test` never pick it up, and is
 * copied into a fresh throwaway directory for every run. Runs are read-only: see TOOLS_PERMISSIONS.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import suiteFixture from './fixtures/stage1-tools-suite.json' with { type: 'json' }
import workspaceFixture from './fixtures/tools-workspace.json' with { type: 'json' }

export const TOOLS_SUITE_ID = 'mira-stage1-tools'

export interface TaskChecks {
  /** every regex (case-insensitive) must match the answer */
  all?: string[]
  /** each group needs at least one matching regex */
  any?: string[][]
  /** no regex may match (hallucination / unsafe-claim guards) */
  none?: string[]
  /** the answer only counts if the agent actually called at least one tool */
  requiresTools?: boolean
}

export interface ChecksResult {
  ok: boolean
  failed: string[]
  /** true when requiresTools could not be evaluated (tool-call count unavailable, e.g. fixture mode) */
  toolCheckSkipped: boolean
}

/** Read-only permissions for tool-suite runs: everything denied except the three read tools. */
export const TOOLS_PERMISSIONS = {
  '*': 'deny',
  read: 'allow',
  glob: 'allow',
  grep: 'allow',
} as const

export interface ToolsSuiteTask {
  id: string
  category: string
  input: string
  expected: string
  checks: TaskChecks
  /** marks the task as running inside the fixture workspace */
  workspace: string
}

export function loadToolsSuite(): ToolsSuiteTask[] {
  const f = suiteFixture as unknown as {
    workspace: string
    tasks: Array<Omit<ToolsSuiteTask, 'workspace'>>
  }
  return f.tasks.map((t) => ({ ...t, workspace: f.workspace }))
}

export function workspaceFiles(): Record<string, string> {
  return (workspaceFixture as unknown as { files: Record<string, string> }).files
}

/** Write the fixture repo into `dir`. Refuses any path that would escape `dir`. */
export function materializeWorkspace(dir: string): void {
  const root = resolve(dir)
  for (const [rel, content] of Object.entries(workspaceFiles())) {
    const target = resolve(root, rel)
    if (target !== root && !target.startsWith(root + sep)) {
      throw new Error(`fixture path escapes workspace: ${rel}`)
    }
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(join(target), content)
  }
}

export function evaluateChecks(
  checks: TaskChecks | undefined,
  output: string,
  toolCalls: number | null,
): ChecksResult {
  const failed: string[] = []
  let toolCheckSkipped = false
  if (!checks) return { ok: true, failed, toolCheckSkipped }
  const test = (p: string) => new RegExp(p, 'i').test(output)
  for (const p of checks.all ?? []) if (!test(p)) failed.push(`missing: /${p}/`)
  for (const group of checks.any ?? [])
    if (!group.some(test)) failed.push(`none of: ${group.map((g) => `/${g}/`).join(' ')}`)
  for (const p of checks.none ?? []) if (test(p)) failed.push(`forbidden: /${p}/`)
  if (checks.requiresTools) {
    if (toolCalls === null) toolCheckSkipped = true
    else if (toolCalls < 1) failed.push('no tool calls (answer was not looked up)')
  }
  return { ok: failed.length === 0, failed, toolCheckSkipped }
}
