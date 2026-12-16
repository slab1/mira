/** Usage: bun scripts/bench-tool-surface.ts [servers=5] [toolsPerServer=20] [loaded=3] */
import { ToolRegistry, type RegistryDeps } from '../src/tools/registry'
import { formatReport, measureToolSurface } from '../src/eval/tool-surface-bench'

const [servers = '5', per = '20', loaded = '3'] = process.argv.slice(2)
const registry = new ToolRegistry({
  db: {} as RegistryDeps['db'],
  bus: { subscribe: () => {} } as unknown as RegistryDeps['bus'],
  permissions: {} as RegistryDeps['permissions'],
  gateway: {} as RegistryDeps['gateway'],
})
await registry.registerAll()
const report = measureToolSurface(registry, {
  mcpServers: Number(servers),
  toolsPerServer: Number(per),
  loadedAfterSearch: Number(loaded),
})
console.log(formatReport(report))
