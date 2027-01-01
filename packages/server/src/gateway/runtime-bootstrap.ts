/**
 * Gateway — Server Startup Coordinator for Local `llama-server` Runtimes
 *
 * Ensures Mira's dual-slot loopback `llama-server` instances (`slm` on :11450
 * and `embed` on :11451) are installed (when explicitly configured or opted in)
 * and warmed automatically when the server starts or finishes installing the
 * verified runtime binary.
 */

import { totalmem } from 'node:os'
import type { MiraConfig } from '../types/index.js'
import { resetCapabilitiesCache } from './capabilities.js'
import {
  defaultDualLocalModelRunner,
  getMicroRunnerDefaults,
  type DualSlotLocalModelRunner,
  type LocalRunnerStatus,
} from './local-runner.js'
import { clearModelsCache } from './models.js'
import { ALLOWED_GGUF_FILENAME_RE } from './offline-catalog.js'
import { isOpaqueLocalModelId } from './local-model-registry.js'
import { detectOfflineModels, type OfflineInventory } from './offline-models.js'
import {
  defaultRuntimeInstaller,
  type ManagedRuntimeInstaller,
} from './runtime-installer.js'
import { log, warn } from '../util/logger.js'

export interface DesiredLlamaModels {
  slmModel: string | null
  embedModel: string | null
  hasExplicitLlamaSlot: boolean
  hasOnDiskGguf: boolean
}

export interface LocalRuntimeBootstrapDeps {
  config: MiraConfig
  env?: Record<string, string | undefined>
  cwd?: string
  homeDir?: string
  dualRunner?: Pick<DualSlotLocalModelRunner, 'ensureRunning' | 'status'>
  runtimeInstaller?: Pick<
    ManagedRuntimeInstaller,
    'getStatus' | 'startInstall' | 'waitForIdle'
  >
  detectOfflineFn?: () => OfflineInventory
  logFn?: (msg: string) => void
  warnFn?: (msg: string) => void
}

export interface LocalRuntimeBootstrapResult {
  action: 'disabled' | 'started' | 'installed-and-started' | 'install-failed' | 'skipped'
  installed: boolean
  slm: LocalRunnerStatus | null
  embed: LocalRunnerStatus | null
  error?: string
}

function extractSafeGgufFilenameOrId(rawModelId: string | undefined | null): string | null {
  const trimmed = (rawModelId ?? '').trim()
  if (!trimmed) return null
  const slash = trimmed.indexOf('/')
  let bare = trimmed
  if (slash > 0) {
    const provider = trimmed.slice(0, slash).trim().toLowerCase()
    if (provider !== 'llama-server' && provider !== 'llama-embed') {
      return null
    }
    bare = trimmed.slice(slash + 1).trim()
  }
  if (isOpaqueLocalModelId(bare)) return bare.toLowerCase()
  const withExt = bare.toLowerCase().endsWith('.gguf') ? bare : `${bare}.gguf`
  return ALLOWED_GGUF_FILENAME_RE.test(withExt) ? withExt : null
}

function normalizeOnDiskGgufFilename(name: string): string | null {
  const base = name.replace(/\\/g, '/').split('/').pop()?.trim() ?? ''
  if (!base) return null
  const withExt = base.toLowerCase().endsWith('.gguf') ? base : `${base}.gguf`
  return ALLOWED_GGUF_FILENAME_RE.test(withExt) ? withExt : null
}

function isEmbeddingArtifact(entry: OfflineInventory['onDiskModels'][number]): boolean {
  return entry.isEmbedding === true || entry.family === 'embed'
}

function fitsInRamBudget(sizeBytes: number | null | undefined, maxRamBytes: number): boolean {
  if (sizeBytes === null || sizeBytes === undefined || sizeBytes <= 0) return true
  // Model weights + KV cache headroom (~1.4x file size)
  return sizeBytes * 1.4 <= maxRamBytes
}

function scoreEmbedCandidate(entry: OfflineInventory['onDiskModels'][number]): number {
  let score = 0
  if (entry.isEmbedding) score += 20
  if (entry.embeddingLength && entry.embeddingLength > 0) score += 10
  if (/arctic|bge|nomic|minilm|gte|embeddinggemma/i.test(entry.name)) score += 15
  if (/q8_0|fp16|f16/i.test(entry.name)) score += 5
  return score
}

function scoreChatCandidate(entry: OfflineInventory['onDiskModels'][number]): number {
  let score = 0
  if (entry.hasChatTemplate) score += 25
  if (/instruct|chat|coder|it\b/i.test(entry.name)) score += 15
  if (entry.family === 'reasoning') score += 10
  if (entry.contextLength && entry.contextLength >= 4096) score += 8
  // Prefer richer fitting model size up to a sensible ceiling for local RAM
  const mb = (entry.sizeBytes ?? 0) / (1024 * 1024)
  score += Math.min(40, Math.round(mb / 128))
  return score
}

/**
 * Determine which local GGUF models should run on `slm` (:11450) and `embed` (:11451).
 * Uses header-verified `isEmbedding` metadata (never booting an embedder on the chat port),
 * respects RAM headroom, prefers the best RAM-fitting chat model when `chat` runs locally,
 * and picks the smallest micro-model when only utility slots (`compact`/`classify`/`extract`)
 * use the local runtime.
 */
export function resolveDesiredLlamaModels(
  config: MiraConfig,
  inventory: OfflineInventory,
  env: Record<string, string | undefined> = process.env,
  opts?: { totalRamGb?: number },
): DesiredLlamaModels {
  const onDiskGgufs = inventory.onDiskModels
    .filter((m) => m.format === 'gguf')
    .map((m) => ({
      entry: m,
      filename: normalizeOnDiskGgufFilename(m.name),
    }))
    .filter((item): item is { entry: (typeof inventory.onDiskModels)[number]; filename: string } =>
      Boolean(item.filename),
    )

  const onDiskByLower = new Map<string, string>()
  const onDiskById = new Map<string, string>()
  for (const item of onDiskGgufs) {
    const lower = item.filename.toLowerCase()
    if (!onDiskByLower.has(lower)) {
      onDiskByLower.set(lower, item.filename)
    }
    if (item.entry.id) {
      onDiskById.set(item.entry.id.toLowerCase(), item.filename)
    }
  }

  const resolveMatch = (key: string): string | undefined =>
    isOpaqueLocalModelId(key) ? onDiskById.get(key.toLowerCase()) : onDiskByLower.get(key.toLowerCase())

  const slots = config.routing?.slots ?? {}
  const slmSlotCandidates = [slots.chat, slots.compact, slots.classify, slots.extract, slots.reasoning]
  const embedSlotCandidates = [slots.embed]

  let hasExplicitLlamaSlot = false
  let slmModel: string | null = null
  for (const candidate of slmSlotCandidates) {
    const key = extractSafeGgufFilenameOrId(candidate)
    if (!key) continue
    hasExplicitLlamaSlot = true
    const matched = resolveMatch(key)
    if (matched) {
      slmModel = matched
      break
    }
  }

  let embedModel: string | null = null
  for (const candidate of embedSlotCandidates) {
    const key = extractSafeGgufFilenameOrId(candidate)
    if (!key) continue
    hasExplicitLlamaSlot = true
    const matched = resolveMatch(key)
    if (matched) {
      embedModel = matched
      break
    }
  }

  const allowAutoPickOnDisk = env.MIRA_AUTO_START_ON_DISK_GGUF !== '0'
  if (allowAutoPickOnDisk && onDiskGgufs.length > 0) {
    const totalRamGb =
      opts?.totalRamGb !== undefined && Number.isFinite(opts.totalRamGb) && opts.totalRamGb > 0
        ? opts.totalRamGb
        : totalmem() / 1024 ** 3
    // Reserve headroom for OS + Node/Bun + embedder
    const slmRamBudgetBytes = Math.max(256 * 1024 * 1024, totalRamGb * 0.55 * 1024 ** 3)
    const embedRamBudgetBytes = Math.max(128 * 1024 * 1024, totalRamGb * 0.25 * 1024 ** 3)

    if (!slmModel) {
      const chatPool = onDiskGgufs.filter((item) => !isEmbeddingArtifact(item.entry))
      const fittingChat = chatPool.filter((item) =>
        fitsInRamBudget(item.entry.sizeBytes, slmRamBudgetBytes),
      )
      const candidates = fittingChat.length > 0 ? fittingChat : chatPool
      const chatPolicy = config.routing?.slotPolicy?.chat
      const preferQualityChat =
        chatPolicy === 'local-only' ||
        (Boolean(slots.chat) && Boolean(extractSafeGgufFilenameOrId(slots.chat))) ||
        (!slots.compact && !slots.classify && !slots.extract && chatPool.some((c) => c.entry.hasChatTemplate))

      const picked = [...candidates].sort((a, b) => {
        if (preferQualityChat) {
          const scoreDiff = scoreChatCandidate(b.entry) - scoreChatCandidate(a.entry)
          if (scoreDiff !== 0) return scoreDiff
        }
        return (
          (a.entry.sizeBytes ?? Number.MAX_SAFE_INTEGER) -
          (b.entry.sizeBytes ?? Number.MAX_SAFE_INTEGER)
        )
      })[0]
      if (picked) slmModel = picked.filename
    }

    if (!embedModel) {
      const embedPool = onDiskGgufs.filter((item) => isEmbeddingArtifact(item.entry))
      const fittingEmbed = embedPool.filter((item) =>
        fitsInRamBudget(item.entry.sizeBytes, embedRamBudgetBytes),
      )
      const candidates = fittingEmbed.length > 0 ? fittingEmbed : embedPool
      const pickedEmbed = [...candidates].sort((a, b) => {
        const scoreDiff = scoreEmbedCandidate(b.entry) - scoreEmbedCandidate(a.entry)
        if (scoreDiff !== 0) return scoreDiff
        return (
          (a.entry.sizeBytes ?? Number.MAX_SAFE_INTEGER) -
          (b.entry.sizeBytes ?? Number.MAX_SAFE_INTEGER)
        )
      })[0]
      if (pickedEmbed) embedModel = pickedEmbed.filename
    }
  }

  return {
    slmModel,
    embedModel,
    hasExplicitLlamaSlot,
    hasOnDiskGguf: onDiskGgufs.length > 0,
  }
}

/** Start configured/on-disk `llama-server` SLM and Embed slots idempotently. */
export async function startConfiguredLocalRunners(
  deps: LocalRuntimeBootstrapDeps,
): Promise<{ slm: LocalRunnerStatus | null; embed: LocalRunnerStatus | null }> {
  const env = deps.env ?? process.env
  const dualRunner = deps.dualRunner ?? defaultDualLocalModelRunner
  const logFn = deps.logFn ?? log
  const warnFn = deps.warnFn ?? warn

  const inventory = deps.detectOfflineFn
    ? deps.detectOfflineFn()
    : detectOfflineModels({
        env,
        cwd: deps.cwd,
        homeDir: deps.homeDir,
        extraDirs: deps.config.routing?.modelDirs,
        includeSystemBinDirs: true,
        bypassCache: true,
      })

  const { slmModel, embedModel } = resolveDesiredLlamaModels(deps.config, inventory, env)
  const extraDirs = deps.config.routing?.modelDirs

  let slmStatus: LocalRunnerStatus | null = null
  let embedStatus: LocalRunnerStatus | null = null

  if (slmModel) {
    try {
      const micro = getMicroRunnerDefaults(slmModel, 'slm')
      const totalRamGb = totalmem() / 1024 ** 3
      const slmOptions =
        totalRamGb <= 8
          ? { ctxSize: 4096, kvCacheType: 'q8_0' as const, ...micro }
          : micro
      slmStatus = await dualRunner.ensureRunning({
        slot: 'slm',
        runtime: 'llama-server',
        model: slmModel,
        extraDirs,
        readyTimeoutMs: 30_000,
        ...slmOptions,
      })
      if (slmStatus.healthy) {
        logFn(`llama-server [slm] ready on ${slmStatus.baseURL} (${slmModel})`)
      } else {
        warnFn(
          `llama-server [slm] started for ${slmModel} but did not report healthy: ${slmStatus.lastError ?? 'timeout'}`,
        )
      }
    } catch (err) {
      warnFn(
        `llama-server [slm] skipped for ${slmModel}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  if (embedModel) {
    try {
      const micro = getMicroRunnerDefaults(embedModel, 'embed')
      embedStatus = await dualRunner.ensureRunning({
        slot: 'embed',
        runtime: 'llama-server',
        model: embedModel,
        embeddingMode: true,
        extraDirs,
        readyTimeoutMs: 12_000,
        ...micro,
      })
      if (embedStatus.healthy) {
        logFn(`llama-server [embed] ready on ${embedStatus.baseURL} (${embedModel})`)
      } else {
        warnFn(
          `llama-server [embed] started for ${embedModel} but did not report healthy: ${embedStatus.lastError ?? 'timeout'}`,
        )
      }
    } catch (err) {
      warnFn(
        `llama-server [embed] skipped for ${embedModel}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  clearModelsCache()
  resetCapabilitiesCache()
  return { slm: slmStatus, embed: embedStatus }
}

/**
 * Bootstrap local `llama-server` on server startup:
 * - If `llama-server` is already installed, start configured/on-disk `.gguf` runners immediately.
 * - If missing, automatically install the pinned verified binary when configured in `routing.slots`,
 *   when `.gguf` files already exist on disk, or when `MIRA_AUTO_INSTALL_LOCAL_RUNTIME=1`, then start.
 */
export async function bootstrapLocalLlamaServers(
  deps: LocalRuntimeBootstrapDeps,
): Promise<LocalRuntimeBootstrapResult> {
  const env = deps.env ?? process.env
  if (env.MIRA_AUTO_START_LOCAL_RUNNER === '0') {
    return { action: 'disabled', installed: false, slm: null, embed: null }
  }

  const runtimeInstaller = deps.runtimeInstaller ?? defaultRuntimeInstaller
  const logFn = deps.logFn ?? log
  const warnFn = deps.warnFn ?? warn

  const runtimeStatus = runtimeInstaller.getStatus()
  if (runtimeStatus.installed) {
    const { slm, embed } = await startConfiguredLocalRunners(deps)
    return {
      action: slm || embed ? 'started' : 'skipped',
      installed: true,
      slm,
      embed,
    }
  }

  const inventory = deps.detectOfflineFn
    ? deps.detectOfflineFn()
    : detectOfflineModels({
        env,
        cwd: deps.cwd,
        homeDir: deps.homeDir,
        extraDirs: deps.config.routing?.modelDirs,
        includeSystemBinDirs: true,
        bypassCache: true,
      })
  const desired = resolveDesiredLlamaModels(deps.config, inventory, env)
  const shouldAutoInstall =
    runtimeStatus.supported &&
    env.MIRA_AUTO_INSTALL_LOCAL_RUNTIME !== '0' &&
    (desired.hasExplicitLlamaSlot ||
      desired.hasOnDiskGguf ||
      env.MIRA_AUTO_INSTALL_LOCAL_RUNTIME === '1')

  if (!shouldAutoInstall) {
    return { action: 'skipped', installed: false, slm: null, embed: null }
  }

  try {
    logFn(`installing verified llama-server (${runtimeStatus.releaseTag}) for local runtime…`)
    runtimeInstaller.startInstall()
    await runtimeInstaller.waitForIdle()
    const afterStatus = runtimeInstaller.getStatus()
    if (!afterStatus.installed) {
      const errMsg = afterStatus.job?.error || afterStatus.job?.detail || 'runtime install failed'
      warnFn(`llama-server auto-install did not complete: ${errMsg}`)
      return {
        action: 'install-failed',
        installed: false,
        slm: null,
        embed: null,
        error: errMsg,
      }
    }
    const { slm, embed } = await startConfiguredLocalRunners(deps)
    return {
      action: 'installed-and-started',
      installed: true,
      slm,
      embed,
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    warnFn(`llama-server auto-install error: ${msg}`)
    return {
      action: 'install-failed',
      installed: false,
      slm: null,
      embed: null,
      error: msg,
    }
  }
}
