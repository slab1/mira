/**
 * Mira Shared — 7-Layer Config Zod Schemas
 *
 * Layers (low → high priority, last wins):
 *   1. defaults   — hard-coded DEFAULT_CONFIG
 *   2. system     — /etc/mira/mira.json (machine-wide)
 *   3. global     — ~/.mira/mira.json (user-wide)
 *   4. project    — ./mira.json | ./mira.jsonc (repo)
 *   5. local      — ./.mira/local.json (gitignored, per-clone overrides)
 *   6. env        — MIRA_MODEL, OPENROUTER_API_KEY, etc. (process env)
 *   7. override   — CLI flags / runtime override (highest)
 *
 * Layered config + Mira specifics (model gateway, permission matrix).
 */
import { z } from 'zod'

// ── Primitives ─────────────────────────────────────────────────────
export const permissionActionSchema = z.enum(['allow', 'deny', 'ask'])
export type PermissionAction = z.infer<typeof permissionActionSchema>

export const permissionValueSchema = z.union([
  permissionActionSchema,
  z.record(z.string(), permissionActionSchema),
])

export const mcpServerConfigSchema = z.object({
  type: z.enum(['local', 'remote']).describe('local=stdio, remote=http/sse'),
  command: z.array(z.string()).optional().describe('Command + args for local'),
  args: z
    .array(z.string())
    .optional()
    .describe('Extra args for local (alternative to command slice)'),
  url: z.string().url().optional().describe('URL for remote'),
  enabled: z.boolean().default(true),
  env: z.record(z.string(), z.string()).optional(),
  headers: z
    .record(z.string(), z.string())
    .optional()
    .describe('Headers for remote (values support {env:VAR})'),
  timeoutMs: z.number().int().positive().optional().describe('Per-request timeout in ms'),
  reconnect: z
    .object({
      enabled: z.boolean().optional().default(true),
      maxRetries: z.number().int().min(0).optional().default(5),
      baseDelayMs: z.number().int().positive().optional().default(1000),
      maxDelayMs: z.number().int().positive().optional().default(30_000),
    })
    .optional()
    .describe('Reconnect policy for healthCheck'),
})
export type MCPServerConfig = z.infer<typeof mcpServerConfigSchema>

export const providerModelLimitSchema = z.object({
  context: z.number().int().positive(),
  output: z.number().int().positive(),
})

export const providerModelSchema = z.object({
  name: z.string(),
  limit: providerModelLimitSchema,
})

export const providerOptionsSchema = z.object({
  baseURL: z.string().optional().describe('API base URL (supports {env:VAR} expansion)'),
  apiKey: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe('API key or array of keys for rotation (supports {env:VAR} expansion)'),
  headers: z
    .record(z.string(), z.string())
    .optional()
    .describe('Extra headers (values support {env:VAR} expansion)'),
  timeout: z.number().int().positive().optional().describe('Request timeout in ms'),
  kind: z
    .string()
    .optional()
    .describe(
      'Provider kind: openrouter|anthropic|openai|google|deepseek|nvidia|ollama|lmstudio|vllm|colibri|instinct|local. For a custom provider key, declares which known provider it behaves like (drives capability + cost routing).',
    ),
})
export type ProviderOptions = z.infer<typeof providerOptionsSchema>

export const providerConfigSchema = z.object({
  npm: z.string().optional().describe('NPM package for provider SDK'),
  name: z.string().optional().describe('Display name'),
  options: providerOptionsSchema.default({}),
  models: z.record(z.string(), providerModelSchema).default({}),
})
export type ProviderConfig = z.infer<typeof providerConfigSchema>

export const capabilitySlotSchema = z.enum([
  'chat',
  'reasoning',
  'embed',
  'compact',
  'classify',
  'extract',
  'vision',
])
export type CapabilitySlot = z.infer<typeof capabilitySlotSchema>

export const capabilitySlotPolicySchema = z.enum(['auto', 'local-only', 'cloud-first'])
export type CapabilitySlotPolicy = z.infer<typeof capabilitySlotPolicySchema>

const routingSlotsSchema = z
  .object({
    chat: z.string().min(1),
    reasoning: z.string().min(1),
    embed: z.string().min(1),
    compact: z.string().min(1),
    classify: z.string().min(1),
    extract: z.string().min(1),
    vision: z.string().min(1),
  })
  .partial()

const routingSlotPolicySchema = z
  .object({
    chat: capabilitySlotPolicySchema,
    reasoning: capabilitySlotPolicySchema,
    embed: capabilitySlotPolicySchema,
    compact: capabilitySlotPolicySchema,
    classify: capabilitySlotPolicySchema,
    extract: capabilitySlotPolicySchema,
    vision: capabilitySlotPolicySchema,
  })
  .partial()

export const routingConfigSchema = z.object({
  aliases: z.record(z.string(), z.string()).optional().describe('Model alias → canonical model ID'),
  fallbacks: z.array(z.string()).optional().describe('Fallback model IDs in priority order'),
  defaultProvider: z.string().optional().describe('Default provider when model has no prefix'),
  /**
   * Per-provider request throttling (token bucket per provider:model identity).
   * Previously the RateLimiter existed but nothing ever passed one to the
   * ProviderRegistry, so the enforcement branch could never fire. Omit for the
   * defaults; set `rps: 0` to disable.
   */
  providerRateLimit: z
    .object({
      /** Requests per second per provider:model. Default 10. */
      rps: z.number().positive().optional(),
      /** Burst capacity. Defaults to rps * 2. */
      burst: z.number().int().positive().optional(),
    })
    .optional()
    .describe('Per-provider token-bucket rate limit (in addition to per-lane limits)'),
  /** Subgateway lane routing: task/agent → lane */
  lanes: z
    .record(z.string(), z.string())
    .optional()
    .describe('Lane routing: task or agent → subgateway lane'),
  /** Models that should no longer be used — sessions using them are migrated to fallbacks */
  retiredModels: z.array(z.string()).optional().describe('Retired model IDs to migrate away from'),
  /** Persisted model assignments per capability slot (chat, reasoning, embed, compact, classify, extract) */
  slots: routingSlotsSchema
    .optional()
    .describe('Saved model IDs assigned to capability purposes'),
  /** Per-slot routing policy: auto | local-only | cloud-first */
  slotPolicy: routingSlotPolicySchema
    .optional()
    .describe('Per-slot tier routing policy (auto, local-only, cloud-first)'),
})
export type RoutingConfig = z.infer<typeof routingConfigSchema>

export const loopConfigSchema = z.object({
  maxSteps: z.number().int().positive().optional(),
  contextLimit: z.number().int().positive().optional(),
  compactionThreshold: z.number().min(0).max(1).optional(),
  smallModel: z.string().optional(),
  permissionTimeoutMs: z.number().int().min(10_000).max(3_600_000).optional(),
})
export type LoopConfig = z.infer<typeof loopConfigSchema>

export const agentDefinitionSchema = z.object({
  system: z.string(),
  description: z.string().optional(),
  tools: z.array(z.string()).optional(),
  permissions: z.enum(['readonly', 'standard', 'elevated']).optional(),
  /** per-agent model override — enables Kilo-style cost routing (e.g. ask=flash, code=opus) */
  model: z.string().min(1).optional(),
})
export type AgentDefinition = z.infer<typeof agentDefinitionSchema>

export const autoModelConfigSchema = z.object({
  enabled: z.boolean().optional(),
  tier: z.enum(['cheap', 'balanced', 'max']).optional(),
})
export type AutoModelConfig = z.infer<typeof autoModelConfigSchema>

export const costCapConfigSchema = z.object({
  perTask: z.number().positive().optional(),
  perSession: z.number().positive().optional(),
})
export type CostCapConfig = z.infer<typeof costCapConfigSchema>

export const subgatewayConfigSchema = z.object({
  provider: z.string().optional().describe('Provider key for this lane (e.g. openrouter)'),
  model: z
    .string()
    .optional()
    .describe('Model ID for this lane (e.g. openrouter/anthropic/claude-sonnet-4)'),
  fallback: z.array(z.string()).optional().describe('Fallback model IDs for this lane'),
  rateLimit: z
    .object({
      rps: z.number().positive().optional().describe('Requests per second'),
      burst: z.number().int().positive().optional().describe('Burst capacity'),
    })
    .optional(),
  costCap: costCapConfigSchema.optional().describe('Cost cap per task/session for this lane'),
  retry: z
    .object({
      maxAttempts: z.number().int().positive().optional(),
      baseMs: z.number().int().positive().optional(),
      maxMs: z.number().int().positive().optional(),
    })
    .optional(),
  timeout: z.number().int().positive().optional().describe('Request timeout in ms for this lane'),
  circuitBreaker: z
    .object({
      failureThreshold: z.number().int().positive().optional(),
      resetTimeoutMs: z.number().int().positive().optional(),
    })
    .optional(),
  enabled: z.boolean().optional().describe('Whether this subgateway lane is enabled'),
})
export type SubgatewayConfig = z.infer<typeof subgatewayConfigSchema>

export const guardrailsConfigSchema = z.object({
  enforce: z.boolean().optional(),
  allowedRoots: z.array(z.string()).optional(),
  blockedPaths: z.array(z.string()).optional(),
  blockedCommands: z.array(z.string()).optional(),
  allowedCommands: z.array(z.string()).optional(),
  maxOutputBytes: z.number().int().positive().optional(),
  auditLogPath: z.string().optional(),
})
export type GuardrailsConfig = z.infer<typeof guardrailsConfigSchema>

/** Compliance policy (P3.5) — audit evidence retention. 0 disables a limit. */
export const complianceConfigSchema = z.object({
  /** Days of audit evidence to keep; 0 disables age-based deletion */
  retentionDays: z.number().int().min(0).optional(),
  /** Max audit rows kept (oldest trimmed first); 0 disables the cap */
  maxRows: z.number().int().min(0).optional(),
  /** Revert a run's file edits automatically when verification FAILS (default off) */
  autoRollback: z.boolean().optional(),
  /** Second-model review of agent edits against the task text (default off) */
  editCritic: z.boolean().optional(),
})
export type ComplianceConfig = z.infer<typeof complianceConfigSchema>

/** Feature flags — toggled via Settings → General. Consumed by SessionPrompt. */
export const featuresConfigSchema = z.object({
  /** Inject open todos into the per-turn loadContext system message */
  injectTodosIntoLoadContext: z.boolean().optional(),
  /** Restrict the LLM-visible toolset to the session agent's allowlist */
  enforceLaneContracts: z.boolean().optional(),
  /** Apply per-agent permission profiles (readonly/standard/elevated) before the generic matrix */
  perAgentPermissionProfiles: z.boolean().optional(),
})
export type FeaturesConfig = z.infer<typeof featuresConfigSchema>

/** Tool config — currently the interactive terminal (WS /terminal). */
export const toolsConfigSchema = z.object({
  terminal: z
    .object({
      enabled: z.boolean().optional(),
      sandbox: z.boolean().optional(),
      allowedCommands: z.array(z.string()).optional(),
      timeoutMs: z.number().int().positive().optional(),
    })
    .optional(),
})
export type ToolsConfig = z.infer<typeof toolsConfigSchema>

// ── MiraConfig (layer payload) ─────────────────────────────────────
export const miraConfigSchema = z.object({
  /** Primary model ref: "provider/model-id" or "openrouter/google/gemini-2.5-flash" */
  model: z.string().min(1).default('openrouter/google/gemini-2.5-flash'),
  /** Cheap/fast model for subtasks */
  smallModel: z.string().optional(),
  /** Agentic loop limits */
  loop: loopConfigSchema.optional(),
  /** Permission matrix: tool → action | pattern → action (e.g. "bash:rm *": "deny") */
  permission: z.record(z.string(), permissionValueSchema).default({}),
  /** Guardrails */
  guardrails: guardrailsConfigSchema.optional(),
  /** Compliance policy (P3.5) — audit evidence retention */
  compliance: complianceConfigSchema.optional(),
  /** MCP servers */
  mcp: z.record(z.string(), mcpServerConfigSchema).default({}),
  /** Provider registry (OpenRouter by default) */
  provider: z.record(z.string(), providerConfigSchema).default({}),
  /** Routing: aliases, fallbacks, default provider */
  routing: routingConfigSchema.optional(),
  /** Subgateways: per-lane isolated gateway configs */
  subgateways: z.record(z.string(), subgatewayConfigSchema).optional(),
  /** Custom agent definitions */
  agents: z.record(z.string(), agentDefinitionSchema).optional(),
  /** Auto-model routing (Kilo K8: cheap/balanced/max) */
  autoModel: autoModelConfigSchema.optional(),
  /** Cost cap per task/session in USD (Kilo K8) */
  costCap: costCapConfigSchema.optional(),
  /** Feature toggles (Settings → General): context injection, lane contracts, per-agent permission profiles */
  features: featuresConfigSchema.optional(),
  /** Tool configuration (interactive terminal: enable/sandbox/allowlist/timeout) */
  tools: toolsConfigSchema.optional(),
  /** Optional: theme, debug, etc. */
  theme: z.enum(['dark', 'light', 'system']).optional(),
  debug: z.boolean().optional(),
})
export type MiraConfig = z.infer<typeof miraConfigSchema>

// Partial version for layers that only override a subset
export const partialMiraConfigSchema = miraConfigSchema.partial()
export type PartialMiraConfig = z.infer<typeof partialMiraConfigSchema>

// ── 7 Layers ───────────────────────────────────────────────────────
export const configLayerNameSchema = z.enum([
  'defaults',
  'system',
  'global',
  'project',
  'local',
  'env',
  'override',
])
export type ConfigLayerName = z.infer<typeof configLayerNameSchema>

export const CONFIG_LAYERS: ConfigLayerName[] = [
  'defaults',
  'system',
  'global',
  'project',
  'local',
  'env',
  'override',
]

export const configLayerSchema = z.object({
  name: configLayerNameSchema,
  path: z.string().optional().describe('File path if file-backed'),
  config: partialMiraConfigSchema,
  priority: z.number().int().min(1).max(7),
})

export type ConfigLayer = z.infer<typeof configLayerSchema>

export const CONFIG_FILE_MAP: Record<ConfigLayerName, string | null> = {
  defaults: null,
  system: '/etc/mira/mira.json',
  global: '~/.mira/mira.json',
  project: 'mira.json', // also tries mira.jsonc, .mira/config.json
  local: '.mira/local.json',
  env: null,
  override: null,
}

// ── Env mapping ────────────────────────────────────────────────────
export const envToConfigMap: Record<string, string> = {
  MIRA_MODEL: 'model',
  MIRA_SMALL_MODEL: 'smallModel',
  OPENROUTER_API_KEY: 'provider.openrouter.options.apiKey',
  ANTHROPIC_API_KEY: 'provider.anthropic.options.apiKey',
  OPENAI_API_KEY: 'provider.openai.options.apiKey',
  GOOGLE_GENERATIVE_AI_API_KEY: 'provider.google.options.apiKey',
  GOOGLE_API_KEY: 'provider.google.options.apiKey',
  DEEPSEEK_API_KEY: 'provider.deepseek.options.apiKey',
  NVIDIA_API_KEY: 'provider.nvidia.options.apiKey',
}

/**
 * Parse env vars into a partial config (the env layer).
 *
 * Driven entirely by `envToConfigMap` so the map is the single source of truth —
 * the previous version hard-coded two keys in the body and never produced the
 * provider-key entries its own map promised.
 *
 * Dotted paths (`provider.openai.options.apiKey`) are expanded into nested
 * objects. Values are injected literally; a provider whose config uses a
 * `{env:VAR}` template already resolves through that template instead, and the
 * merge below leaves an explicit env value in place either way.
 */
const ENV_PLACEHOLDER_RE =
  /^(?:MY|YOUR|INSERT|ENTER|PUT|ADD)_[A-Z0-9_]*(?:KEY|TOKEN|SECRET)[A-Z0-9_]*$|^(?:your|my)[-_](?:[a-z]+[-_])*(?:key|secret|token)(?:[-_].*)?$|^(?:replace[-_]?me|change[-_]?me|placeholder|<[^>]+>|\[[^\]]+\])$|^[A-Za-z0-9_-]{2,8}\*{3,}[A-Za-z0-9_-]{2,8}$|^\*+$/i

export function parseEnvConfig(
  env: Record<string, string | undefined> = process.env,
): PartialMiraConfig {
  const out: PartialMiraConfig = {}
  for (const [key, path] of Object.entries(envToConfigMap)) {
    const value = env[key]
    if (value === undefined || value === '') continue
    const trimmed = value.trim()
    if (!trimmed) continue
    if (key.endsWith('_API_KEY') && ENV_PLACEHOLDER_RE.test(trimmed)) {
      continue
    }
    if (
      (key === 'GOOGLE_API_KEY' || key === 'GOOGLE_GENERATIVE_AI_API_KEY') &&
      trimmed.startsWith('AQ.')
    ) {
      continue
    }
    const parts = path.split('.')
    let cursor = out as Record<string, unknown>
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]
      if (typeof cursor[seg] !== 'object' || cursor[seg] === null) cursor[seg] = {}
      cursor = cursor[seg] as Record<string, unknown>
    }
    cursor[parts[parts.length - 1]] = value
  }
  return out
}

// ── Merge ──────────────────────────────────────────────────────────
export function isPlainObject(
  v: PartialMiraConfig | MiraConfig | string | number | boolean | null,
): v is PartialMiraConfig {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Deep merge: arrays replaced, objects merged, primitives last-wins. Used for layer stacking. */
export function mergeConfigs<T extends PartialMiraConfig>(base: T, patch: Partial<T>): T {
  const out: PartialMiraConfig = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue
    const prev = out[k as keyof PartialMiraConfig]
    if (isPlainObject(prev as PartialMiraConfig) && isPlainObject(v as PartialMiraConfig)) {
      out[k as keyof PartialMiraConfig] = mergeConfigs(
        prev as PartialMiraConfig,
        v as PartialMiraConfig,
      ) as never
    } else {
      out[k as keyof PartialMiraConfig] = v as never
    }
  }
  return out as T
}

/** Apply all 7 layers in order → final MiraConfig (validated). */
export function applyLayers(layers: PartialMiraConfig[]): MiraConfig {
  // Start from defaults (layer 1) parsed via zod for defaults
  let acc = miraConfigSchema.parse({}) as MiraConfig
  for (const layer of layers) {
    acc = mergeConfigs(acc, layer)
  }
  // Re-validate final
  return miraConfigSchema.parse(acc)
}

// ── Default config (layer 1) ───────────────────────────────────────
export const DEFAULT_CONFIG: MiraConfig = miraConfigSchema.parse({
  model: 'openrouter/google/gemini-2.5-flash',
  smallModel: 'openrouter/google/gemini-2.0-flash',
  permission: {
    bash: 'ask',
    read: 'allow',
    glob: 'allow',
    grep: 'allow',
    write: 'ask',
    edit: 'ask',
    todowrite: 'ask',
    webfetch: 'allow',
    websearch: 'allow',
  },
  mcp: {},
  provider: {
    openrouter: {
      npm: '@ai-sdk/openai-compatible',
      name: 'OpenRouter',
      options: {
        baseURL: 'https://openrouter.ai/api/v1',
        apiKey: '{env:OPENROUTER_API_KEY}',
        headers: {},
        timeout: 120_000,
        kind: 'openrouter',
      },
      models: {},
    },
  },
  routing: {
    aliases: {},
    fallbacks: ['openrouter/google/gemini-2.5-pro'],
    defaultProvider: 'openrouter',
  },
  subgateways: {
    default: {
      provider: 'openrouter',
      model: 'openrouter/google/gemini-2.5-flash',
      fallback: ['openrouter/google/gemini-2.5-pro'],
      rateLimit: { rps: 10, burst: 20 },
      retry: { maxAttempts: 3, baseMs: 500, maxMs: 10_000 },
      timeout: 120_000,
      circuitBreaker: { failureThreshold: 5, resetTimeoutMs: 30_000 },
      enabled: true,
    },
  },
})
