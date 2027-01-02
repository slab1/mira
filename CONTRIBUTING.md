# Contributing to Mira

## Branch Naming

| Pattern                 | Purpose            | Example                  |
| ----------------------- | ------------------ | ------------------------ |
| `feat/<short-name>`     | New feature        | `feat/memory-search`     |
| `fix/<short-name>`      | Bug fix            | `fix/session-timeout`    |
| `refactor/<short-name>` | Code restructuring | `refactor/tool-registry` |
| `chore/<short-name>`    | Tooling/config     | `chore/update-deps`      |
| `docs/<short-name>`     | Documentation      | `docs/api-reference`     |

## Commit Convention

Mira uses [Conventional Commits](https://www.conventionalcommits.org/). Enforced by commitlint on every commit.

```
<type>(<scope>): <subject>

<body>

<footer>
```

**Types:** `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `build`, `chore`, `style`, `revert`, `ci`, `init`

**Scopes:** `server`, `web`, `tui`, `cli`, `shared`, `slack`, `vscode`, `deps`, `ci`, `dx`, `eval`, `gateway`, `memory`, `auth`, `guardrails`, `lsp`, `mcp`

**Examples:**

```
feat(memory): add semantic search retrieval
fix(server): handle concurrent session writes
chore(deps): bump hono to 4.7.0
```

## Development Workflow

```bash
# 1. Create feature branch
git checkout -b feat/my-feature

# 2. Make changes (hooks run automatically on commit)
git add .
git commit -m "feat(server): add new endpoint"

# 3. Push and create PR
git push -u origin feat/my-feature

# 4. CI runs automatically (typecheck → build → test → eval)

# 5. Merge after approval + green CI
```

## Pre-commit Hooks

Installed via Husky. On every `git commit`:

1. **lint-staged** runs Prettier + ESLint on staged files
2. **commitlint** validates commit message format

To bypass (emergency only):

```bash
git commit --no-verify -m "chore: emergency fix"
```

## Pull Requests

1. Fill out the PR template completely
2. Link the issue it fixes
3. Ensure CI is green
4. Get at least 1 approval
5. Squash-merge (keeps main history clean)

## Outside contributors

Fork, branch, open a PR; a maintainer reviews and merges. You do not need a Mira admin key to
contribute. Never include API keys or tokens in code, issues or PRs. Changes under `auth/`,
`permission/`, `tools/`, `sandbox/`, `policy/`, `evolution/` and `routes/config|mcp|community`
are security-sensitive and get closer review (see `.github/CODEOWNERS`). Roles and tenants:
[docs/ROLES_AND_TENANTS.md](docs/ROLES_AND_TENANTS.md).

## Sign-off (DCO)

Every commit must carry a `Signed-off-by` line (`git commit -s`), certifying the
[Developer Certificate of Origin](https://developercertificate.org/): you wrote the change or
have the right to submit it under the project's open-source license (Apache-2.0). Do not submit
code copied from other projects unless its license allows it, and say where it came from in the
PR.

The DCO is a certification of origin only. It does not transfer ownership and does not grant the
maintainer any rights beyond Apache-2.0. If the maintainer ever wants to offer contributed code
under additional (for example commercial) terms, that will need a separate, explicit Contributor
License Agreement (CLA) that you can accept or decline. Until one exists, contributions are
accepted under Apache-2.0 only.

## Project Structure

```
mira/
├── packages/
│   ├── server/    — Core engine (Bun + Hono)
│   ├── web/       — SolidJS web client
│   ├── tui/       — SolidJS terminal UI
│   ├── cli/       — CLI tool (npx mira)
│   ├── shared/    — Shared types/utils
│   ├── slack/     — Slack integration
│   └── vscode-mira/ — VS Code extension
├── turbo.json     — Turborepo task config
└── .github/       — CI/CD workflows
```

## Governance boundary lint

`node scripts/ci/check-boundaries.js` (run in CI) keeps authority code separate from code that
generates or suggests changes: signing primitives (`createHmac`, signing-key env names) only in
`evolution/approval-signing.ts`; governance files must not import provider-facing files;
provider-facing files (gateway, candidate/synthesizer/research code) must not import approval,
signing, budget or rollback mutators. The baseline (`scripts/ci/boundaries-baseline.json`) is
empty and may only shrink. If it fails, fix the import; never add to the baseline without the
owner's approval. The rule lists live at the top of the script.

## Lint ratchet

`bun run lint` fails if the repo has more than 0 warnings (`--max-warnings` in the root `package.json`), so new unused imports, unused variables and `let` that should be `const` cannot slip in. When you remove warnings, lower the number in the same PR. Never raise it; fix the warning or prefix an intentionally unused name with `_`.
