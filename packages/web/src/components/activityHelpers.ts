/**
 * Pure helper functions for ActivityPanel grouping and approval filtering.
 * Kept free of JSX so bun unit tests can import them directly.
 */

export interface GroupableTodo {
  id: string
  status: string
}

export interface GroupableEntry {
  id: string
  timestamp: number
}

export interface ActivityStepGroup<T extends GroupableTodo, E extends GroupableEntry> {
  id: string
  todo: T
  entries: E[]
}

/**
 * Distribute activity entries proportionally/chronologically across todos
 * instead of dumping every entry into a single in_progress bucket.
 */
export function groupEntriesByTodo<T extends GroupableTodo, E extends GroupableEntry>(
  todos: T[],
  entries: E[],
  cache?: Map<string, ActivityStepGroup<T, E>>,
): ActivityStepGroup<T, E>[] {
  if (todos.length === 0) return []

  const groups: ActivityStepGroup<T, E>[] = todos.map((todo) => {
    const existing = cache?.get(todo.id)
    if (existing) {
      existing.todo = todo
      existing.entries = []
      return existing
    }
    const created: ActivityStepGroup<T, E> = { id: todo.id, todo, entries: [] }
    cache?.set(todo.id, created)
    return created
  })

  if (entries.length === 0) return groups

  // Chronological order so earlier actions map to earlier steps.
  const sorted = [...entries].sort((a, b) => a.timestamp - b.timestamp)
  const completedCount = todos.filter((t) => t.status === 'completed').length
  const runningIdx = todos.findIndex((t) => t.status === 'in_progress')

  // Active ceiling: never assign historical work to future pending todos past the active step
  const maxStepIdx =
    runningIdx >= 0
      ? runningIdx
      : completedCount > 0
        ? Math.min(todos.length - 1, completedCount - 1)
        : 0

  const bucketCount = maxStepIdx + 1
  for (let i = 0; i < sorted.length; i++) {
    const targetIdx =
      bucketCount === 1 ? 0 : Math.min(maxStepIdx, Math.floor((i * bucketCount) / sorted.length))
    groups[targetIdx].entries.push(sorted[i])
  }

  return groups
}

export interface MergeableEntry {
  id: string
  tool: string
  type: 'tool_call' | 'tool_result' | 'reasoning'
  input?: unknown
  output?: unknown
  raw?: unknown
}

/**
 * Extract the step identifier from a reasoning activity entry when present.
 */
export function extractReasoningStep(entry: Pick<MergeableEntry, 'id' | 'type' | 'raw'>): string | null {
  if (entry.type !== 'reasoning') return null
  const raw = (entry.raw && typeof entry.raw === 'object' ? entry.raw : null) as
    | Record<string, unknown>
    | null
  if (raw) {
    if (raw.step !== undefined && raw.step !== null) return String(raw.step)
    const args =
      raw.args && typeof raw.args === 'object' ? (raw.args as Record<string, unknown>) : null
    if (args?.step !== undefined && args.step !== null) return String(args.step)
    if (typeof raw.toolCallID === 'string') {
      const m = /^reasoning-step-(.+)$/.exec(raw.toolCallID)
      if (m) return m[1]
    }
  }
  const idMatch = /^live-reasoning-(.+)$/.exec(entry.id)
  if (idMatch) return idMatch[1]
  return null
}

function normalizeReasoningText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (value === undefined || value === null) return ''
  return String(value).trim()
}

/**
 * Merge persisted activity entries with live SSE entries without dropping
 * distinct reasoning blocks or colliding on 'reasoning:undefined'.
 */
export function mergeActivityEntries<E extends MergeableEntry>(persisted: E[], live: E[]): E[] {
  const result: E[] = [...persisted]
  const seenToolKeys = new Set<string>()
  const seenReasoningTexts = new Set<string>()
  const seenLiveReasoningIds = new Set<string>()

  for (const e of persisted) {
    if (e.type === 'reasoning') {
      const norm = normalizeReasoningText(e.output)
      if (norm) seenReasoningTexts.add(norm)
    } else {
      seenToolKeys.add(`${e.tool}:${JSON.stringify(e.input)}`)
    }
  }

  for (const le of live) {
    if (le.type === 'reasoning') {
      if (seenLiveReasoningIds.has(le.id)) continue
      const norm = normalizeReasoningText(le.output)
      if (norm && seenReasoningTexts.has(norm)) continue
      seenLiveReasoningIds.add(le.id)
      if (norm) seenReasoningTexts.add(norm)
      result.push(le)
      continue
    }
    const key = `${le.tool}:${JSON.stringify(le.input)}`
    if (!seenToolKeys.has(key)) {
      seenToolKeys.add(key)
      result.push(le)
    }
  }

  return result
}

