/**
 * Output Normalization & Ephemeral Variable Masking (Gap 37)
 *
 * Strips volatile runtime metadata from tool outputs (test runs, lints, git diffs)
 * before ingestion into LLM context or caching:
 *  - Timestamps & ISO dates
 *  - Process IDs (`pid 12345`)
 *  - Absolute host paths (`/app/applet/packages/server/...` -> `[WORKSPACE_ROOT]/...`)
 *  - Execution durations (`123ms`, `4.5s`)
 *  - Port numbers in local URLs (`http://localhost:3000` -> `http://localhost:[PORT]`)
 */

export interface NormalizeOptions {
  workspaceRoot?: string
  maskPort?: boolean
}

const ISO_TIMESTAMP_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g
const DURATION_RE = /\b\d+(?:\.\d+)?(?:ms|s)\b/g
const PID_RE = /\bpid\s+\d+\b/gi
const PORT_RE = /\b(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)):(\d+)\b/g

/**
 * Normalize non-deterministic elements from tool output text.
 */
export function normalizeToolOutput(text: string, opts: NormalizeOptions = {}): string {
  if (!text) return text
  let out = text

  // 1. Mask ISO timestamps
  out = out.replace(ISO_TIMESTAMP_RE, '[TIMESTAMP]')

  // 2. Mask execution durations
  out = out.replace(DURATION_RE, '[DURATION]')

  // 3. Mask process IDs
  out = out.replace(PID_RE, 'pid [PID]')

  // 4. Mask local host ports if enabled
  if (opts.maskPort !== false) {
    out = out.replace(PORT_RE, '$1:[PORT]')
  }

  // 5. Normalize absolute host paths to [WORKSPACE_ROOT]
  const root = opts.workspaceRoot ?? process.cwd()
  if (root && root.length > 3) {
    const normalizedRoot = root.replace(/\\/g, '/')
    // Replace both forward and backslash variations
    out = out.split(normalizedRoot).join('[WORKSPACE_ROOT]')
    const winRoot = normalizedRoot.replace(/\//g, '\\')
    if (winRoot !== normalizedRoot) {
      out = out.split(winRoot).join('[WORKSPACE_ROOT]')
    }
  }

  return out
}
