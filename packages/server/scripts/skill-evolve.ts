/** Usage: bun scripts/skill-evolve.ts <register|status|binding|approve|activate|rollback> ... (see skills/skill-evolution-cli.ts) */
import { runSkillEvolutionCli } from '../src/skills/skill-evolution-cli'
import { openRegistry } from '../src/skills/skill-evolution-runtime'

process.exit(
  runSkillEvolutionCli(
    process.argv.slice(2),
    (allowUnsigned) => openRegistry(process.env, { allowUnsigned }),
    {
      out: (s) => console.log(s),
      err: (s) => console.error(s),
    },
  ),
)
