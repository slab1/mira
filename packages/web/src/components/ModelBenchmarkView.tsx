import { createSignal, createMemo, createEffect, For, Show } from 'solid-js'
import { api, type ProviderEntry } from '../api/client'
import { toast } from './Toast'
import {
  BENCHMARK_PRESETS,
  type BenchmarkCatalogEntry,
  type BenchmarkResultEntry,
  type BenchmarkSortKey,
  blendedPer1kUsd,
  buildComparisonMarkdown,
  computeBenchmarkSummary,
  formatContextWindow,
  formatRunCostUsd,
  formatUsdPer1k,
  formatUsdRatePer1M,
  pickDefaultComparisonModels,
  sortBenchmarkCatalog,
} from './benchmarkHelpers'

export function ModelBenchmarkView(props: {
  open: boolean
  active: boolean
  providers: ProviderEntry[]
  defaultModel: string
  smallModel: string
  saving: boolean
  onSetDefaultModel: (modelId: string) => Promise<void>
  onSetSmallModel: (modelId: string) => Promise<void>
}) {
  const [catalog, setCatalog] = createSignal<BenchmarkCatalogEntry[]>([])
  const [loading, setLoading] = createSignal(false)
  const [loadError, setLoadError] = createSignal('')
  const [gatewayAvgLatencyMs, setGatewayAvgLatencyMs] = createSignal<number | null>(null)
  const [selectedIds, setSelectedIds] = createSignal<string[]>([])
  const [presetId, setPresetId] = createSignal<string>(BENCHMARK_PRESETS[0]!.id)
  const [prompt, setPrompt] = createSignal<string>(BENCHMARK_PRESETS[0]!.prompt)
  const [maxTokens, setMaxTokens] = createSignal<number>(64)
  const [running, setRunning] = createSignal(false)
  const [runError, setRunError] = createSignal('')
  const [resultsById, setResultsById] = createSignal<Record<string, BenchmarkResultEntry>>({})
  const [lastRunTimestamp, setLastRunTimestamp] = createSignal<number | null>(null)
  const [filterProvider, setFilterProvider] = createSignal<string>('')
  const [sortBy, setSortBy] = createSignal<BenchmarkSortKey>('blended')

  let loadedOnce = false

  const fallbackCatalogFromProps = (): BenchmarkCatalogEntry[] => {
    const out: BenchmarkCatalogEntry[] = []
    for (const p of props.providers) {
      for (const m of p.models ?? []) {
        const rawId = typeof m === 'string' ? m : m.id
        if (!rawId) continue
        const prefix = `${p.id.toLowerCase()}/`
        const id = rawId.toLowerCase().startsWith(prefix) ? rawId : `${p.id}/${rawId}`
        out.push({
          id,
          name: typeof m === 'string' ? rawId : m.name || rawId,
          providerId: p.id,
          providerName: p.name || p.id,
          hasKey: p.status === 'ok',
          context: null,
          outputLimit: null,
          inputPer1M: 1,
          outputPer1M: 2,
          priced: false,
          providerHealth: null,
          telemetry: null,
        })
      }
    }
    return out
  }

  const loadCatalog = async () => {
    setLoading(true)
    setLoadError('')
    try {
      const res = await api.getBenchmarkCatalog()
      const models = Array.isArray(res.models) ? res.models : []
      setCatalog(models)
      setGatewayAvgLatencyMs(
        typeof res.gatewayAvgLatencyMs === 'number' ? res.gatewayAvgLatencyMs : null,
      )
      setSelectedIds((prev) => {
        const validPrev = prev.filter((id) => models.some((m) => m.id === id))
        if (validPrev.length >= 2) return validPrev
        return pickDefaultComparisonModels(
          models,
          props.defaultModel || res.defaultModel || '',
          props.smallModel || res.smallModel || '',
          3,
        )
      })
    } catch (err) {
      const fallback = fallbackCatalogFromProps()
      if (fallback.length > 0 && catalog().length === 0) {
        setCatalog(fallback)
        setSelectedIds((prev) =>
          prev.length >= 2
            ? prev
            : pickDefaultComparisonModels(fallback, props.defaultModel, props.smallModel, 3),
        )
      }
      setLoadError((err as Error).message || 'Failed to load benchmark catalog')
    } finally {
      setLoading(false)
    }
  }

  createEffect(() => {
    if (props.open && props.active && !loadedOnce) {
      loadedOnce = true
      void loadCatalog()
    }
    if (!props.open) {
      loadedOnce = false
    }
  })

  const catalogById = createMemo(() => {
    const map = new Map<string, BenchmarkCatalogEntry>()
    for (const m of catalog()) map.set(m.id, m)
    return map
  })

  const providerOptions = createMemo(() => {
    const map = new Map<string, { providerId: string; providerName: string; models: BenchmarkCatalogEntry[] }>()
    for (const m of catalog()) {
      const existing = map.get(m.providerId)
      if (existing) {
        existing.models.push(m)
      } else {
        map.set(m.providerId, {
          providerId: m.providerId,
          providerName: m.providerName || m.providerId,
          models: [m],
        })
      }
    }
    return [...map.values()].sort((a, b) => a.providerName.localeCompare(b.providerName))
  })

  const selectedColumns = createMemo(() => {
    const map = catalogById()
    const results = resultsById()
    return selectedIds()
      .map((id) => map.get(id))
      .filter((m): m is BenchmarkCatalogEntry => Boolean(m))
      .map((m) => ({
        ...m,
        blendedPer1k: blendedPer1kUsd(m.inputPer1M, m.outputPer1M),
        result: results[m.id],
      }))
  })

  const summary = createMemo(() => computeBenchmarkSummary(selectedColumns()))

  const tableRows = createMemo(() =>
    sortBenchmarkCatalog(catalog(), sortBy(), filterProvider()),
  )

  const handleSlotChange = (index: number, nextId: string) => {
    setSelectedIds((prev) => {
      const next = [...prev]
      const duplicateIdx = next.findIndex((id, i) => i !== index && id === nextId)
      if (duplicateIdx !== -1 && next[index]) {
        next[duplicateIdx] = next[index]!
      }
      next[index] = nextId
      return next
    })
  }

  const handleAddSlot = () => {
    const current = selectedIds()
    if (current.length >= 4) return
    const nextCandidate = catalog().find((m) => !current.includes(m.id))
    if (!nextCandidate) return
    setSelectedIds([...current, nextCandidate.id])
  }

  const handleRemoveSlot = (index: number) => {
    setSelectedIds((prev) => (prev.length <= 2 ? prev : prev.filter((_, i) => i !== index)))
  }

  const handleToggleModelInComparison = (modelId: string) => {
    const current = selectedIds()
    if (current.includes(modelId)) {
      if (current.length <= 2) {
        toast.info('Keep at least 2 models selected for side-by-side comparison')
        return
      }
      setSelectedIds(current.filter((id) => id !== modelId))
      return
    }
    if (current.length < 4) {
      setSelectedIds([...current, modelId])
      return
    }
    setSelectedIds([...current.slice(0, 3), modelId])
  }

  const handlePresetChange = (id: string) => {
    setPresetId(id)
    const preset = BENCHMARK_PRESETS.find((p) => p.id === id)
    if (preset) setPrompt(preset.prompt)
  }

  const handleRunBenchmark = async () => {
    const models = selectedIds().filter(Boolean)
    if (models.length === 0) {
      setRunError('Select at least one model to benchmark.')
      return
    }
    setRunning(true)
    setRunError('')
    try {
      const res = await api.runModelBenchmark({
        models,
        prompt: prompt().trim(),
        maxTokens: maxTokens(),
      })
      const nextMap: Record<string, BenchmarkResultEntry> = { ...resultsById() }
      for (const r of res.results) {
        nextMap[r.modelId] = r
      }
      setResultsById(nextMap)
      setLastRunTimestamp(res.timestamp)
      void loadCatalog()
    } catch (err) {
      setRunError((err as Error).message || 'Benchmark request failed')
    } finally {
      setRunning(false)
    }
  }

  const handleCopyMarkdown = async () => {
    const md = buildComparisonMarkdown(selectedColumns())
    if (!md) return
    try {
      await navigator.clipboard.writeText(md)
      toast.success('Comparison table copied as Markdown')
    } catch {
      toast.error('Clipboard copy unavailable')
    }
  }

  return (
    <div
      id="settings-panel-benchmark"
      role="tabpanel"
      aria-labelledby="settings-tab-benchmark"
    >
      <div
        style={{
          display: 'flex',
          'align-items': 'flex-start',
          'justify-content': 'space-between',
          gap: '12px',
          'flex-wrap': 'wrap',
          'margin-bottom': '12px',
        }}
      >
        <div>
          <div class="settings-section-title" style={{ 'margin-bottom': '4px' }}>
            Model Benchmark
          </div>
          <div class="settings-hint">
            Evaluate token pricing ($/1M &amp; est. $/1K at 3:1 input:output) and live completion speed side by side across configured providers.
            <Show when={gatewayAvgLatencyMs() !== null}>
              <span> · Gateway avg {gatewayAvgLatencyMs()} ms</span>
            </Show>
          </div>
        </div>
        <div style={{ display: 'flex', gap: '8px', 'align-items': 'center' }}>
          <button
            type="button"
            class="btn btn-outline"
            disabled={selectedColumns().length === 0}
            onClick={() => void handleCopyMarkdown()}
            aria-label="Copy comparison as Markdown"
            style={{ padding: '5px 10px', 'font-size': 'var(--fs-xs)', 'min-height': '30px' }}
          >
            Copy Markdown
          </button>
          <button
            type="button"
            class="btn btn-outline"
            disabled={loading()}
            aria-busy={loading() ? 'true' : 'false'}
            onClick={() => void loadCatalog()}
            aria-label="Refresh benchmark catalog"
            style={{ padding: '5px 10px', 'font-size': 'var(--fs-xs)', 'min-height': '30px' }}
          >
            {loading() ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      <Show when={loadError()}>
        <div class="bench-alert" role="status">
          Catalog notice: {loadError()}
        </div>
      </Show>

      {/* Run configuration & slot controls */}
      <div class="settings-card" style={{ display: 'flex', 'flex-direction': 'column', gap: '12px', 'margin-bottom': '14px' }}>
        <div class="bench-slots-row">
          <For each={selectedIds()}>
            {(slotId, idx) => (
              <div class="bench-slot-item">
                <label for={`bench-slot-${idx()}`} class="settings-label">
                  Compare {idx() + 1}
                </label>
                <div style={{ display: 'flex', gap: '4px', 'align-items': 'center' }}>
                  <select
                    id={`bench-slot-${idx()}`}
                    class="input bench-select"
                    value={slotId}
                    aria-label={`Comparison slot ${idx() + 1} model`}
                    onChange={(e) => handleSlotChange(idx(), e.currentTarget.value)}
                  >
                    <For each={providerOptions()}>
                      {(group) => (
                        <optgroup label={group.providerName}>
                          <For each={group.models}>
                            {(m) => (
                              <option value={m.id}>
                                {m.name} ({m.hasKey ? 'key ready' : 'no key'})
                              </option>
                            )}
                          </For>
                        </optgroup>
                      )}
                    </For>
                  </select>
                  <Show when={selectedIds().length > 2}>
                    <button
                      type="button"
                      class="btn btn-ghost"
                      onClick={() => handleRemoveSlot(idx())}
                      aria-label={`Remove comparison slot ${idx() + 1}`}
                      style={{ padding: '4px 8px', 'min-height': '30px', 'font-size': 'var(--fs-sm)' }}
                    >
                      ×
                    </button>
                  </Show>
                </div>
              </div>
            )}
          </For>
          <Show when={selectedIds().length < 4 && catalog().length > selectedIds().length}>
            <div class="bench-slot-add">
              <button
                type="button"
                class="btn btn-outline"
                onClick={handleAddSlot}
                aria-label="Add comparison model slot"
                style={{ padding: '6px 10px', 'font-size': 'var(--fs-xs)', 'min-height': '32px' }}
              >
                + Add slot
              </button>
            </div>
          </Show>
        </div>

        <div class="bench-runner-row">
          <div class="settings-field" style={{ 'min-width': '155px' }}>
            <label for="bench-preset" class="settings-label">
              Prompt preset
            </label>
            <select
              id="bench-preset"
              class="input"
              value={presetId()}
              aria-label="Benchmark prompt preset"
              onChange={(e) => handlePresetChange(e.currentTarget.value)}
            >
              <For each={BENCHMARK_PRESETS}>
                {(p) => <option value={p.id}>{p.label}</option>}
              </For>
            </select>
          </div>
          <div class="settings-field" style={{ 'min-width': '105px' }}>
            <label for="bench-max-tokens" class="settings-label">
              Max tokens
            </label>
            <select
              id="bench-max-tokens"
              class="input"
              value={String(maxTokens())}
              aria-label="Benchmark max output tokens"
              onChange={(e) => setMaxTokens(Number(e.currentTarget.value) || 64)}
            >
              <option value="32">32 tok</option>
              <option value="64">64 tok</option>
              <option value="128">128 tok</option>
              <option value="256">256 tok</option>
            </select>
          </div>
          <div class="settings-field" style={{ flex: '1', 'min-width': '220px' }}>
            <label for="bench-prompt" class="settings-label">
              Probe prompt
            </label>
            <input
              id="bench-prompt"
              class="input"
              value={prompt()}
              onInput={(e) => setPrompt(e.currentTarget.value)}
              placeholder="Enter prompt to test across selected models"
              aria-label="Benchmark prompt"
            />
          </div>
          <div style={{ display: 'flex', 'align-items': 'flex-end' }}>
            <button
              type="button"
              class="btn btn-solid"
              disabled={running() || selectedColumns().length === 0}
              aria-busy={running() ? 'true' : 'false'}
              onClick={() => void handleRunBenchmark()}
              style={{ padding: '7px 14px', 'font-size': 'var(--fs-sm)', 'min-height': '34px', 'white-space': 'nowrap' }}
            >
              {running() ? 'Running…' : 'Run Live Benchmark'}
            </button>
          </div>
        </div>

        <Show when={runError()}>
          <div style={{ 'font-size': 'var(--fs-xs)', color: 'var(--danger)' }} role="alert">
            ✗ {runError()}
          </div>
        </Show>
      </div>

      {/* Side-by-side comparison columns */}
      <Show
        when={selectedColumns().length > 0}
        fallback={
          <div class="bench-empty">
            No provider models available yet. Configure an API key in Providers first to compare models side by side.
          </div>
        }
      >
        <div
          class="bench-grid"
          style={{
            'grid-template-columns': `repeat(${Math.min(4, Math.max(1, selectedColumns().length))}, minmax(210px, 1fr))`,
          }}
        >
          <For each={selectedColumns()}>
            {(col) => {
              const isDefault = () => props.defaultModel === col.id
              const isSmall = () => props.smallModel === col.id
              const isFastest = () => summary().fastestLatencyModelId === col.id
              const isCheapestBlended = () => summary().cheapestBlendedModelId === col.id
              const isCheapestMeasured = () => summary().cheapestMeasuredModelId === col.id
              const speedPct = () => summary().speedScoreByModel[col.id] ?? 0
              const costPct = () => summary().costRatioByModel[col.id] ?? 0

              return (
                <section class="bench-col" aria-label={`Comparison for ${col.id}`}>
                  <div class="bench-col-head">
                    <div class="bench-col-title">{col.name}</div>
                    <div class="bench-col-id" title={col.id}>
                      {col.id}
                    </div>
                    <div class="bench-col-meta">
                      <span>{col.providerName || col.providerId}</span>
                      <span>·</span>
                      <span style={{ color: col.hasKey ? 'var(--ok)' : 'var(--warn)' }}>
                        {col.hasKey ? 'Key ready' : 'No key'}
                      </span>
                      <Show when={isDefault()}>
                        <span>·</span>
                        <span style={{ color: 'var(--accent)', 'font-weight': '600' }}>Default</span>
                      </Show>
                      <Show when={isSmall()}>
                        <span>·</span>
                        <span style={{ color: 'var(--accent)', 'font-weight': '600' }}>Small</span>
                      </Show>
                    </div>
                    <div class="bench-col-actions">
                      <button
                        type="button"
                        class="btn btn-outline"
                        disabled={isDefault() || props.saving}
                        onClick={() => void props.onSetDefaultModel(col.id)}
                        style={{ padding: '3px 8px', 'font-size': 'var(--fs-2xs)', 'min-height': '24px' }}
                      >
                        {isDefault() ? 'Current Default' : 'Set Default'}
                      </button>
                      <button
                        type="button"
                        class="btn btn-outline"
                        disabled={isSmall() || props.saving}
                        onClick={() => void props.onSetSmallModel(col.id)}
                        style={{ padding: '3px 8px', 'font-size': 'var(--fs-2xs)', 'min-height': '24px' }}
                      >
                        {isSmall() ? 'Current Small' : 'Set Small'}
                      </button>
                    </div>
                  </div>

                  {/* Speed block */}
                  <div class="bench-section">
                    <div class="bench-section-head">
                      <span>Speed</span>
                      <Show when={isFastest()}>
                        <span class="bench-winner">Fastest</span>
                      </Show>
                    </div>
                    <div class="bench-metric-row">
                      <span class="bench-metric-label">Latency</span>
                      <span class="bench-metric-val">
                        {col.result ? `${col.result.latencyMs} ms` : 'Not run yet'}
                      </span>
                    </div>
                    <div class="bench-bar-track" aria-hidden="true">
                      <div
                        class="bench-bar-fill"
                        style={{
                          width: `${col.result?.ok ? speedPct() : 0}%`,
                          background: isFastest() ? 'var(--ok)' : 'var(--accent)',
                        }}
                      />
                    </div>
                    <div class="bench-metric-row">
                      <span class="bench-metric-label">Throughput</span>
                      <span class="bench-metric-val">
                        {col.result
                          ? col.result.tokensPerSec !== null
                            ? `${col.result.tokensPerSec} tok/s`
                            : 'Unavailable'
                          : '—'}
                      </span>
                    </div>
                    <div class="bench-metric-row">
                      <span class="bench-metric-label">Provider health</span>
                      <span class="bench-metric-val">
                        {col.providerHealth?.latencyMs
                          ? `${col.providerHealth.status ?? 'ok'} · ${col.providerHealth.latencyMs} ms`
                          : col.providerHealth?.status ?? '—'}
                      </span>
                    </div>
                  </div>

                  {/* Cost block */}
                  <div class="bench-section">
                    <div class="bench-section-head">
                      <span>Cost per token</span>
                      <Show when={isCheapestMeasured() || (!lastRunTimestamp() && isCheapestBlended())}>
                        <span class="bench-winner">Lowest cost</span>
                      </Show>
                    </div>
                    <div class="bench-metric-row">
                      <span class="bench-metric-label">Input / 1M</span>
                      <span class="bench-metric-val">{formatUsdRatePer1M(col.inputPer1M)}</span>
                    </div>
                    <div class="bench-metric-row">
                      <span class="bench-metric-label">Output / 1M</span>
                      <span class="bench-metric-val">{formatUsdRatePer1M(col.outputPer1M)}</span>
                    </div>
                    <div class="bench-metric-row">
                      <span class="bench-metric-label">Est. / 1K (3:1)</span>
                      <span class="bench-metric-val">{formatUsdPer1k(col.blendedPer1k)}</span>
                    </div>
                    <div class="bench-bar-track" aria-hidden="true">
                      <div
                        class="bench-bar-fill"
                        style={{
                          width: `${costPct()}%`,
                          background: isCheapestBlended() ? 'var(--ok)' : 'var(--fg-muted)',
                        }}
                      />
                    </div>
                    <div class="bench-metric-row">
                      <span class="bench-metric-label">Measured run</span>
                      <span class="bench-metric-val">
                        {col.result ? formatRunCostUsd(col.result.costUsd) : '—'}
                      </span>
                    </div>
                    <div class="bench-metric-row">
                      <span class="bench-metric-label">Tokens (in/out)</span>
                      <span class="bench-metric-val">
                        {col.result
                          ? col.result.inputTokens !== null && col.result.outputTokens !== null
                            ? `${col.result.inputTokens} / ${col.result.outputTokens}`
                            : 'Not exposed'
                          : col.telemetry
                            ? `${col.telemetry.inputTokens + col.telemetry.outputTokens} hist.`
                            : '—'}
                      </span>
                    </div>
                    <div class="bench-subnote">
                      {col.priced ? 'Known pricing tariff' : 'Default fallback rate ($1 / $2 per 1M)'}
                      {' · '}
                      Ctx {formatContextWindow(col.context)}
                    </div>
                  </div>

                  {/* Output or Error preview */}
                  <Show when={col.result}>
                    {(res) => (
                      <div class="bench-section">
                        <div class="bench-section-head">
                          <span>{res().ok ? 'Response preview' : 'Run error'}</span>
                        </div>
                        <Show
                          when={res().ok}
                          fallback={
                            <div class="bench-error-text">{res().error || 'Request failed'}</div>
                          }
                        >
                          <div class="bench-preview">
                            {res().outputPreview || '(empty completion)'}
                          </div>
                        </Show>
                      </div>
                    )}
                  </Show>
                </section>
              )
            }}
          </For>
        </div>
      </Show>

      {/* Full model catalog matrix */}
      <div style={{ 'margin-top': '18px' }}>
        <div
          style={{
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
            gap: '10px',
            'flex-wrap': 'wrap',
            'margin-bottom': '10px',
          }}
        >
          <div class="settings-section-title" style={{ 'margin-bottom': '0' }}>
            All Provider Models ({tableRows().length})
          </div>
          <div style={{ display: 'flex', gap: '8px', 'align-items': 'center', 'flex-wrap': 'wrap' }}>
            <select
              class="input"
              value={filterProvider()}
              aria-label="Filter catalog by provider"
              onChange={(e) => setFilterProvider(e.currentTarget.value)}
              style={{ 'font-size': 'var(--fs-xs)', padding: '4px 8px', width: 'auto' }}
            >
              <option value="">All providers</option>
              <For each={providerOptions()}>
                {(p) => <option value={p.providerId}>{p.providerName}</option>}
              </For>
            </select>
            <select
              class="input"
              value={sortBy()}
              aria-label="Sort catalog models"
              onChange={(e) => setSortBy(e.currentTarget.value as BenchmarkSortKey)}
              style={{ 'font-size': 'var(--fs-xs)', padding: '4px 8px', width: 'auto' }}
            >
              <option value="blended">Sort: Est. $/1K (3:1)</option>
              <option value="input">Sort: Input $/1M</option>
              <option value="output">Sort: Output $/1M</option>
              <option value="usage">Sort: Most used</option>
              <option value="provider">Sort: Provider</option>
            </select>
          </div>
        </div>

        <div class="bench-table-wrap">
          <table class="perm-table">
            <thead>
              <tr>
                <th>Model</th>
                <th>Provider</th>
                <th>Context</th>
                <th>Input $/1M</th>
                <th>Output $/1M</th>
                <th>Est. $/1K</th>
                <th>Gateway Usage</th>
                <th>Compare</th>
              </tr>
            </thead>
            <tbody>
              <For each={tableRows()}>
                {(m) => {
                  const inCompare = () => selectedIds().includes(m.id)
                  const blended = blendedPer1kUsd(m.inputPer1M, m.outputPer1M)
                  return (
                    <tr>
                      <td>
                        <div style={{ 'font-weight': '600', color: 'var(--fg)', 'font-size': 'var(--fs-xs)' }}>
                          {m.name}
                        </div>
                        <div style={{ 'font-family': 'var(--font-mono)', 'font-size': 'var(--fs-2xs)', color: 'var(--fg-faint)' }}>
                          {m.id}
                        </div>
                      </td>
                      <td style={{ 'font-size': 'var(--fs-xs)' }}>
                        <span>{m.providerName}</span>
                        <Show when={!m.hasKey}>
                          <span style={{ color: 'var(--warn)', 'margin-left': '4px' }}>· no key</span>
                        </Show>
                      </td>
                      <td class="bench-num" style={{ 'font-size': 'var(--fs-xs)' }}>
                        {formatContextWindow(m.context)}
                      </td>
                      <td class="bench-num" style={{ 'font-size': 'var(--fs-xs)' }}>
                        {formatUsdRatePer1M(m.inputPer1M)}
                      </td>
                      <td class="bench-num" style={{ 'font-size': 'var(--fs-xs)' }}>
                        {formatUsdRatePer1M(m.outputPer1M)}
                      </td>
                      <td class="bench-num" style={{ 'font-size': 'var(--fs-xs)' }}>
                        <span>{formatUsdPer1k(blended)}</span>
                        <Show when={!m.priced}>
                          <span style={{ color: 'var(--fg-faint)', 'font-size': 'var(--fs-2xs)' }}> est.</span>
                        </Show>
                      </td>
                      <td class="bench-num" style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-subtle)' }}>
                        {m.telemetry
                          ? `${m.telemetry.requests} req · ${formatRunCostUsd(m.telemetry.costUSD)}`
                          : '—'}
                      </td>
                      <td>
                        <button
                          type="button"
                          class={inCompare() ? 'btn btn-solid' : 'btn btn-outline'}
                          onClick={() => handleToggleModelInComparison(m.id)}
                          aria-label={inCompare() ? `Remove ${m.id} from comparison` : `Compare ${m.id}`}
                          style={{ padding: '3px 8px', 'font-size': 'var(--fs-2xs)', 'min-height': '24px' }}
                        >
                          {inCompare() ? 'In View' : '+ Compare'}
                        </button>
                      </td>
                    </tr>
                  )
                }}
              </For>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
