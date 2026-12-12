# Self-hosting Mira

Run Mira on your own machine or a small VPS with Docker. No cloud account is needed beyond an LLM key.

## 1. Requirements

- Docker (Compose v2 optional)
- An LLM key. Mira reads `GEMINI_API_KEY` / `GOOGLE_GENERATIVE_AI_API_KEY` (Google AI Studio), `OPENROUTER_API_KEY` or `NVIDIA_API_KEY`. See `.env.example`.

## 2. Configure

```bash
mkdir -p ~/.mira && umask 077
cat > ~/.mira/mira.env <<EOF2
MIRA_TOKEN=$(openssl rand -hex 32)
MIRA_APPROVAL_SIGNING_KEY=$(openssl rand -hex 32)
GEMINI_API_KEY=<your Google AI Studio key>
EOF2
```

- `MIRA_TOKEN` is the bearer token for the API. The container **refuses to start without it** when `NODE_ENV=production` (the image default).
- `MIRA_APPROVAL_SIGNING_KEY` signs approval receipts. Without it they are unsigned and the server warns.
- Never commit this file. Keep it `0600`.

## 3. Run

The image listens on **4096** and stores its SQLite database in `/app/data`.

```bash
docker run -d --name mira --restart unless-stopped \
  -p 4096:4096 \
  --env-file ~/.mira/mira.env \
  -v mira-data:/app/data \
  ghcr.io/slab1/mira:latest
```

Use `:latest`. It is built once by the CD workflow for both `linux/amd64` and `linux/arm64`, so it runs on
x86 servers and on Arm machines such as Oracle's free Ampere A1 and Raspberry Pi. Other tags: the 7-character
commit SHA and release versions. The Deployment workflow deploys that same SHA-tagged image, it does not build
its own.

If the package is private, run `docker login ghcr.io` first (a token with `read:packages`).

Or with the repo's compose file: copy `.env.example` to `.env`, fill it in, then `docker compose up -d`.

## 4. Verify

```bash
curl -f http://localhost:4096/healthz                      # public, returns 200
curl -s -o /dev/null -w "%{http_code}\n" http://localhost:4096/evolution/health   # 401 without a token
curl -H "Authorization: Bearer $MIRA_TOKEN" http://localhost:4096/evolution/health
```

## 5. Local development

For hacking on Mira itself use `bun run dev` in `packages/server`. It sets `MIRA_DEV_MODE=1`, which relaxes auth.
Any other environment (including `NODE_ENV` unset) is treated as production and is secure by default.

## 6. Updating

```bash
docker pull ghcr.io/slab1/mira:latest && docker rm -f mira && # re-run the command in step 3
```

The `mira-data` volume keeps your database across upgrades.

## 7. Automated deploys (optional)

`.github/workflows/deployment.yml` can deploy over SSH to staging, canary and production servers.
It is off until the repository variable `DEPLOY_ENABLED` is `true`. Per GitHub Environment you need
`MIRA_TOKEN`, `MIRA_APPROVAL_SIGNING_KEY`, and `<ENV>_HOST`, `<ENV>_USER`, `<ENV>_SSH_KEY` (optional `<ENV>_PORT`).
The target host needs Docker, and its SSH user must be in the `docker` group.

## 8. Self-improvement PRs (optional)

Mira can open pull requests for patches that passed verification and approval. It never edits the running container: it makes a throwaway clone, applies the patch there, pushes a `mira/autopilot/*` branch and opens a PR. You review and merge as usual, and CI plus your image rebuild ship it.

```
MIRA_AUTOPILOT=1
MIRA_PR_REPO=owner/repo      # repository to open PRs against
MIRA_PR_BASE=main            # optional, default main
GITHUB_PAT=...               # fine-grained token: Contents and Pull requests read/write on that repo only
MIRA_EVOLUTION_SYNTHESIZE=1  # optional: let the coordinator draft the diff itself
```

Without `MIRA_AUTOPILOT=1` nothing is pushed. Without a token the branch is pushed only if git has other credentials, and no PR is opened.
