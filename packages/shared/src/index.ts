/**
 * Mira Shared — barrel exports
 *
 * Keep minimal but functional.
 * Consumers: @mira/server, @mira/tui, @mira/web
 */

// Schemas — explicit to avoid name collisions (skillSchema in tools vs agents)
export {
  readSchema,
  writeSchema,
  editSchema,
  patchSchema,
  globSchema,
  grepSchema,
  lspSchema,
  bashSchema,
  taskSchema,
  todowriteSchema,
  questionSchema,
  planSchema,
  exitPlanSchema,
  websearchSchema,
  webfetchSchema,
  memorySearchSchema,
  memoryWriteSchema,
  sessionListSchema,
  sessionForkSchema,
  skillToolSchema,
  skillSchema as skillToolInputSchema,
  configToolSchema,
  diagnoseSchema,
  analyzeImageSchema,
  parseDocumentSchema,
  toolSchemas,
  toolNames,
  TOOL_COUNT,
  toolCategories,
  toolDescriptions,
} from './schemas/tools.js'
export type { ToolName, ToolCategory } from './schemas/tools.js'

export * from './schemas/session.js'
export * from './schemas/config.js'
export * from './schemas/protocol.js'

// Agents (AGENTS.md + Skills) — keep skill definition distinct
export {
  AGENTS_FILES,
  SKILL_DIRS,
  MAX_AGENTS_CHARS,
  MAX_SKILL_CHARS,
  skillFrontmatterSchema,
  skillSchema as agentSkillSchema,
  agentsContextSchema,
  stripFrontmatter,
  parseSkillMarkdown,
  selectAgentsMd,
  loadAgentsContext,
  buildAgentsPromptPart,
  buildSystemPrompt,
} from './agents/index.js'
export type { Skill, AgentsContext, AgentsFileName } from './agents/index.js'

// Utils
export { expandEnv, expandEnvTemplate, sanitizeForLog } from './utils/env.js'
export { createLogger } from './utils/logger.js'
export { createClient, ApiError } from './utils/client.js'
export { apiFetch } from './utils/fetch.js'
export type { ApiFetchOpts } from './utils/fetch.js'
export {
  resolveBunBinary,
  safeTempFile,
  normalizeDbPath,
  serverCwd,
  isSafeWritePath,
  safeSpawnArgs,
} from './utils/paths.js'
export type { Logger, LogLevel } from './utils/logger.js'
export type { ClientOptions, ReqInit } from './utils/client.js'
export {
  WS_CLOSE_UNAUTHORIZED,
  MAX_WS_EVENT_BYTES,
  MAX_REPORTED_WS_GAPS,
  safeParseWsServerEvent,
  boundedMissingSequences,
  classifyWsClose,
  formatHttpErrorMessage,
} from './utils/ws-contract.js'
export type { ValidatedWsServerEvent, WsParseResult } from './utils/ws-contract.js'

// Types (canonical TS types; schemas also export inferred Zod types)
export * from './types/index.js'
