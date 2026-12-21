#!/usr/bin/env bun
/**
 * Mira Slack bot — Socket Mode (no public endpoint / no tunnel)
 *
 * Bridges Slack to the Mira HTTP API over the existing bearer-gated REST/SSE surface.
 *
 * Slack surface:
 *  - Slash command `/mira <prompt>` → create session (owner = MIRA_API_KEY) → stream SSE deltas → reply in-thread
 *  - `app_mention` fallback for channels that can't use slash commands
 *
 * Env:
 *  MIRA_API_URL   — Mira server URL (default http://127.0.0.1:4096)
 *  MIRA_SLACK_RELAY_TOKEN — preferred dedicated relay token for Slack
 *  MIRA_API_KEY   — scoped per-user key (fallback when relay token unset)
 *  MIRA_SLACK_ALLOW_MASTER_TOKEN — set to "1" to explicitly permit reusing MIRA_TOKEN
 *  MIRA_SLACK_ALLOWED_CHANNELS — optional comma-separated Slack channel ID allowlist
 *  SLACK_BOT_TOKEN — xoxb-...
 *  SLACK_APP_TOKEN — xapp-... (Socket Mode)
 *  MIRA_SLACK_AGENT — default agent for Slack turns (default "code")
 */

import { App, LogLevel } from "@slack/bolt"
import type { SlackCommandMiddlewareArgs, SlackEventMiddlewareArgs, AllMiddlewareArgs } from "@slack/bolt"
import { createSession, streamPrompt, checkHealth, truncateForSlack } from "./mira.js"
import { isSlackChannelAllowed, parseAllowedChannels, resolveSlackRelayToken } from "./policy.js"

declare const process: {
  env: Record<string, string | undefined>
  exit(code?: number): never
  on(event: string, listener: (...args: never[]) => void): void
}

const MIRA_API_URL = process.env.MIRA_API_URL ?? "http://127.0.0.1:4096"
const RELAY_AUTH = resolveSlackRelayToken(process.env)
const MIRA_API_KEY = RELAY_AUTH.token
const ALLOWED_CHANNELS = parseAllowedChannels(process.env.MIRA_SLACK_ALLOWED_CHANNELS)
const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN ?? ""
const SLACK_APP_TOKEN = process.env.SLACK_APP_TOKEN ?? ""
const DEFAULT_AGENT = process.env.MIRA_SLACK_AGENT ?? "code"
const slackSessions = new Map<string, Promise<{ id: string }>>()

function miraOpts() {
  return { apiUrl: MIRA_API_URL, apiKey: MIRA_API_KEY }
}

function isMissingCreds(): string | null {
  if (!SLACK_BOT_TOKEN) return "SLACK_BOT_TOKEN is not set"
  if (!SLACK_APP_TOKEN) return "SLACK_APP_TOKEN is not set (Socket Mode requires xapp- token)"
  return null
}

async function runTurn(prompt: string, threadHint?: string, threadKey?: string): Promise<string> {
  let sessionPromise = threadKey ? slackSessions.get(threadKey) : undefined
  if (!sessionPromise) {
    sessionPromise = createSession(
      miraOpts(),
      threadHint ? `Slack: ${threadHint.slice(0, 60)}` : "Slack session",
      DEFAULT_AGENT,
    )
    if (threadKey) {
      slackSessions.set(threadKey, sessionPromise)
      sessionPromise.catch(() => {
        if (slackSessions.get(threadKey) === sessionPromise) slackSessions.delete(threadKey)
      })
    }
  }
  const session = await sessionPromise
  const text = await streamPrompt(miraOpts(), session.id, prompt, {}, undefined)
  // Pass agent via session (created with agent); stream uses session's agent by default
  return text || "_Mira returned no text — check server logs._"
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isSocketDisconnect(e: unknown): boolean {
  const msg = String((e as { stack?: string; message?: string })?.stack ?? e)
  return msg.includes("server explicit disconnect") || msg.includes("token_expired") || msg.includes("invalid_auth")
}

// Socket Mode disconnects surface as unhandled rejections deep inside
// @slack/socket-mode's state machine — translate them into actionable
// guidance instead of a raw finity stack trace.
process.on("unhandledRejection", (reason) => {
  if (isSocketDisconnect(reason)) {
    console.error("[mira-slack] Socket Mode connection rejected by Slack.")
    console.error("[mira-slack] Check SLACK_APP_TOKEN (xapp-…, needs connections:write) and that Socket Mode is enabled on the app.")
    console.error("[mira-slack] The bot token was accepted — only the socket handshake failed. Retrying will not help until the app token is fixed.")
    process.exit(1)
  }
  console.error("[mira-slack] unhandled rejection:", reason)
  process.exit(1)
})

async function start() {
  const missing = isMissingCreds()
  if (missing) {
    console.error(`[mira-slack] ${missing}`)
    console.error("[mira-slack] Set SLACK_BOT_TOKEN and SLACK_APP_TOKEN (Socket Mode) — see packages/slack/README.md")
    if (process.env.MIRA_SLACK_STRICT === "1") {
      process.exit(1)
    }
    // In production, park (don't exit) so the bot stays idle but doesn't crash the process.
    // In dev, exit cleanly so `turbo dev` isn't held forever — slack is opt-in via `turbo dev --filter=slack` or `dev:all`.
    // Set MIRA_SLACK_STRICT=1 to fail fast in CI.
    if (process.env.NODE_ENV === "production") {
      console.warn("[mira-slack] No Slack credentials — bot idle. API stays up; set creds to enable Slack turns.")
      await new Promise(() => {
        setInterval(() => {}, 60_000)
      })
      return
    }
    console.log("[mira-slack] No Slack credentials — bot idle (set SLACK_BOT_TOKEN to enable)")
    process.exit(0)
  }

  if (RELAY_AUTH.error) {
    console.error(`[mira-slack] ${RELAY_AUTH.error}`)
    process.exit(1)
  }

  const healthy = await checkHealth(MIRA_API_URL)
  if (!healthy) {
    console.warn(`[mira-slack] Mira server not reachable at ${MIRA_API_URL}/healthz — bot will start but turns will fail until the server is up`)
  } else {
    console.log(`[mira-slack] Mira server reachable at ${MIRA_API_URL}`)
  }

  const app = new App({
    token: SLACK_BOT_TOKEN,
    appToken: SLACK_APP_TOKEN,
    socketMode: true,
    logLevel: LogLevel.INFO,
  })

  // ── Slash command: /mira <prompt> ────────────────────────────────────
  // In Slack: create a slash command named "mira" pointing at this bot (Socket Mode needs no Request URL).
  app.command("/mira", async ({ command, ack, respond, client }: SlackCommandMiddlewareArgs & AllMiddlewareArgs) => {
    await ack()
    if (!isSlackChannelAllowed(command.channel_id, ALLOWED_CHANNELS)) {
      await respond({ text: ":lock: `/mira` is not enabled in this channel.", response_type: "ephemeral" } as any)
      return
    }
    const prompt = (command.text ?? "").trim()
    if (!prompt) {
      await respond({ text: "Usage: `/mira <prompt>` — e.g. `/mira explain ./src/index.ts`\nOr mention @Mira in a channel.", response_type: "ephemeral" } as any)
      return
    }

    // Post a placeholder so the turn has a thread to stream into
    let threadTs: string | undefined
    try {
      const posted = await client.chat.postMessage({
        channel: command.channel_id,
        text: `⏳ Mira is thinking… _${prompt.slice(0, 120)}_`,
        thread_ts: undefined,
      })
      threadTs = posted.ts as string | undefined
    } catch (e) {
      console.warn("[mira-slack] chat.postMessage failed:", String(e))
    }

    try {
      const text = await runTurn(prompt, prompt, threadTs ? `slash:${command.channel_id}:${threadTs}` : undefined)
      const reply = truncateForSlack(text)
      if (threadTs) {
        await client.chat.update({
          channel: command.channel_id,
          ts: threadTs,
          text: reply,
        })
      } else {
        await respond({ text: reply, response_type: "in_channel" } as any)
      }
    } catch (err) {
      const msg = String(err)
      const isAuth = msg.includes("401") || msg.includes("403")
      const friendly = isAuth
        ? `:lock: Mira rejected the request (401/403). Check \`MIRA_API_KEY\` — it must be a valid issued key for this Mira server (\`POST /admin/api-keys\` with the master \`MIRA_TOKEN\`).\n\`\`\`${msg.slice(0, 400)}\`\`\``
        : `:warning: Mira turn failed:\n\`\`\`${msg.slice(0, 800)}\`\`\``
      try {
        if (threadTs) {
          await client.chat.update({ channel: command.channel_id, ts: threadTs, text: friendly })
        } else {
          await respond({ text: friendly, response_type: "ephemeral" } as any)
        }
      } catch {}
      console.error("[mira-slack] turn failed:", err)
    }
  })

  // ── app_mention fallback ─────────────────────────────────────────────
  app.event("app_mention", async ({ event, say, client }: SlackEventMiddlewareArgs<"app_mention"> & AllMiddlewareArgs) => {
    // Strip the bot mention (<@U...>) to get the prompt
    const raw = (event as { text?: string }).text ?? ""
    const prompt = raw.replace(/<@[A-Z0-9]+>/g, "").trim()
    if (!prompt) {
      await say({ text: `Hi — mention me with a prompt, e.g. \`<@${(event as { user?: string }).user}> explain ./src/index.ts\` or use \`/mira <prompt>\``, thread_ts: (event as { ts?: string }).ts })
      return
    }
    const channel = (event as { channel?: string }).channel ?? ""
    if (!isSlackChannelAllowed(channel, ALLOWED_CHANNELS)) {
      return
    }
    const threadTs = (event as { thread_ts?: string; ts?: string }).thread_ts ?? (event as { ts?: string }).ts

    // Acknowledge in thread
    let placeholderTs: string | undefined
    try {
      const posted = await client.chat.postMessage({
        channel,
        thread_ts: threadTs,
        text: `⏳ Mira is thinking… _${prompt.slice(0, 120)}_`,
      })
      placeholderTs = posted.ts as string | undefined
    } catch {}

    try {
      const text = await runTurn(prompt, prompt, threadTs ? `mention:${channel}:${threadTs}` : undefined)
      const reply = truncateForSlack(text)
      if (placeholderTs) {
        await client.chat.update({ channel, ts: placeholderTs, text: reply })
      } else {
        await say({ text: reply, thread_ts: threadTs })
      }
    } catch (err) {
      const msg = String(err)
      const isAuth = msg.includes("401") || msg.includes("403")
      const friendly = isAuth
        ? `:lock: Mira auth failed (401/403) — check \`MIRA_API_KEY\` on the bot host.`
        : `:warning: Mira turn failed: \`\`\`${msg.slice(0, 600)}\`\`\``
      try {
        if (placeholderTs) await client.chat.update({ channel, ts: placeholderTs, text: friendly })
        else await say({ text: friendly, thread_ts: threadTs })
      } catch {}
      console.error("[mira-slack] app_mention turn failed:", err)
    }
  })

  // ── Global error handler ─────────────────────────────────────────────
  app.error(async (error: Error) => {
    console.error("[mira-slack] bolt error:", error)
  })

  // Retry the socket handshake a few times — transient network blips
  // recover, but a bad/expired SLACK_APP_TOKEN fails fast with guidance.
  const MAX_ATTEMPTS = 5
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await app.start()
      break
    } catch (e) {
      const last = attempt === MAX_ATTEMPTS
      console.error(`[mira-slack] Socket Mode connect attempt ${attempt}/${MAX_ATTEMPTS} failed: ${String((e as Error)?.message ?? e)}`)
      if (last) throw e
      await sleep(5000 * attempt)
    }
  }
  console.log(`[mira-slack] ⚡️ Bolt app started (Socket Mode) — MIRA_API_URL=${MIRA_API_URL} agent=${DEFAULT_AGENT}`)
  console.log(`[mira-slack] Slash command: /mira <prompt>  ·  Mention: @Mira <prompt>  ·  Replies in thread`)
}

start().catch((e) => {
  console.error("[mira-slack] fatal:", e?.stack ?? e)
  process.exit(1)
})
