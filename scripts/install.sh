#!/usr/bin/env bash
# Guarded dependency installer — the ONLY supported way to run `bun install`
# on dev machines (Windows laptop, Android proot, CI uses plain `bun install`).
#
# Why this exists (2026-09-20): three install failure modes bit us hard —
#   1. Disk 100% full mid-install → half-extracted packages, cryptic
#      "Cannot find package X" errors minutes later in build/test.
#   2. Concurrent `bun install` processes (two terminals/agents) racing on
#      the same store → corrupt entries bun then skips as "already installed".
#   3. Killed installs (timeouts) → partial cache entries never retried.
#
# This wrapper: refuses when disk is low, serializes via flock, installs,
# then verifies integrity with scripts/verify-install.js.
#
# Usage: scripts/install.sh [--skip-browsers] [--with-system] [-- <extra bun install args>]
# Env:   MIRA_BUN_BACKEND (default: symlink — required on Android proot where
#          copy/hardlink hit EPERM; unset/empty = bun default from bunfig.toml)
#        MIRA_SKIP_DISK_CHECK=1      (bypass the free-space guard)
#        MIRA_MIN_FREE_GB (default: 2)
#        MIRA_SKIP_PLAYWRIGHT=1      (skip Playwright Chromium browser install)
#        MIRA_INSTALL_SYSTEM_TOOLS=1 (auto-install missing OS binaries via apt/brew)
#        MIRA_NO_AUTOPROVISION=1     (skip browser/system provisioning)
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
LOCK_FILE="${TMPDIR:-/tmp}/mira-bun-install.lock"
MIN_FREE_GB="${MIRA_MIN_FREE_GB:-2}"
BACKEND="${MIRA_BUN_BACKEND:-symlink}"
SKIP_BROWSERS="${MIRA_SKIP_PLAYWRIGHT:-0}"
INSTALL_SYSTEM_TOOLS="${MIRA_INSTALL_SYSTEM_TOOLS:-0}"

# --- single-install guard (flock auto-releases if the holder dies) ---
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "install.sh: another 'bun install' is already running (lock: $LOCK_FILE)." >&2
  echo "Wait for it to finish — concurrent installs corrupt the package store." >&2
  exit 1
fi

# --- disk-space guard ---
if [ "${MIRA_SKIP_DISK_CHECK:-0}" != "1" ]; then
  FREE_KB="$(df -k "$REPO_DIR" | tail -1 | awk '{print $4}')"
  FREE_GB=$((FREE_KB / 1024 / 1024))
  if [ "$FREE_GB" -lt "$MIN_FREE_GB" ]; then
    echo "install.sh: REFUSING — only ${FREE_GB}G free on $(df "$REPO_DIR" | tail -1 | awk '{print $1}'), need >= ${MIN_FREE_GB}G." >&2
    echo "Free space first (safe targets):" >&2
    echo "  npm cache clean --force; rm -rf ~/.cache/pip /tmp/aether/.turbo" >&2
    echo "  rm -rf /tmp/*.tgz /tmp/bun.zip <stale test DBs/logs in /tmp>" >&2
    echo "  rm -rf <inactive-project>/node_modules   (regenerable via reinstall)" >&2
    echo "Keep: bun install cache (~/.bun/install/cache, needed offline), active node_modules, LLVM." >&2
    exit 1
  fi
  echo "install.sh: disk ok (${FREE_GB}G free)."
fi

# --- sanitize script & npm-style args for Bun ---
FORCE_INSTALL=0
SANITIZED_ARGS=()
for arg in "$@"; do
  if [[ "$arg" == "--skip-browsers" ]]; then
    SKIP_BROWSERS=1
  elif [[ "$arg" == "--with-system" ]]; then
    INSTALL_SYSTEM_TOOLS=1
  elif [[ "$arg" == "--force" ]]; then
    FORCE_INSTALL=1
  elif [[ "$arg" == --production=false* ]] || [[ "$arg" == --production=no* ]]; then
    continue
  elif [[ "$arg" == --production=true* ]] || [[ "$arg" == --production=yes* ]]; then
    SANITIZED_ARGS+=("--production")
  elif [[ "$arg" == --production=* ]]; then
    continue
  else
    SANITIZED_ARGS+=("$arg")
  fi
done

# --- optional system binary bootstrap (ripgrep, git, python3, gh) ---
if [ "${MIRA_NO_AUTOPROVISION:-0}" != "1" ] && [ "$INSTALL_SYSTEM_TOOLS" = "1" ]; then
  MISSING_SYS=()
  command -v git >/dev/null 2>&1 || MISSING_SYS+=("git")
  command -v rg >/dev/null 2>&1 || MISSING_SYS+=("ripgrep")
  command -v python3 >/dev/null 2>&1 || MISSING_SYS+=("python3")
  command -v gh >/dev/null 2>&1 || MISSING_SYS+=("gh")
  if [ "${#MISSING_SYS[@]}" -gt 0 ]; then
    echo "install.sh: installing system tools: ${MISSING_SYS[*]}"
    if command -v apt-get >/dev/null 2>&1; then
      SUDO=""
      [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1 && SUDO="sudo"
      $SUDO apt-get update && $SUDO apt-get install -y --no-install-recommends "${MISSING_SYS[@]}" || \
        echo "install.sh: warning — apt-get install failed for some tools (${MISSING_SYS[*]})." >&2
    elif command -v brew >/dev/null 2>&1; then
      brew install "${MISSING_SYS[@]}" || \
        echo "install.sh: warning — brew install failed for some tools (${MISSING_SYS[*]})." >&2
    elif command -v pkg >/dev/null 2>&1; then
      pkg install -y "${MISSING_SYS[@]}" || true
    else
      echo "install.sh: no supported package manager (apt-get/brew/pkg) found for: ${MISSING_SYS[*]}" >&2
    fi
  fi
fi

# --- short-circuit if node_modules already matches lockfile + manifests and passes integrity check ---
cd "$REPO_DIR"
STAMP_FILE="$REPO_DIR/node_modules/.mira-install.stamp"
LOCK_HASH="$(
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const crypto = require("node:crypto");
    const h = crypto.createHash("sha256");
    const files = ["bun.lock", "package.json", "bunfig.toml"];
    const pkgsDir = "packages";
    if (fs.existsSync(pkgsDir)) {
      for (const entry of fs.readdirSync(pkgsDir).sort()) {
        const p = path.join(pkgsDir, entry, "package.json");
        if (fs.existsSync(p)) files.push(p);
      }
    }
    for (const f of files) {
      h.update(f + "\0");
      if (fs.existsSync(f)) h.update(fs.readFileSync(f));
    }
    process.stdout.write(h.digest("hex"));
  ' 2>/dev/null || true
)"

SKIP_BUN_INSTALL=0
if [ "$FORCE_INSTALL" != "1" ] && [ "${#SANITIZED_ARGS[@]}" -eq 0 ] && [ -n "$LOCK_HASH" ] && [ -f "$STAMP_FILE" ]; then
  CURRENT_STAMP="$(cat "$STAMP_FILE" 2>/dev/null || true)"
  if [ "$CURRENT_STAMP" = "$LOCK_HASH" ] && node scripts/verify-install.js >/dev/null 2>&1; then
    SKIP_BUN_INSTALL=1
    echo "install.sh: dependencies up to date and verified (pass --force to reinstall)."
  fi
fi

# --- install (exactly one backend flag; sanitized extra args appended) ---
if [ "$SKIP_BUN_INSTALL" != "1" ]; then
  if [ -n "$BACKEND" ]; then
    bun install --backend="$BACKEND" "${SANITIZED_ARGS[@]}"
  else
    bun install "${SANITIZED_ARGS[@]}"
  fi
fi

# --- ensure Playwright Chromium is provisioned for browser tool capacity ---
if [ "${MIRA_NO_AUTOPROVISION:-0}" != "1" ] && [ "${CI:-}" = "" ] && [ "$SKIP_BROWSERS" != "1" ]; then
  PW_BIN="$REPO_DIR/node_modules/.bin/playwright"
  if [ -x "$PW_BIN" ]; then
    PW_CACHE="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"
    if ! ls -d "$PW_CACHE"/chromium* >/dev/null 2>&1; then
      echo "install.sh: installing Playwright Chromium browser binary..."
      if [ "$(id -u)" -eq 0 ] && command -v apt-get >/dev/null 2>&1; then
        "$PW_BIN" install --with-deps chromium || echo "install.sh: warning — Playwright Chromium install failed (browser tool will use fetch fallback)." >&2
      else
        "$PW_BIN" install chromium || echo "install.sh: warning — Playwright Chromium install failed (browser tool will use fetch fallback)." >&2
      fi
    fi
  fi
fi

# --- verify integrity + runtime readiness matrix ---
node scripts/verify-install.js
if [ -n "$LOCK_HASH" ] && [ -d "$REPO_DIR/node_modules" ]; then
  printf '%s' "$LOCK_HASH" > "$STAMP_FILE" 2>/dev/null || true
fi
