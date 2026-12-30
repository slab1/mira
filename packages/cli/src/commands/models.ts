/**
 * CLI — Offline model catalog, download/pull, and purpose-slot assignment commands
 */

export interface ModelsCliDeps {
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>
}

interface CatalogEntry {
  id: string
  name: string
  purposes: string[]
  primaryPurpose: string
  sizeBytes: number
  minRamGb: number
  fit: 'recommended' | 'fits' | 'too-large'
  fitReason: string
  installed: boolean
  installedInOllama: boolean
  installedOnDisk: boolean
  assignedSlots: string[]
  recommendedModelId: string
}

interface DetectedOnDiskModel {
  name: string
  format: string
  source: string
  family: string
  sizeBytes: number | null
  quant?: string
  suggestedRuntime: string
}

interface ScanSourceSummary {
  source: string
  label: string
  origin: 'default' | 'env' | 'config'
  exists: boolean
  modelCount: number
}

interface CatalogResponse {
  ok: boolean
  hardware: {
    totalRamGb: number
    freeRamGb: number
    freeDiskGb: number | null
    modelsDirLabel: string
  }
  catalog: CatalogEntry[]
  onDiskModels?: DetectedOnDiskModel[]
  installedRuntimes?: Array<{ id: string; bin: string; installed: boolean }>
  scanSources?: ScanSourceSummary[]
  slotBindings?: Record<string, string>
  slotPolicies?: Record<string, string>
}

const VALUE_FLAGS = new Set([
  'for',
  'policy',
  'method',
  'purpose',
  'source',
  'id',
  'slot',
  'model',
  'path',
  'runtime',
  'port',
  'host',
  'ctx-size',
  'threads',
  'gpu-layers',
  'kv-cache',
  'api-url',
  'token',
  'workspace',
  'cwd',
])

function extractPositionals(argv: string[] = Bun.argv): string[] {
  const args = argv.slice(3)
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? ''
    if (a.startsWith('--')) {
      const key = a.slice(2)
      if (VALUE_FLAGS.has(key) && args[i + 1] && !args[i + 1]!.startsWith('-')) {
        i++
      }
      continue
    }
    if (a.startsWith('-') && a.length === 2) {
      if (args[i + 1] && !args[i + 1]!.startsWith('-')) {
        i++
      }
      continue
    }
    out.push(a)
  }
  return out
}

interface DownloadJob {
  id: string
  catalogId: string
  modelName: string
  method: string
  status: string
  detail: string
  progressPct: number | null
  assignedSlots?: string[]
  assignedModelId?: string | null
  error?: string
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  return `${Math.round(bytes / (1024 * 1024))} MB`
}

export async function cmdModelsList(
  opts: Record<string, string | boolean>,
  deps: ModelsCliDeps,
  recommendOnly = false,
): Promise<void> {
  const refresh = opts.refresh === true ? '?refresh=1' : ''
  const res = await deps.apiFetch(`/models/offline/catalog${refresh}`)
  if (!res.ok) {
    console.error(`models list failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as CatalogResponse
  const purpose = typeof opts.purpose === 'string' ? opts.purpose.trim().toLowerCase() : ''

  let items = data.catalog ?? []
  if (purpose) {
    items = items.filter((m) => m.purposes.includes(purpose))
  }
  if (recommendOnly) {
    items = items.filter((m) => m.fit === 'recommended' || m.fit === 'fits')
  }

  if (opts.json) {
    console.log(JSON.stringify({ ...data, catalog: items }, null, 2))
    return
  }

  console.log(
    `Hardware: ${data.hardware.totalRamGb} GB RAM · ${data.hardware.freeDiskGb !== null ? `${data.hardware.freeDiskGb} GB free disk` : 'disk n/a'} · Store: ${data.hardware.modelsDirLabel}`,
  )
  for (const m of items) {
    const status = m.installedInOllama
      ? 'ready:ollama'
      : m.installedOnDisk
        ? 'on-disk'
        : 'not-installed'
    const slots = m.assignedSlots.length > 0 ? ` assigned:${m.assignedSlots.join(',')}` : ''
    console.log(
      `${m.id.padEnd(18)}  ${formatSize(m.sizeBytes).padEnd(8)}  min:${m.minRamGb}GB  [${m.fit}]  [${status}]  purposes:${m.purposes.join(',')}${slots}`,
    )
  }
  const bindings = Object.entries(data.slotBindings ?? {})
  if (bindings.length > 0) {
    console.log('\nSaved purpose bindings:')
    for (const [slot, modelId] of bindings) {
      const pol = data.slotPolicies?.[slot] ?? 'auto'
      console.log(`  ${slot.padEnd(10)} -> ${modelId} (policy: ${pol})`)
    }
  }
  const onDisk = data.onDiskModels ?? []
  if (!recommendOnly && onDisk.length > 0) {
    console.log('\nDetected on-disk models:')
    for (const m of onDisk) {
      const size = m.sizeBytes !== null ? `  ${formatSize(m.sizeBytes)}` : ''
      const quant = m.quant ? `  ${m.quant}` : ''
      console.log(
        `  ${m.name}  [${m.format}]  source:${m.source}  family:${m.family}${quant}${size}  runtime:${m.suggestedRuntime}`,
      )
    }
  }
  const activeSources = (data.scanSources ?? []).filter((s) => s.exists || s.origin !== 'default')
  if (!recommendOnly && activeSources.length > 0) {
    console.log('\nScanned host locations:')
    for (const s of activeSources) {
      console.log(
        `  ${s.label.padEnd(38)}  [${s.origin}]  ${s.exists ? `${s.modelCount} model(s)` : 'missing'}`,
      )
    }
  }
}

export async function cmdModelsPull(
  opts: Record<string, string | boolean>,
  deps: ModelsCliDeps,
): Promise<void> {
  const positional = extractPositionals()
  const rawId = String(opts.id ?? positional[1] ?? positional[0] ?? '').trim()
  const catalogId = rawId === 'pull' || rawId === 'download' ? String(positional[1] ?? '').trim() : rawId
  if (!catalogId) {
    console.error(
      'models pull requires <catalogId> — e.g. mira models pull nomic-embed-text --for embed',
    )
    process.exit(1)
  }

  const assignFor =
    typeof opts.for === 'string'
      ? opts.for
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : []
  const method = typeof opts.method === 'string' ? opts.method.trim() : 'auto'
  const policy = typeof opts.policy === 'string' ? opts.policy.trim() : undefined

  const res = await deps.apiFetch('/models/offline/download', {
    method: 'POST',
    body: JSON.stringify({
      catalogId,
      method,
      ...(assignFor.length > 0 ? { assignSlots: assignFor } : {}),
      ...(policy ? { assignPolicy: policy } : {}),
    }),
  })
  if (!res.ok) {
    console.error(`models pull failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }

  let { job } = (await res.json()) as { ok: boolean; job: DownloadJob }
  const shouldWait = opts.wait !== false && opts['no-wait'] !== true
  const maxPolls = 600
  let polls = 0

  while (
    shouldWait &&
    (job.status === 'queued' || job.status === 'downloading' || job.status === 'verifying') &&
    polls < maxPolls
  ) {
    await new Promise((r) => setTimeout(r, 500))
    polls++
    const pollRes = await deps.apiFetch('/models/offline/downloads')
    if (!pollRes.ok) break
    const pollData = (await pollRes.json()) as { downloads?: DownloadJob[] }
    const found = pollData.downloads?.find((d) => d.id === job.id)
    if (found) job = found
    else break
  }

  if (opts.json) {
    console.log(JSON.stringify(job, null, 2))
  } else {
    console.log(`${job.catalogId} [${job.method}] ${job.status}: ${job.detail}`)
  }

  if (job.status === 'failed') {
    process.exit(1)
  }
}

export async function cmdModelsAssign(
  opts: Record<string, string | boolean>,
  deps: ModelsCliDeps,
): Promise<void> {
  const positional = extractPositionals()
  // positional[0] is 'assign', positional[1] is slot, positional[2] is model
  const slot = String(opts.slot ?? positional[1] ?? '').trim()
  const rawModel = opts.reset ? null : opts.model !== undefined ? String(opts.model) : positional[2]
  const policy = typeof opts.policy === 'string' ? opts.policy.trim() : undefined

  if (!slot || slot === 'assign') {
    console.error(
      'models assign requires <slot> <model|--reset> [--policy auto|local-only|cloud-first]',
    )
    process.exit(1)
  }

  const body: Record<string, unknown> = { slot }
  if (rawModel === null || rawModel === 'auto') {
    body.model = null
  } else if (typeof rawModel === 'string' && rawModel.trim()) {
    body.model = rawModel.trim()
  }
  if (policy) {
    body.policy = policy
  }

  const res = await deps.apiFetch('/models/offline/assign', {
    method: 'POST',
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    console.error(`models assign failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }

  const data = (await res.json()) as { slot: string; model: string | null; policy: string }
  if (opts.json) {
    console.log(JSON.stringify(data, null, 2))
    return
  }
  console.log(
    `Saved slot ${data.slot}: model=${data.model ?? 'auto'} policy=${data.policy}`,
  )
}

export async function cmdModelsRemove(
  opts: Record<string, string | boolean>,
  deps: ModelsCliDeps,
): Promise<void> {
  const positional = extractPositionals()
  const rawId = String(opts.id ?? positional[1] ?? '').trim()
  const id = rawId === 'remove' || rawId === 'rm' || rawId === 'delete' ? String(positional[2] ?? '').trim() : rawId
  if (!id) {
    console.error('models remove requires <id>')
    process.exit(1)
  }
  const source = typeof opts.source === 'string' ? `?source=${encodeURIComponent(opts.source)}` : ''
  const res = await deps.apiFetch(`/models/offline/${encodeURIComponent(id)}${source}`, {
    method: 'DELETE',
  })
  if (!res.ok) {
    console.error(`models remove failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  console.log(JSON.stringify(await res.json(), null, 2))
}

export async function cmdModelsPaths(
  opts: Record<string, string | boolean>,
  deps: ModelsCliDeps,
): Promise<void> {
  const positional = extractPositionals()
  // positional[0] = 'paths'|'dirs', positional[1] = action ('add'|'remove'|'rm'|'list'), positional[2] = path
  const rawAction = String(positional[1] ?? 'list').trim().toLowerCase()
  const action =
    rawAction === 'add' || rawAction === 'remove' || rawAction === 'rm' || rawAction === 'delete'
      ? rawAction
      : 'list'
  const targetPath = String(opts.path ?? positional[2] ?? '').trim()

  if (action === 'add') {
    if (!targetPath) {
      console.error('models paths add requires <dir> — e.g. mira models paths add ~/ai/models')
      process.exit(1)
    }
    const res = await deps.apiFetch('/models/offline/paths', {
      method: 'POST',
      body: JSON.stringify({ path: targetPath }),
    })
    if (!res.ok) {
      console.error(`models paths add failed: ${res.status} ${await res.text()}`)
      process.exit(1)
    }
    const data = (await res.json()) as {
      modelDirs: string[]
      onDiskModels: DetectedOnDiskModel[]
      scanSources: ScanSourceSummary[]
    }
    if (opts.json) {
      console.log(JSON.stringify(data, null, 2))
      return
    }
    console.log(`Added scan path. Custom paths: ${data.modelDirs.length} · Detected models: ${data.onDiskModels.length}`)
    for (const d of data.modelDirs) console.log(`  ${d}`)
    return
  }

  if (action === 'remove' || action === 'rm' || action === 'delete') {
    if (!targetPath) {
      console.error('models paths remove requires <dir>')
      process.exit(1)
    }
    const res = await deps.apiFetch(
      `/models/offline/paths?path=${encodeURIComponent(targetPath)}`,
      { method: 'DELETE' },
    )
    if (!res.ok) {
      console.error(`models paths remove failed: ${res.status} ${await res.text()}`)
      process.exit(1)
    }
    const data = (await res.json()) as {
      removed: boolean
      modelDirs: string[]
      onDiskModels: DetectedOnDiskModel[]
    }
    if (opts.json) {
      console.log(JSON.stringify(data, null, 2))
      return
    }
    console.log(
      `${data.removed ? 'Removed' : 'Not found in'} custom scan paths. Remaining: ${data.modelDirs.length} · Detected models: ${data.onDiskModels.length}`,
    )
    return
  }

  const refresh = opts.refresh === true ? '?refresh=1' : ''
  const res = await deps.apiFetch(`/models/offline/paths${refresh}`)
  if (!res.ok) {
    console.error(`models paths failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const data = (await res.json()) as {
    modelDirs: string[]
    scanSources: ScanSourceSummary[]
    onDiskModels: DetectedOnDiskModel[]
  }
  if (opts.json) {
    console.log(JSON.stringify(data, null, 2))
    return
  }
  console.log(`Custom model scan paths (${data.modelDirs.length}):`)
  if (data.modelDirs.length === 0) {
    console.log('  (none configured — use `mira models paths add <dir>`)')
  } else {
    for (const d of data.modelDirs) console.log(`  ${d}`)
  }
  console.log(`\nScanned host locations (${data.scanSources.length}):`)
  for (const s of data.scanSources) {
    if (!s.exists && s.origin === 'default') continue
    console.log(
      `  ${s.label.padEnd(38)}  [${s.origin}]  ${s.exists ? `${s.modelCount} model(s)` : 'missing'}`,
    )
  }
  console.log(`\nTotal detected on-disk models: ${data.onDiskModels.length}`)
}

interface RunnerStatusPayload {
  running: boolean
  runtime: string | null
  model: string | null
  host: string
  port: number
  baseURL: string
  pid: number | null
  healthy: boolean
  lastError: string | null
}

export async function cmdModelsRunner(
  opts: Record<string, string | boolean>,
  deps: ModelsCliDeps,
): Promise<void> {
  const positionals = extractPositionals()
  // positionals[0] is 'runner', positionals[1] is 'status' | 'start' | 'stop'
  const action = (positionals[1] ?? 'status').toLowerCase()

  if (action === 'status' || action === 'st') {
    const res = await deps.apiFetch('/models/offline/runner')
    if (!res.ok) {
      console.error(`models runner status failed: ${res.status} ${await res.text()}`)
      process.exit(1)
    }
    const data = (await res.json()) as { ok: boolean; runner: RunnerStatusPayload }
    if (opts.json) {
      console.log(JSON.stringify(data, null, 2))
      return
    }
    const r = data.runner
    console.log(
      r.running
        ? `Runner: ${r.runtime ?? 'unknown'} serving ${r.model ?? 'unknown'} on ${r.baseURL} (pid ${r.pid ?? '?'}, ${r.healthy ? 'healthy' : 'starting'})`
        : `Runner: stopped (endpoint ${r.baseURL})`,
    )
    return
  }

  if (action === 'start') {
    const model =
      (typeof opts.model === 'string' && opts.model.trim()) || positionals[2]?.trim() || ''
    if (!model) {
      console.error('models runner start requires <model> — e.g. mira models runner start tiny.gguf --runtime llama-server')
      process.exit(1)
    }
    const runtime =
      typeof opts.runtime === 'string' && opts.runtime.trim()
        ? opts.runtime.trim()
        : 'llama-server'
    const port =
      typeof opts.port === 'string' && opts.port.trim() ? Number(opts.port.trim()) : undefined
    const ctxSize =
      typeof opts['ctx-size'] === 'string' && opts['ctx-size'].trim()
        ? Number(opts['ctx-size'].trim())
        : undefined
    const threads =
      typeof opts.threads === 'string' && opts.threads.trim()
        ? Number(opts.threads.trim())
        : undefined
    const gpuLayers =
      typeof opts['gpu-layers'] === 'string' && opts['gpu-layers'].trim()
        ? Number(opts['gpu-layers'].trim())
        : undefined
    const slot =
      typeof opts.slot === 'string' && (opts.slot === 'slm' || opts.slot === 'embed')
        ? opts.slot
        : undefined
    const body: Record<string, unknown> = {
      runtime,
      model,
      ...(slot ? { slot } : {}),
      ...(typeof opts.host === 'string' && opts.host.trim() ? { host: opts.host.trim() } : {}),
      ...(port !== undefined && Number.isFinite(port) ? { port } : {}),
      ...(ctxSize !== undefined && Number.isFinite(ctxSize) ? { ctxSize } : {}),
      ...(threads !== undefined && Number.isFinite(threads) ? { threads } : {}),
      ...(gpuLayers !== undefined && Number.isFinite(gpuLayers) ? { gpuLayers } : {}),
      ...(typeof opts['kv-cache'] === 'string' && opts['kv-cache'].trim()
        ? { kvCacheType: opts['kv-cache'].trim() }
        : {}),
    }
    const res = await deps.apiFetch('/models/offline/runner/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      console.error(`models runner start failed: ${res.status} ${await res.text()}`)
      process.exit(1)
    }
    const data = (await res.json()) as { ok: boolean; runner: RunnerStatusPayload }
    if (opts.json) {
      console.log(JSON.stringify(data, null, 2))
      return
    }
    console.log(
      `Started ${data.runner.runtime ?? runtime} for ${data.runner.model ?? model} on ${data.runner.baseURL} (pid ${data.runner.pid ?? '?'})`,
    )
    return
  }

  if (action === 'stop') {
    const slot =
      typeof opts.slot === 'string' && (opts.slot === 'slm' || opts.slot === 'embed')
        ? opts.slot
        : undefined
    const res = await deps.apiFetch('/models/offline/runner/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(slot ? { slot } : {}),
    })
    if (!res.ok) {
      console.error(`models runner stop failed: ${res.status} ${await res.text()}`)
      process.exit(1)
    }
    const data = (await res.json()) as { ok: boolean; runner: RunnerStatusPayload }
    if (opts.json) {
      console.log(JSON.stringify(data, null, 2))
      return
    }
    console.log(`Stopped local runner (${data.runner.baseURL}).`)
    return
  }

  console.error(`unknown models runner action: ${action} — try: status, start, stop`)
  process.exit(1)
}

