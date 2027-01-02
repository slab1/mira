/**
 * Service Initialization
 * Initialize all core services aligned with bootstrap/main.ts
 */

import { isProduction } from '../auth/dev-mode.js'
import { Bus } from '../bus/index.js'
import { SubgatewayRegistry } from '../gateway/registry.js'
import { GatewayRouter, createRoutingGateway } from '../gateway/router.js'
import { ToolRegistry } from '../tools/registry.js'
import { PermissionManager } from '../permission/index.js'
import { MCPManager } from '../mcp/index.js'
import {
  GuardrailsManager,
  isEnforceEnabled,
  parseEnforceEnv,
  isProductionEnvironment,
  warnIfEnforcementOffInProduction,
} from '../guardrails/index.js'
import { createLearningSystem, type LearningSystem } from '../learning/index.js'
import { SessionPrompt } from '../session/prompt.js'
import { createRepoGraph } from '../repo/graph.js'
import { createSemanticGraph } from '../repo/semantic.js'
import { codeGraphFor } from '../codegraph/index.js'
import { LatencyTracker } from '../patching/latency.js'
import { CanaryManager } from '../canary/canary.js'
import { ShadowMira } from '../shadow/shadow.js'
import { CoordinationHub, createSqliteCoordinationStore } from '../agents/coordination.js'
import { ImprovementLedger } from '../evolution/ledger.js'
import { EvolutionObserver } from '../evolution/observer.js'
import { EvolutionMemory } from '../memory-evolution/evolution-memory.js'
import { OnlineResearchService } from '../research/online-research.js'
import { EngineRegistry } from '../engines/registry.js'
import { AgentEngine } from '../engines/agent.js'
import { MemoryEngine } from '../engines/memory.js'
import { RetrievalEngine } from '../engines/retrieval.js'
import { ensureMemoryStorage } from '../memory/memory_controller.js'
import { PlanningEngine } from '../engines/planning.js'
import { EvaluationEngine } from '../engines/evaluation.js'
import { LearningEngine } from '../engines/learning.js'
import { ToolEngine } from '../engines/tool.js'
import { SecurityEngine } from '../engines/security.js'
import { ModelEngine } from '../engines/model.js'
import { EvolutionEngine } from '../engines/evolution.js'
import { ShadowEngine } from '../engines/shadow.js'
import { LedgerEngine } from '../engines/ledger.js'
import { ResearchEngine } from '../engines/research.js'
import { PatchEngine } from '../engines/patch.js'
import { SelfHealingEngine } from '../engines/self-healing.js'
import { createGovernanceArtifactVerifier } from '../engines/governance-verifier.js'
import { createSqliteEngineStateStore } from '../engines/state-store.js'
import type { MiraDB } from '../storage/db.js'
import type { MiraConfig } from '../types/index.js'
import { WorkspaceManager } from '../workspace/manager.js'
import { resolveMiraRepoRoot } from '../util/repo-root.js'
import { expandApiKey, expandEnv } from '../providers/auth.js'
import { isLocalProviderId, isLocalBaseUrl } from '../gateway/models.js'
import { getVariantRouter } from '../patching/governance/traffic.js'
import { getVariantScope } from '../patching/governance/variant-scope.js'
import { log, warn } from '../util/logger.js'

export interface Services {
  bus: Bus
  permissions: PermissionManager
  guardrails: GuardrailsManager
  registry: SubgatewayRegistry
  router: GatewayRouter
  gateway: ReturnType<typeof createRoutingGateway>
  learning: LearningSystem
  repoGraph: ReturnType<typeof createRepoGraph>
  semanticGraph: ReturnType<typeof createSemanticGraph>
  codeGraph: ReturnType<typeof codeGraphFor>
  tools: ToolRegistry
  mcp: MCPManager
  prompt: SessionPrompt
  workspaceManager: WorkspaceManager
  latencyTracker: LatencyTracker
  engineRegistry: EngineRegistry
  canary: CanaryManager
  shadow: ShadowMira | null
  coordination: CoordinationHub
  ledger: ImprovementLedger
  observer: EvolutionObserver
  onlineResearch: OnlineResearchService
  evolutionMemory: EvolutionMemory
}

/**
 * Initialize all core services consistently with main.ts
 */
export async function initializeServices(config: MiraConfig, db: MiraDB): Promise<Services> {
  log(`initializing services...`)

  const bus = new Bus()
  const permissions = new PermissionManager(config.permission)
  const guardrails = new GuardrailsManager(undefined, config, db)
  const enforce = parseEnforceEnv() ?? config.guardrails?.enforce ?? isProductionEnvironment()
  warnIfEnforcementOffInProduction(enforce)

  const registry = new SubgatewayRegistry(config)
  const router = new GatewayRouter(registry, config)
  const gateway = createRoutingGateway(registry, router)

  const miraRepoRoot = resolveMiraRepoRoot()
  const workspaceManager = new WorkspaceManager({ db })
  try {
    workspaceManager.recoverOnStartup()
  } catch (err) {
    warn('workspace startup recovery failed:', String(err))
  }

  const latencyTracker = new LatencyTracker()
  const learning = createLearningSystem({
    db,
    bus,
    gateway,
    rootDir: miraRepoRoot,
    workspaceManager,
    measurementTracker: () => latencyTracker,
  })
  await learning.knowledge.load()

  const repoGraph = createRepoGraph({ db, rootDir: miraRepoRoot })
  const semanticGraph = createSemanticGraph({ db, rootDir: miraRepoRoot })
  const codeGraph = codeGraphFor(db)

  const tools = new ToolRegistry({ db, bus, permissions, gateway, guardrails })
  await tools.registerAll()

  const mcp = new MCPManager({ bus, tools, config: config.mcp, guardrails })
  await mcp.connectAll()

  const prompt = new SessionPrompt({
    db,
    bus,
    gateway,
    registry,
    router,
    tools,
    permissions,
    workspaceManager,
    knowledge: learning.knowledge,
    usage: learning.usage as any,
  })
  tools.setSubagentRunner((opts) =>
    prompt.runSubagent({
      prompt: opts.prompt,
      parentID: opts.parentID,
      agent: opts.agent,
      model: opts.model,
      title: opts.title,
      cwd: opts.cwd,
      projectId: opts.projectId,
      projectName: opts.projectName,
      targetFolder: opts.targetFolder,
      workspaceId: opts.workspaceId,
      signal: opts.signal,
      onSessionCreated: opts.onSessionCreated,
    }),
  )
  tools.setDefaultCtx({
    db,
    bus,
    workspaceManager,
    forkRunner: (opts) => prompt.forkSession(opts),
  })

  const ledger = new ImprovementLedger(db, bus)
  const observer = new EvolutionObserver({
    bus,
    registry: registry as unknown as { hasKey: (k: string) => boolean },
  })

  const hasKeyCheck = (k: string): boolean => {
    try {
      const cfg = (
        config as unknown as {
          provider?: Record<string, { options?: { apiKey?: string | string[]; baseURL?: string } }>
        }
      ).provider?.[k]
      if (expandApiKey(cfg?.options?.apiKey, k).length > 0) return true
      if (k !== 'colibri') {
        if (isLocalProviderId(k)) return true
        const baseURL = expandEnv(cfg?.options?.baseURL ?? '')
        if (baseURL && isLocalBaseUrl(baseURL)) return true
      }
      return false
    } catch {
      return false
    }
  }

  try {
    ensureMemoryStorage()
  } catch {}

  const engineRegistry = new EngineRegistry()
  try {
    engineRegistry.setStateStore(createSqliteEngineStateStore(db))
  } catch {}
  engineRegistry.setEventSink((ev) => {
    try {
      bus.publish({
        type: ev.type,
        payload: ev.payload,
        timestamp: Date.now(),
      })
    } catch {}
  })
  const countTable = (sql: string): number => {
    try {
      const row = db.sqlite.prepare(sql).get() as { c?: number } | undefined
      return typeof row?.c === 'number' ? row.c : 0
    } catch {
      return 0
    }
  }
  const resolvePrimaryProvider = (): string => {
    const c = config as unknown as {
      model?: string
      routing?: { defaultProvider?: string }
      provider?: Record<string, unknown>
    }
    const configured = c.routing?.defaultProvider?.trim()
    if (configured && hasKeyCheck(configured)) return configured
    const fromModel = c.model?.split('/')[0]?.trim()
    if (fromModel && hasKeyCheck(fromModel)) return fromModel
    for (const cand of ['nvidia', 'openrouter', 'anthropic', 'openai', 'google', 'deepseek']) {
      if (hasKeyCheck(cand)) return cand
    }
    for (const k of Object.keys(c.provider ?? {})) {
      if (k !== 'colibri' && hasKeyCheck(k)) return k
    }
    return configured || fromModel || 'openrouter'
  }
  const resolveColibriBaseURL = (): string => {
    const raw = (
      config as unknown as { provider?: { colibri?: { options?: { baseURL?: string } } } }
    ).provider?.colibri?.options?.baseURL
    return process.env.COLI_BASE_URL?.trim() || raw?.trim() || 'http://127.0.0.1:8088/v1'
  }
  engineRegistry.register(new AgentEngine())
  engineRegistry.register(new MemoryEngine())
  engineRegistry.register(new RetrievalEngine())
  engineRegistry.register(new PlanningEngine())
  engineRegistry.register(new EvaluationEngine())
  engineRegistry.register(
    new LearningEngine({
      schedulerStatus: () => {
        try {
          return learning.scheduler.status()
        } catch {
          return null
        }
      },
    }),
  )
  engineRegistry.register(
    new ToolEngine({
      count: () => {
        try {
          return tools.count()
        } catch {
          return 0
        }
      },
      hasKey: hasKeyCheck,
    }),
  )
  engineRegistry.register(new SecurityEngine({ isEnforceEnabled }))
  engineRegistry.register(
    new ModelEngine({
      providerKeys: () => Object.keys(config.provider ?? {}),
      hasKey: hasKeyCheck,
      healthSnapshot: () => {
        try {
          return (
            registry as unknown as {
              healthSnapshot: () => {
                lanes: Record<string, unknown>
                providers: Record<string, unknown>
              }
            }
          ).healthSnapshot()
        } catch {
          return { lanes: {}, providers: {} }
        }
      },
      primary: resolvePrimaryProvider,
      fallback: 'colibri',
      colibriBaseURL: resolveColibriBaseURL,
    }),
  )
  engineRegistry.register(
    new EvolutionEngine({
      proposalCount: async () => {
        try {
          return (await learning.governance?.list())?.length ?? 0
        } catch {
          return 0
        }
      },
      verifyLedgerIntegrity: () => {
        try {
          return ledger.verifyIntegrity().valid
        } catch {
          return false
        }
      },
    }),
  )
  let shadowRef: ShadowMira | null = null
  engineRegistry.register(
    new ShadowEngine({
      activeRuns: () => shadowRef?.count() ?? 0,
      checkIsolation: () => Boolean(shadowRef?.health().isolated),
      getMeasurements: () => {
        if (!shadowRef) return []
        return shadowRef
          .list()
          .filter((rec) => rec.benchmark?.aggregated && rec.measurementProvenance === 'measured')
          .map((rec) => ({
            baseline: {
              ...rec.benchmark!.aggregated.production,
              securityPassed: true,
            },
            candidate: {
              ...rec.benchmark!.aggregated.candidate,
              securityPassed: rec.benchmark!.verifier?.security.passed ?? true,
            },
            latencyMs: rec.benchmark!.aggregated.candidate.latencyMs,
            costDelta:
              rec.benchmark!.aggregated.candidate.costPerTask -
              rec.benchmark!.aggregated.production.costPerTask,
          }))
      },
    }),
  )
  engineRegistry.register(
    new LedgerEngine({
      entryCount: async () => {
        try {
          return (await ledger.list(100))?.length ?? 0
        } catch {
          return 0
        }
      },
      integrityOk: () => ledger.verifyIntegrity().valid,
    }),
  )
  engineRegistry.register(
    new ResearchEngine({
      validatedCount: () => countTable('SELECT COUNT(*) as c FROM knowledge_entries'),
    }),
  )
  engineRegistry.register(
    new PatchEngine({
      snapshotCount: () => countTable('SELECT COUNT(*) as c FROM file_snapshots'),
    }),
  )
  engineRegistry.register(
    new SelfHealingEngine({
      healedCount: () =>
        countTable(`SELECT COUNT(*) as c FROM evolution_ledger WHERE verdict = 'verified'`),
      activeAnomalies: () => 0,
    }),
  )
  if (learning.governance) {
    engineRegistry.setArtifactVerifier(createGovernanceArtifactVerifier(learning.governance))
  }

  let shadow: ShadowMira | null = null
  if (config.features?.shadowMira !== false) {
    shadow = new ShadowMira({
      registry: engineRegistry,
      bus,
      gatewayRegistry: registry as unknown as { healthSnapshot: () => unknown },
    })
    shadowRef = shadow
  }

  let coordination: CoordinationHub
  try {
    coordination = new CoordinationHub({
      store: createSqliteCoordinationStore(db),
      strictPersistence: true,
    })
  } catch (coordErr) {
    if (isProduction()) throw coordErr
    coordination = new CoordinationHub()
  }

  const canary = new CanaryManager({
    registry: engineRegistry,
    bus,
    ledger,
    db,
    gatewayRegistry: registry as unknown as never,
    shadow: shadow ?? undefined,
    variantRouter: getVariantRouter(),
    variantScope: getVariantScope(),
  })

  const onlineResearch = new OnlineResearchService({
    db,
    bus,
    knowledge: learning.knowledge,
    gateway,
  })

  const evolutionMemory = new EvolutionMemory(db, bus)

  log(`services initialized`)

  return {
    bus,
    permissions,
    guardrails,
    registry,
    router,
    gateway,
    learning,
    repoGraph,
    semanticGraph,
    codeGraph,
    tools,
    mcp,
    prompt,
    workspaceManager,
    latencyTracker,
    engineRegistry,
    canary,
    shadow,
    coordination,
    ledger,
    observer,
    onlineResearch,
    evolutionMemory,
  }
}
