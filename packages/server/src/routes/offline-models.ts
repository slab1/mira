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
import { detectOfflineModels } from '../gateway/offline-models.js'
import {
  buildCatalogStatusList,
  findCatalogEntry,
  getMachineHardwareInfo,
} from '../gateway/offline-catalog.js'
import {
  OfflineModelDownloader,
  type OfflineDownloadMethod,
} from '../gateway/offline-downloader.js'

export type OfflineModelRoutesOpts = AdminGateDeps & {
  bus?: { publish: <T>(e: BusEvent<T>) => void }
  gateway?: {
    syncFromConfig?: (cfg: MiraConfig) => void
    registry?: {
      providersHealth?: () => unknown
    }
  }
  downloader?: OfflineModelDownloader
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

  const downloader =
    opts?.downloader ??
    new OfflineModelDownloader({
      cwd,
      getConfig: () => getConfig(cwd) as MiraConfig,
      saveConfig: (patch) => saveConfig(patch, 'project', cwd),
      onConfigUpdated: publishUpdated,
    })

  app.get('/models/offline/catalog', async (c: Context) => {
    const cfg = getConfig() as MiraConfig
    const hardware = getMachineHardwareInfo()
    const localProviders = opts?.getLocalProviders
      ? await opts.getLocalProviders()
      : await discoverLocalProviders({ timeoutMs: 500 })
    const inventory = detectOfflineModels()
    const catalog = buildCatalogStatusList({
      hardware,
      localProviders,
      onDiskModels: inventory.onDiskModels,
      slotBindings: cfg.routing?.slots,
    })
    return c.json({
      ok: true,
      hardware,
      catalog,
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
    if (!findCatalogEntry(catalogId)) {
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

    const id = c.req.param('id')?.trim() ?? ''
    if (!id || (!findCatalogEntry(id) && !/^[A-Za-z0-9._:-]+$/.test(id))) {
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
}
