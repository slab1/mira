/**
 * Routes — Offline Model Catalog, Download Manager & Purpose Assignment
 *
 * Exposes hardware-aware model discovery, admin-gated safe downloads (Ollama
 * loopback pull or allowlisted HTTPS GGUF into MIRA_MODELS_DIR / ~/models),
 * and purpose-slot assignment (`routing.slots` & `routing.slotPolicy`).
 */

import type { Context, Hono } from 'hono'
import { adminGate, type AdminGateDeps } from '../auth/admin-gate.js'
import { getConfig, saveConfig } from '../config/index.js'
import type { BusEvent, MiraConfig } from '../types/index.js'
import {
  CAPABILITY_SLOTS,
  CAPABILITY_SLOT_POLICIES,
  describeCapabilities,
  resetCapabilitiesCache,
  type CapabilitySlot,
  type CapabilitySlotPolicy,
} from '../gateway/capabilities.js'
import {
  clearModelsCache,
  discoverLocalProviders,
  type DiscoveredLocalProvider,
} from '../gateway/models.js'
import {
  detectOfflineModels,
  normalizeModelDirPath,
  resetOfflineModelCache,
} from '../gateway/offline-models.js'
import { defaultLocalModelRegistry } from '../gateway/local-model-registry.js'
import {
  buildCatalogStatusList,
  findCatalogEntry,
  getMachineHardwareInfo,
  OFFLINE_MICRO_BUNDLES,
} from '../gateway/offline-catalog.js'
import {
  createSqliteOfflineDownloadJobStore,
  OfflineModelDownloader,
  type OfflineDownloadJob,
  type OfflineDownloadMethod,
} from '../gateway/offline-downloader.js'
import type { MiraDB } from '../storage/db.js'
import {
  defaultDualLocalModelRunner,
  DualSlotLocalModelRunner,
  getMicroRunnerDefaults,
  LocalModelRunner,
  type LocalRunnerKvCacheType,
  type LocalRunnerRuntime,
  type LocalRunnerSlot,
} from '../gateway/local-runner.js'
import {
  runCoordinatedOfflineTask,
  runOfflineEvalSuite,
  type LoopbackEmbedderEndpoint,
  type LoopbackSlmEndpoint,
  type OfflinePipelineCandidate,
  type OfflineTaskMode,
} from '../gateway/offline-pipeline.js'
import type { OfflineCatalogEntry } from '../gateway/offline-catalog.js'
import {
  defaultRuntimeInstaller,
  type ManagedRuntimeInstaller,
} from '../gateway/runtime-installer.js'
import { startConfiguredLocalRunners } from '../gateway/runtime-bootstrap.js'

export type OfflineModelRoutesOpts = AdminGateDeps & {
  db?: MiraDB
  bus?: { publish: <T>(e: BusEvent<T>) => void }
  gateway?: {
    syncFromConfig?: (cfg: MiraConfig) => void
    registry?: {
      providersHealth?: () => unknown
    }
  }
  downloader?: OfflineModelDownloader
  localRunner?: LocalModelRunner
  dualRunner?: DualSlotLocalModelRunner
  runtimeInstaller?: ManagedRuntimeInstaller
  customCatalog?: readonly OfflineCatalogEntry[]
  getLocalProviders?: () => Promise<DiscoveredLocalProvider[]>
  cwd?: string
}

const VALID_METHODS = new Set<OfflineDownloadMethod>(['auto', 'ollama', 'gguf'])

export function mountOfflineModelRoutes(
  app: Hono<{ Variables: { requestId: string } }>,
  opts?: OfflineModelRoutesOpts,
) {
  const cwd = opts?.cwd ?? process.cwd()

  const publishUpdated = (merged: MiraConfig) => {
    try {
      opts?.gateway?.syncFromConfig?.(merged)
    } catch {}
    resetCapabilitiesCache()
    clearModelsCache()
    try {
      opts?.bus?.publish({
        type: 'config.updated',
        payload: { config: merged },
        timestamp: Date.now(),
      })
    } catch {}
  }

  let jobStore: ReturnType<typeof createSqliteOfflineDownloadJobStore> | undefined
  if (!opts?.downloader && opts?.db?.sqlite) {
    try {
      jobStore = createSqliteOfflineDownloadJobStore(opts.db)
      defaultLocalModelRegistry.attachDatabase(opts.db)
    } catch {
      jobStore = undefined
    }
  }

  const downloader =
    opts?.downloader ??
    new OfflineModelDownloader({
      cwd,
      jobStore,
      customCatalog: opts?.customCatalog,
      getConfig: () => getConfig(cwd) as MiraConfig,
      saveConfig: (patch) => saveConfig(patch, 'project', cwd),
      onConfigUpdated: publishUpdated,
    })
  const dualRunner = opts?.dualRunner ?? defaultDualLocalModelRunner
  const legacySingleRunner = opts?.localRunner
  const runtimeInstaller = opts?.runtimeInstaller ?? defaultRuntimeInstaller
  let activeCoordinateRuns = 0
  const MAX_CONCURRENT_COORDINATE = 2

  app.get('/models/offline/catalog', async (c: Context) => {
    const cfg = getConfig(cwd) as MiraConfig
    const hardware = getMachineHardwareInfo({ extraDirs: cfg.routing?.modelDirs, cwd })
    const localProviders = opts?.getLocalProviders
      ? await opts.getLocalProviders()
      : await discoverLocalProviders({ timeoutMs: 500 })
    const refresh = c.req.query('refresh') === '1'
    const inventory = detectOfflineModels({
      extraDirs: cfg.routing?.modelDirs,
      bypassCache: refresh,
    })
    const catalog = buildCatalogStatusList({
      hardware,
      localProviders,
      onDiskModels: inventory.onDiskModels,
      slotBindings: cfg.routing?.slots,
      customEntries: opts?.customCatalog,
    })
    const runnerSlots = await dualRunner.status({ probe: false })
    const primaryRunner = legacySingleRunner
      ? await legacySingleRunner.status({ probe: false })
      : runnerSlots.slots.slm
    return c.json({
      ok: true,
      hardware,
      catalog,
      bundles: OFFLINE_MICRO_BUNDLES,
      onDiskModels: inventory.onDiskModels,
      registeredModels: defaultLocalModelRegistry.listPublic(),
      installedRuntimes: inventory.installedRuntimes,
      scanSources: inventory.scanSources ?? [],
      runner: primaryRunner,
      runnerSlots: runnerSlots.slots,
      managedRuntime: runtimeInstaller.getStatus(),
      downloads: downloader.listJobs(),
      slotBindings: cfg.routing?.slots ?? {},
      slotPolicies: cfg.routing?.slotPolicy ?? {},
      localRuntimes: localProviders.map((rt) => ({
        id: rt.id,
        name: rt.name,
        reachable: rt.reachable,
        modelCount: rt.models.length,
        models: rt.models.map((m) => ({ id: m.id, name: m.name })),
      })),
    })
  })

  app.get('/models/offline/paths', (c: Context) => {
    const denied = adminGate(c, opts, 'viewing configured offline model scan paths')
    if (denied) return denied

    const cfg = getConfig(cwd) as MiraConfig
    const refresh = c.req.query('refresh') === '1'
    const modelDirs = Array.isArray(cfg.routing?.modelDirs) ? cfg.routing.modelDirs : []
    const inventory = detectOfflineModels({
      extraDirs: modelDirs,
      bypassCache: refresh,
    })
    return c.json({
      ok: true,
      modelDirs,
      scanSources: inventory.scanSources ?? [],
      onDiskModels: inventory.onDiskModels,
      installedRuntimes: inventory.installedRuntimes,
    })
  })

  app.post('/models/offline/paths', async (c: Context) => {
    const denied = adminGate(c, opts, 'updating offline model scan paths')
    if (denied) return denied

    const body = (await c.req.json().catch(() => null)) as {
      path?: unknown
      paths?: unknown
    } | null
    if (!body) {
      return c.json({ ok: false, error: 'request body must be valid JSON' }, 400)
    }

    const cfg = getConfig(cwd) as MiraConfig
    const existing = Array.isArray(cfg.routing?.modelDirs) ? [...cfg.routing.modelDirs] : []
    let nextDirs: string[]

    if (body.paths !== undefined) {
      if (!Array.isArray(body.paths)) {
        return c.json({ ok: false, error: 'paths must be an array of directory strings' }, 400)
      }
      const normalized: string[] = []
      for (const raw of body.paths) {
        if (typeof raw !== 'string') {
          return c.json({ ok: false, error: 'each path must be a string' }, 400)
        }
        const norm = normalizeModelDirPath(raw, { cwd })
        if (!norm) {
          return c.json({ ok: false, error: `invalid directory path: ${raw.slice(0, 80)}` }, 400)
        }
        if (!normalized.includes(norm)) normalized.push(norm)
      }
      if (normalized.length > 20) {
        return c.json({ ok: false, error: 'maximum of 20 custom model directories allowed' }, 400)
      }
      nextDirs = normalized
    } else if (typeof body.path === 'string') {
      const norm = normalizeModelDirPath(body.path, { cwd })
      if (!norm) {
        return c.json({ ok: false, error: 'path must be a valid non-empty directory path' }, 400)
      }
      nextDirs = existing.includes(norm) ? existing : [...existing, norm]
      if (nextDirs.length > 20) {
        return c.json({ ok: false, error: 'maximum of 20 custom model directories allowed' }, 400)
      }
    } else {
      return c.json({ ok: false, error: 'provide path or paths' }, 400)
    }

    try {
      const merged = await saveConfig(
        { routing: { modelDirs: nextDirs } } as Partial<MiraConfig>,
        'project',
        cwd,
      )
      publishUpdated(merged)
      resetOfflineModelCache()
      const inventory = detectOfflineModels({ extraDirs: nextDirs, bypassCache: true })
      return c.json({
        ok: true,
        modelDirs: nextDirs,
        scanSources: inventory.scanSources ?? [],
        onDiskModels: inventory.onDiskModels,
        installedRuntimes: inventory.installedRuntimes,
      })
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.delete('/models/offline/paths', async (c: Context) => {
    const denied = adminGate(c, opts, 'removing offline model scan path')
    if (denied) return denied

    const queryPath = c.req.query('path')
    const body = !queryPath
      ? ((await c.req.json().catch(() => null)) as { path?: unknown } | null)
      : null
    const rawTarget =
      typeof queryPath === 'string' && queryPath.trim()
        ? queryPath
        : typeof body?.path === 'string'
          ? body.path
          : ''
    if (!rawTarget.trim()) {
      return c.json({ ok: false, error: 'path is required' }, 400)
    }
    const normTarget = normalizeModelDirPath(rawTarget, { cwd })
    const cfg = getConfig(cwd) as MiraConfig
    const existing = Array.isArray(cfg.routing?.modelDirs) ? cfg.routing.modelDirs : []
    const nextDirs = existing.filter((entry) => {
      if (entry === rawTarget.trim()) return false
      if (normTarget && normalizeModelDirPath(entry, { cwd }) === normTarget) return false
      return true
    })

    try {
      const merged = await saveConfig(
        { routing: { modelDirs: nextDirs } } as Partial<MiraConfig>,
        'project',
        cwd,
      )
      publishUpdated(merged)
      resetOfflineModelCache()
      const inventory = detectOfflineModels({ extraDirs: nextDirs, bypassCache: true })
      return c.json({
        ok: true,
        removed: existing.length !== nextDirs.length,
        modelDirs: nextDirs,
        scanSources: inventory.scanSources ?? [],
        onDiskModels: inventory.onDiskModels,
        installedRuntimes: inventory.installedRuntimes,
      })
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.get('/models/offline/downloads', (c: Context) => {
    return c.json({
      ok: true,
      downloads: downloader.listJobs(),
    })
  })

  app.post('/models/offline/download', async (c: Context) => {
    const denied = adminGate(c, opts, 'downloading offline models')
    if (denied) return denied

    const body = (await c.req.json().catch(() => null)) as {
      catalogId?: unknown
      method?: unknown
      assignSlots?: unknown
      assignPolicy?: unknown
    } | null

    if (!body || typeof body.catalogId !== 'string' || !body.catalogId.trim()) {
      return c.json({ ok: false, error: 'catalogId is required' }, 400)
    }

    const catalogId = body.catalogId.trim()
    if (!findCatalogEntry(catalogId, opts?.customCatalog)) {
      return c.json({ ok: false, error: `unknown catalog model: ${catalogId}` }, 404)
    }

    let method: OfflineDownloadMethod = 'auto'
    if (body.method !== undefined) {
      if (typeof body.method !== 'string' || !VALID_METHODS.has(body.method as OfflineDownloadMethod)) {
        return c.json({ ok: false, error: 'method must be auto, ollama, or gguf' }, 400)
      }
      method = body.method as OfflineDownloadMethod
    }

    let assignSlots: CapabilitySlot[] | undefined
    if (body.assignSlots !== undefined) {
      if (!Array.isArray(body.assignSlots)) {
        return c.json({ ok: false, error: 'assignSlots must be an array of capability slots' }, 400)
      }
      const invalid = body.assignSlots.find(
        (s) => typeof s !== 'string' || !(CAPABILITY_SLOTS as readonly string[]).includes(s),
      )
      if (invalid !== undefined) {
        return c.json({ ok: false, error: `invalid capability slot: ${String(invalid)}` }, 400)
      }
      assignSlots = body.assignSlots as CapabilitySlot[]
    }

    let assignPolicy: CapabilitySlotPolicy | undefined
    if (body.assignPolicy !== undefined) {
      if (
        typeof body.assignPolicy !== 'string' ||
        !(CAPABILITY_SLOT_POLICIES as readonly string[]).includes(body.assignPolicy)
      ) {
        return c.json(
          { ok: false, error: 'assignPolicy must be auto, local-only, or cloud-first' },
          400,
        )
      }
      assignPolicy = body.assignPolicy as CapabilitySlotPolicy
    }

    try {
      const job = await downloader.startDownload({
        catalogId,
        method,
        assignSlots,
        assignPolicy,
      })
      return c.json({ ok: true, job }, 202)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return c.json({ ok: false, error: message }, 400)
    }
  })

  app.post('/models/offline/downloads/:id/cancel', (c: Context) => {
    const denied = adminGate(c, opts, 'cancelling offline model downloads')
    if (denied) return denied

    const id = c.req.param('id')
    if (!id) return c.json({ ok: false, error: 'download id required' }, 400)
    const job = downloader.cancelJob(id)
    if (!job) return c.json({ ok: false, error: 'download job not found' }, 404)
    return c.json({ ok: true, job })
  })

  app.post('/models/offline/assign', async (c: Context) => {
    const denied = adminGate(c, opts, 'assigning capability model slots')
    if (denied) return denied

    const body = (await c.req.json().catch(() => null)) as {
      slot?: unknown
      model?: unknown
      policy?: unknown
    } | null

    if (
      !body ||
      typeof body.slot !== 'string' ||
      !(CAPABILITY_SLOTS as readonly string[]).includes(body.slot)
    ) {
      return c.json(
        { ok: false, error: `slot must be one of: ${CAPABILITY_SLOTS.join(', ')}` },
        400,
      )
    }
    const slot = body.slot as CapabilitySlot

    if (body.model !== undefined && body.model !== null && typeof body.model !== 'string') {
      return c.json({ ok: false, error: 'model must be a string or null' }, 400)
    }
    const trimmedModel =
      typeof body.model === 'string' ? body.model.trim() : body.model === null ? null : undefined
    if (typeof trimmedModel === 'string' && trimmedModel.length > 0) {
      if (trimmedModel.length > 200 || /[\r\n\0]/.test(trimmedModel)) {
        return c.json({ ok: false, error: 'invalid model identifier' }, 400)
      }
    }

    let policy: CapabilitySlotPolicy | undefined
    if (body.policy !== undefined) {
      if (
        typeof body.policy !== 'string' ||
        !(CAPABILITY_SLOT_POLICIES as readonly string[]).includes(body.policy)
      ) {
        return c.json(
          { ok: false, error: 'policy must be auto, local-only, or cloud-first' },
          400,
        )
      }
      policy = body.policy as CapabilitySlotPolicy
    }

    if (trimmedModel === undefined && policy === undefined) {
      return c.json({ ok: false, error: 'provide model and/or policy to update' }, 400)
    }

    const patch: Partial<MiraConfig> = {
      routing: {
        ...(trimmedModel !== undefined
          ? {
              slots: {
                [slot]: trimmedModel === '' || trimmedModel === null ? null : trimmedModel,
              } as Partial<Record<CapabilitySlot, string>>,
            }
          : {}),
        ...(policy !== undefined ? { slotPolicy: { [slot]: policy } } : {}),
      },
    }

    try {
      const merged = await saveConfig(patch, 'project', cwd)
      publishUpdated(merged)
      const capabilities = await describeCapabilities({
        config: merged,
        ...(opts?.getLocalProviders ? { localProviders: await opts.getLocalProviders() } : {}),
        providersHealth: opts?.gateway?.registry?.providersHealth?.() as
          | Record<string, { status?: string; state?: string }>
          | undefined,
      })
      return c.json({
        ok: true,
        slot,
        model: merged.routing?.slots?.[slot] ?? null,
        policy: merged.routing?.slotPolicy?.[slot] ?? 'auto',
        capabilities,
      })
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.delete('/models/offline/:id', async (c: Context) => {
    const denied = adminGate(c, opts, 'deleting offline models')
    if (denied) return denied

    const rawId = c.req.param('id')?.trim() ?? ''
    const isSafeNamespacedTag =
      /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)?:[A-Za-z0-9._-]+$/.test(rawId) &&
      !rawId.includes('..')
    const id = rawId
    if (
      !id ||
      (!findCatalogEntry(id, opts?.customCatalog) &&
        !/^[A-Za-z0-9._:-]+$/.test(id) &&
        !isSafeNamespacedTag)
    ) {
      return c.json({ ok: false, error: 'invalid offline model identifier' }, 400)
    }
    const sourceRaw = c.req.query('source')
    const source = sourceRaw === 'ollama' ? 'ollama' : sourceRaw === 'gguf' ? 'gguf' : undefined
    try {
      const result = await downloader.deleteModel({ id, source })
      if (!result.removed) {
        return c.json({ ok: false, error: `offline model not found: ${id}` }, 404)
      }
      return c.json({ ok: true, ...result })
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  const VALID_TASK_MODES = new Set<OfflineTaskMode>(['route_action', 'classify', 'extract', 'compact'])
  const VALID_KV_TYPES = new Set<LocalRunnerKvCacheType>(['f16', 'q8_0', 'q4_0'])
  const VALID_RUNNER_SLOTS = new Set<LocalRunnerSlot>(['slm', 'embed'])

  const resolveActiveLoopbackEndpoints = async (mode: OfflineTaskMode) => {
    const cfg = getConfig(cwd) as MiraConfig
    const localProviders = opts?.getLocalProviders
      ? await opts.getLocalProviders()
      : await discoverLocalProviders({ timeoutMs: 350 }).catch(() => [])
    const runnerSlots = await dualRunner.status({ probe: false })

    const resolveSlot = (
      slotModel: string | undefined,
      preferredRunnerSlot: LocalRunnerSlot,
    ): { baseURL: string; model: string } | undefined => {
      if (!slotModel) return undefined
      const lower = slotModel.trim().toLowerCase()
      const slashIdx = slotModel.indexOf('/')
      const providerPrefix = slashIdx > 0 ? slotModel.slice(0, slashIdx).toLowerCase() : ''
      const modelName = slashIdx > 0 ? slotModel.slice(slashIdx + 1) : slotModel
      const slotStatus = runnerSlots.slots[preferredRunnerSlot]
      if (
        (providerPrefix === 'llama-server' || providerPrefix === 'llama-embed') &&
        slotStatus.running &&
        slotStatus.baseURL
      ) {
        return { baseURL: slotStatus.baseURL, model: modelName }
      }
      if (providerPrefix === 'llama-server' && runnerSlots.slots.slm.running && runnerSlots.slots.slm.baseURL) {
        return { baseURL: runnerSlots.slots.slm.baseURL, model: modelName }
      }
      const matched = localProviders.find(
        (p) =>
          p.reachable &&
          (p.id.toLowerCase() === providerPrefix ||
            p.models.some((m) => m.id.toLowerCase() === lower)),
      )
      if (matched) return { baseURL: matched.baseURL, model: modelName }
      return undefined
    }

    const slots = cfg.routing?.slots ?? {}
    let embedder: LoopbackEmbedderEndpoint | undefined = resolveSlot(slots.embed, 'embed')
    if (!embedder && runnerSlots.slots.embed.running && runnerSlots.slots.embed.model) {
      embedder = {
        baseURL: runnerSlots.slots.embed.baseURL,
        model: runnerSlots.slots.embed.model,
      }
    }
    const slmSlot =
      mode === 'classify'
        ? slots.classify ?? slots.compact ?? slots.chat
        : mode === 'extract'
          ? slots.extract ?? slots.classify ?? slots.chat
          : mode === 'compact'
            ? slots.compact ?? slots.chat
            : slots.classify ?? slots.extract ?? slots.compact ?? slots.chat
    let slm: LoopbackSlmEndpoint | undefined = resolveSlot(slmSlot, 'slm')
    if (!slm && runnerSlots.slots.slm.running && runnerSlots.slots.slm.model) {
      slm = {
        baseURL: runnerSlots.slots.slm.baseURL,
        model: runnerSlots.slots.slm.model,
      }
    }
    return { embedder, slm }
  }

  app.post('/models/offline/bundles/install', async (c: Context) => {
    const denied = adminGate(c, opts, 'installing offline model bundles')
    if (denied) return denied

    const body = (await c.req.json().catch(() => null)) as {
      bundleId?: unknown
      method?: unknown
      assignPolicy?: unknown
    } | null
    const bundleId = typeof body?.bundleId === 'string' ? body.bundleId.trim() : ''
    const bundle = OFFLINE_MICRO_BUNDLES.find((b) => b.id === bundleId)
    if (!bundle) {
      return c.json({ ok: false, error: `unknown offline micro bundle: ${bundleId}` }, 404)
    }

    let method: OfflineDownloadMethod = 'auto'
    if (body?.method !== undefined) {
      if (typeof body.method !== 'string' || !VALID_METHODS.has(body.method as OfflineDownloadMethod)) {
        return c.json({ ok: false, error: 'method must be auto, ollama, or gguf' }, 400)
      }
      method = body.method as OfflineDownloadMethod
    }

    let assignPolicy: CapabilitySlotPolicy | undefined
    if (body?.assignPolicy !== undefined) {
      if (
        typeof body.assignPolicy !== 'string' ||
        !(CAPABILITY_SLOT_POLICIES as readonly string[]).includes(body.assignPolicy)
      ) {
        return c.json({ ok: false, error: 'assignPolicy must be auto, local-only, or cloud-first' }, 400)
      }
      assignPolicy = body.assignPolicy as CapabilitySlotPolicy
    }

    try {
      const jobs: OfflineDownloadJob[] = []
      for (const m of bundle.models) {
        const job = await downloader.startDownload({
          catalogId: m.catalogId,
          method,
          assignSlots: [...m.slots],
          assignPolicy,
        })
        jobs.push(job)
      }
      return c.json({ ok: true, bundleId: bundle.id, jobs }, 202)
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.post('/models/offline/coordinate', async (c: Context) => {
    if (opts?.resolveOwner) {
      const token = opts.bearerOf?.(c.req.header('authorization')) ?? ''
      if (token && !opts.resolveOwner(token)) {
        return c.json({ ok: false, error: 'invalid bearer token' }, 401)
      }
    }
    if (activeCoordinateRuns >= MAX_CONCURRENT_COORDINATE) {
      return c.json(
        { ok: false, error: 'offline pipeline busy; retry shortly' },
        429,
      )
    }

    const body = (await c.req.json().catch(() => null)) as {
      query?: unknown
      mode?: unknown
      candidates?: unknown
      topK?: unknown
      labels?: unknown
      fields?: unknown
      routeThreshold?: unknown
    } | null
    if (!body || typeof body.query !== 'string' || !body.query.trim()) {
      return c.json({ ok: false, error: 'query is required' }, 400)
    }

    let mode: OfflineTaskMode = 'route_action'
    if (body.mode !== undefined) {
      if (typeof body.mode !== 'string' || !VALID_TASK_MODES.has(body.mode as OfflineTaskMode)) {
        return c.json(
          { ok: false, error: 'mode must be route_action, classify, extract, or compact' },
          400,
        )
      }
      mode = body.mode as OfflineTaskMode
    }

    const candidates: OfflinePipelineCandidate[] = []
    if (Array.isArray(body.candidates)) {
      for (const item of body.candidates.slice(0, 100)) {
        if (!item || typeof item !== 'object') continue
        const rec = item as { id?: unknown; title?: unknown; content?: unknown }
        if (typeof rec.id === 'string' && typeof rec.content === 'string' && rec.content.trim()) {
          candidates.push({
            id: rec.id.slice(0, 120),
            ...(typeof rec.title === 'string' ? { title: rec.title.slice(0, 200) } : {}),
            content: rec.content.slice(0, 2_000),
          })
        }
      }
    }

    const labels = Array.isArray(body.labels)
      ? body.labels.filter((l): l is string => typeof l === 'string' && l.trim().length > 0).slice(0, 8)
      : undefined
    const fields = Array.isArray(body.fields)
      ? body.fields.filter((f): f is string => typeof f === 'string' && f.trim().length > 0).slice(0, 6)
      : undefined

    activeCoordinateRuns++
    try {
      const { embedder, slm } = await resolveActiveLoopbackEndpoints(mode)
      const result = await runCoordinatedOfflineTask(
        {
          query: body.query.trim(),
          mode,
          candidates,
          topK: typeof body.topK === 'number' ? body.topK : undefined,
          labels,
          fields,
          routeThreshold: typeof body.routeThreshold === 'number' ? body.routeThreshold : undefined,
        },
        { embedder, slm, db: opts?.db },
      )
      return c.json(result)
    } finally {
      activeCoordinateRuns = Math.max(0, activeCoordinateRuns - 1)
    }
  })

  app.post('/models/offline/eval', async (c: Context) => {
    const denied = adminGate(c, opts, 'running offline model evaluation')
    if (denied) return denied
    const { embedder, slm } = await resolveActiveLoopbackEndpoints('route_action')
    const report = await runOfflineEvalSuite(undefined, { embedder, slm, db: opts?.db })
    return c.json({ ok: true, report })
  })

  app.get('/models/offline/runtime', (c: Context) => {
    return c.json({ ok: true, runtime: runtimeInstaller.getStatus() })
  })

  app.post('/models/offline/runtime/install', (c: Context) => {
    const denied = adminGate(c, opts, 'installing local inference runtime')
    if (denied) return denied
    try {
      const { status, job } = runtimeInstaller.startInstall()
      if (!opts?.runtimeInstaller && process.env.MIRA_AUTO_START_LOCAL_RUNNER !== '0') {
        void runtimeInstaller.waitForIdle().then(async () => {
          if (runtimeInstaller.getStatus().installed) {
            await startConfiguredLocalRunners({
              config: getConfig(cwd) as MiraConfig,
              cwd,
              dualRunner,
            }).catch(() => {})
          }
        })
      }
      return c.json({ ok: true, runtime: status, job }, 202)
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.get('/models/offline/runner', async (c: Context) => {
    const probe = c.req.query('probe') !== '0'
    const dualStatus = await dualRunner.status({ probe })
    const primary = legacySingleRunner
      ? await legacySingleRunner.status({ probe })
      : dualStatus.slots.slm
    return c.json({
      ok: true,
      runner: primary,
      runnerSlots: dualStatus.slots,
      managedRuntime: runtimeInstaller.getStatus(),
    })
  })

  app.post('/models/offline/runner/start', async (c: Context) => {
    const denied = adminGate(c, opts, 'starting local model runner')
    if (denied) return denied

    const body = (await c.req.json().catch(() => null)) as {
      slot?: unknown
      runtime?: unknown
      model?: unknown
      host?: unknown
      port?: unknown
      ctxSize?: unknown
      threads?: unknown
      gpuLayers?: unknown
      kvCacheType?: unknown
      flashAttn?: unknown
      embeddingMode?: unknown
    } | null

    if (
      !body ||
      (body.runtime !== 'llama-server' && body.runtime !== 'mlx-lm') ||
      typeof body.model !== 'string' ||
      !body.model.trim()
    ) {
      return c.json(
        { ok: false, error: 'runtime (llama-server | mlx-lm) and model are required' },
        400,
      )
    }
    if (body.slot !== undefined && (typeof body.slot !== 'string' || !VALID_RUNNER_SLOTS.has(body.slot as LocalRunnerSlot))) {
      return c.json({ ok: false, error: 'slot must be slm or embed' }, 400)
    }
    if (
      body.kvCacheType !== undefined &&
      (typeof body.kvCacheType !== 'string' || !VALID_KV_TYPES.has(body.kvCacheType as LocalRunnerKvCacheType))
    ) {
      return c.json({ ok: false, error: 'kvCacheType must be f16, q8_0, or q4_0' }, 400)
    }
    const modelName = body.model.trim()
    const slot: LocalRunnerSlot =
      body.slot === 'embed' || body.embeddingMode === true ? 'embed' : 'slm'
    const microDefaults = body.runtime === 'llama-server' ? getMicroRunnerDefaults(modelName, slot) : {}
    const cfg = getConfig(cwd) as MiraConfig
    const startOpts = {
      slot,
      runtime: body.runtime as LocalRunnerRuntime,
      model: modelName,
      host: typeof body.host === 'string' ? body.host : undefined,
      port: typeof body.port === 'number' ? body.port : undefined,
      ctxSize: typeof body.ctxSize === 'number' ? body.ctxSize : microDefaults.ctxSize,
      threads: typeof body.threads === 'number' ? body.threads : undefined,
      gpuLayers: typeof body.gpuLayers === 'number' ? body.gpuLayers : undefined,
      kvCacheType:
        typeof body.kvCacheType === 'string'
          ? (body.kvCacheType as LocalRunnerKvCacheType)
          : microDefaults.kvCacheType,
      flashAttn: typeof body.flashAttn === 'boolean' ? body.flashAttn : undefined,
      embeddingMode: typeof body.embeddingMode === 'boolean' ? body.embeddingMode : microDefaults.embeddingMode,
      extraDirs: cfg.routing?.modelDirs,
    }
    try {
      const runner = legacySingleRunner
        ? await legacySingleRunner.start(startOpts)
        : await dualRunner.start(startOpts)
      const runnerSlots = await dualRunner.status({ probe: false })
      return c.json({ ok: true, slot, runner, runnerSlots: runnerSlots.slots })
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.post('/models/offline/runner/stop', async (c: Context) => {
    const denied = adminGate(c, opts, 'stopping local model runner')
    if (denied) return denied
    const body = (await c.req.json().catch(() => null)) as { slot?: unknown } | null
    const rawSlot = c.req.query('slot') ?? (typeof body?.slot === 'string' ? body.slot : undefined)
    if (rawSlot !== undefined && !VALID_RUNNER_SLOTS.has(rawSlot as LocalRunnerSlot)) {
      return c.json({ ok: false, error: 'slot must be slm or embed' }, 400)
    }
    const slot = rawSlot as LocalRunnerSlot | undefined
    if (legacySingleRunner) {
      const runner = await legacySingleRunner.stop()
      return c.json({ ok: true, runner })
    }
    const dualStatus = await dualRunner.stop(slot)
    return c.json({ ok: true, runner: dualStatus.slots.slm, runnerSlots: dualStatus.slots })
  })
}
