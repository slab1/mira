/**
 * Mira Patching — Verifier
 *
 * Shadow testing: apply patch to a temp copy, run checks, compare.
 * NEVER returns verified=true unconditionally (RCSI principle).
 *
 * Strategies (in priority order):
 *  1. TS/JS target → tsc --noEmit on shadow
 *  2. Markdown  → non-empty + frontmatter sanity
 *  3. Optional → bun test (when MIRA_SHADOW_RUN_TESTS=1) + eval pr tier
 *  4. Fallback → syntax check via Bun transpiler
 */

import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Patch } from './patcher.js'
import type { EvalReport } from '../eval/index.js'
import { applyChange } from './apply-change.js'
import { resolveMiraRepoRoot } from '../util/repo-root.js'
import { safeWorkspacePath } from '../storage/snapshot-paths.js'
import { resolveBunBinary } from '../../../shared/src/utils/paths.js'
import type { WorkspaceContext } from '../workspace/context.js'
import { evaluateIsolationPolicy } from '../workspace/isolation-policy.js'
import { ExecutionBoundary, type ProviderAvailability } from '../workspace/execution-boundary.js'

// ── Types ──────────────────────────────────────────────────────────

export interface VerifyResult {
  verified: boolean
  reason: string
  shadowOutput?: string
  evalReport?: EvalReport | null
}

export interface VerifierConfig {
  rootDir?: string
  runTests?: boolean
  runEval?: boolean
  timeoutMs?: number
  workspaceContext?: WorkspaceContext
  /**
   * Test seam: overrides ExecutionBoundary's sandbox-provider probe. When set,
   * runShell skips real docker/bwrap/sidecar/egress discovery and resolves
   * deterministically from the supplied availability. Production leaves this
   * undefined → real provider detection (unchanged behavior).
   */
  sandboxProbe?: () => ProviderAvailability
}

// ── Verifier ───────────────────────────────────────────────────────

export class Verifier {
  private config: {
    rootDir: string
    runTests: boolean
    runEval: boolean
    timeoutMs: number
    workspaceContext?: WorkspaceContext
    sandboxProbe?: () => ProviderAvailability
  }

  constructor(config: VerifierConfig = {}) {
    this.config = {
      rootDir: resolveMiraRepoRoot(config.rootDir),
      runTests: config.runTests ?? process.env.MIRA_SHADOW_RUN_TESTS === '1',
      runEval: config.runEval ?? false,
      timeoutMs: config.timeoutMs ?? 30_000,
      workspaceContext: config.workspaceContext,
      sandboxProbe: config.sandboxProbe,
    }
  }

  private requiresSandbox(): boolean {
    const ws = this.config.workspaceContext
    if (!ws) return false
    const policy = evaluateIsolationPolicy({
      executionProfile: ws.executionProfile,
      repositoryPath: ws.repositoryPath,
      trustClass: ws.trustClass,
      provenance: ws.provenance,
      isMiraCoreDev: ws.isMiraCoreDev,
      operation: 'shell',
    })
    return policy.requiresOsBoundary
  }

  /**
   * Shadow-test a patch: copy original → apply change → run verification.
   * Never unconditional.
   */
  async verify(patch: Patch): Promise<VerifyResult> {
    if (!patch.targetFile) {
      return { verified: false, reason: 'no targetFile — cannot verify file-less patch' }
    }
    const abs = safeWorkspacePath(
      resolve(this.config.rootDir, patch.targetFile),
      this.config.rootDir,
    )
    if (!abs) {
      return { verified: false, reason: `target outside rootDir: ${patch.targetFile}` }
    }
    const file = Bun.file(abs)
    if (!(await file.exists())) {
      return { verified: false, reason: `target not found: ${patch.targetFile}` }
    }

    const tmpDir = join(
      tmpdir(),
      `mira-patch-shadow-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
    )
    const { mkdirSync, rmSync, writeFileSync } = await import('node:fs')
    try {
      mkdirSync(tmpDir, { recursive: true })
      const original = await file.text()
      const shadowPath = join(tmpDir, `shadow_${patch.targetFile.replace(/\//g, '_')}`)
      const patched = applyChange(original, patch.change, patch.targetFile)
      writeFileSync(shadowPath, patched, 'utf-8')

      // Core checks: tsc / markdown
      const core = await this.runShadowChecks(shadowPath, patch, original)
      if (!core.verified) return core

      // Optional: bun test
      if (this.config.runTests) {
        const testResult = await this.runTests()
        if (!testResult.verified) return testResult
      }

      // Optional: eval pr tier (expensive, only when runEval=true)
      if (this.config.runEval) {
        const evalResult = await this.runEval()
        if (!evalResult.verified) return evalResult
        return {
          verified: true,
          reason: `shadow passed + tests + eval`,
          evalReport: evalResult.evalReport ?? undefined,
        }
      }

      return { verified: true, reason: core.reason }
    } catch (err) {
      return { verified: false, reason: `shadow error: ${String(err)}` }
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true })
      } catch {}
    }
  }

  /** Verify multiple patches sequentially */
  async verifyAll(patches: Patch[]): Promise<Array<Patch & { result: VerifyResult }>> {
    const out: Array<Patch & { result: VerifyResult }> = []
    for (const p of patches) {
      const result = await this.verify(p)
      out.push({ ...p, result })
    }
    return out
  }

  // ── Shadow checks ────────────────────────────────────────────────

  private async runShadowChecks(
    shadowPath: string,
    patch: Patch,
    _original: string,
  ): Promise<VerifyResult> {
    const target = patch.targetFile!

    // TS/JS files: tsc --noEmit on shadow, fallback to syntax check if tsc unavailable
    if (target.endsWith('.ts') || target.endsWith('.js')) {
      // Never spawn unsandboxed host tsc/npx in an untrusted or external workspace root
      if (this.requiresSandbox()) {
        const ok = await syntaxCheck(shadowPath)
        if (!ok) {
          return {
            verified: false,
            reason: 'syntax check failed (sandbox-safe transpiler)',
          }
        }
        return { verified: true, reason: 'shadow syntax passed (sandbox-safe transpiler)' }
      }
      try {
        const tscCmd = resolveTscCommand(this.config.rootDir ?? process.cwd())
        const proc = Bun.spawn([...tscCmd, '--noEmit', '--skipLibCheck', shadowPath], {
          cwd: this.config.rootDir,
          stdout: 'pipe',
          stderr: 'pipe',
        })
        // npx may hang offline — race with timeout, kill on expiry
        let exit: number | undefined
        let stderr = '',
          stdout = ''
        try {
          const timeoutMs = 2500
          const result = (await Promise.race([
            (async () => {
              const [sErr, sOut, e] = await Promise.all([
                new Response(proc.stderr).text().catch(() => ''),
                new Response(proc.stdout).text().catch(() => ''),
                proc.exited,
              ])
              return { sErr, sOut, e }
            })(),
            new Promise<never>((_, rej) =>
              setTimeout(() => rej(new Error('tsc_timeout')), timeoutMs),
            ),
          ])) as { sErr: string; sOut: string; e: number }
          stderr = result.sErr
          stdout = result.sOut
          exit = result.e
        } catch (err) {
          try {
            proc.kill()
          } catch {}
          // tsc timed out or failed to spawn → fallback to transpiler
          const ok = await syntaxCheck(shadowPath)
          if (!ok)
            return { verified: false, reason: `syntax check failed (tsc timeout): ${String(err)}` }
          return { verified: true, reason: 'shadow syntax passed (tsc timeout, used transpiler)' }
        }
        if (exit === undefined) exit = 1
        const combined = `${stderr}${stdout}`.toLowerCase()
        // tsc not installed (bunx fallback copies, missing binary) → syntax check instead
        const tscMissing =
          combined.includes('could not determine executable') ||
          combined.includes('not the tsc command') ||
          combined.includes('npm install typescript') ||
          combined.includes('not found') ||
          combined.includes('enoent') ||
          (exit !== 0 && combined.trim().length < 10)
        if (exit !== 0) {
          if (tscMissing) {
            const ok = await syntaxCheck(shadowPath)
            if (!ok)
              return {
                verified: false,
                reason: `syntax check failed (tsc unavailable): ${combined.slice(0, 400)}`,
              }
            return {
              verified: true,
              reason: 'shadow syntax passed (tsc unavailable, used transpiler)',
            }
          }
          return {
            verified: false,
            reason: `tsc failed (exit ${exit}): ${stderr.slice(0, 600)}`,
            shadowOutput: stderr,
          }
        }
      } catch (err) {
        const ok = await syntaxCheck(shadowPath)
        if (!ok) return { verified: false, reason: `syntax check failed: ${String(err)}` }
        return { verified: true, reason: 'shadow syntax passed (tsc threw, used transpiler)' }
      }
      return { verified: true, reason: 'shadow tsc passed' }
    }

    // Markdown prompts: ensure non-empty and not broken
    if (target.endsWith('.md')) {
      const content = await Bun.file(shadowPath)
        .text()
        .catch(() => '')
      if (content.length < 10) return { verified: false, reason: 'shadow markdown empty' }
      if (content.length > 500_000)
        return { verified: false, reason: 'shadow markdown suspiciously large' }
      return { verified: true, reason: 'shadow markdown non-empty' }
    }

    // Unknown type: syntax check via Bun transpiler
    const ok = await syntaxCheck(shadowPath)
    if (!ok) return { verified: false, reason: 'shadow syntax check failed' }
    return { verified: true, reason: 'shadow syntax passed' }
  }

  private async runTests(): Promise<VerifyResult> {
    if (this.config.workspaceContext && this.requiresSandbox()) {
      try {
        const outcome = await ExecutionBoundary.runShell(
          {
            command: 'bun test --timeout 15000',
            cwd: this.config.rootDir,
            workspaceContext: this.config.workspaceContext,
            writable: false,
            timeoutMs: this.config.timeoutMs,
          },
          this.config.sandboxProbe,
        )
        if (outcome.exitCode !== 0) {
          return {
            verified: false,
            reason: `sandboxed bun test failed (exit ${outcome.exitCode}): ${outcome.stderr.slice(0, 600)}`,
          }
        }
        return { verified: true, reason: `sandboxed bun test passed (${outcome.provider})` }
      } catch (err) {
        return {
          verified: false,
          reason: `sandboxed test run blocked (fail closed): ${err instanceof Error ? err.message : String(err)}`,
        }
      }
    }
    try {
      const proc = Bun.spawn([resolveBunBinary(), 'test', '--timeout', '15000'], {
        cwd: this.config.rootDir,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const exit = (await Promise.race([
        proc.exited,
        new Promise<number>((_, rej) => setTimeout(() => rej(new Error('test timeout')), 30_000)),
      ])) as number
      if (exit !== 0) {
        const stderr = await new Response(proc.stderr).text().catch(() => '')
        return {
          verified: false,
          reason: `bun test failed (exit ${exit}): ${stderr.slice(0, 600)}`,
        }
      }
      return { verified: true, reason: 'bun test passed' }
    } catch (err) {
      return { verified: false, reason: `test run error: ${String(err)}` }
    }
  }

  private async runEval(): Promise<VerifyResult & { evalReport?: EvalReport | null }> {
    try {
      const { EvalRunner } = await import('../eval/index.js')
      const runner = new EvalRunner()
      const report = await runner.run('pr')
      if (!report.passed) {
        return {
          verified: false,
          reason: `eval pr tier FAILED: ${report.tiers
            .filter((t) => !t.passed)
            .map((t) => t.summary)
            .join('; ')
            .slice(0, 400)}`,
          evalReport: report,
        }
      }
      return { verified: true, reason: 'eval pr tier passed', evalReport: report }
    } catch (err) {
      return { verified: false, reason: `eval error: ${String(err)}` }
    }
  }
}

// ── Helpers ────────────────────────────────────────────────────────

async function syntaxCheck(path: string): Promise<boolean> {
  try {
    const content = await Bun.file(path).text()
    if (content.length < 1) return false
    if (path.endsWith('.ts') || path.endsWith('.js')) {
      const t = new Bun.Transpiler({ loader: 'ts' })
      t.transformSync(content)
    }
    return true
  } catch {
    return false
  }
}

function resolveTscCommand(rootDir: string): string[] {
  const seeds = [rootDir, process.cwd(), import.meta.dir]
  const seen = new Set<string>()
  const bunBin = resolveBunBinary()
  for (const seed of seeds) {
    let dir = resolve(seed)
    for (let i = 0; i < 8; i++) {
      if (seen.has(dir)) break
      seen.add(dir)
      const tscJs = join(dir, 'node_modules', 'typescript', 'bin', 'tsc')
      if (existsSync(tscJs)) return [bunBin, tscJs]
      const tscBin = join(
        dir,
        'node_modules',
        '.bin',
        process.platform === 'win32' ? 'tsc.cmd' : 'tsc',
      )
      if (existsSync(tscBin)) return [tscBin]
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  const onPath = Bun.which('tsc')
  if (onPath) return [onPath]
  return ['npx', 'tsc']
}
