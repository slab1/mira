/* Mira PWA service worker — precaches the app shell; API calls go to network. */
const CACHE = "mira-shell-v3"
const SHELL = [
  "./",
  "./manifest.json",
  "./icons/icon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
]
const BYPASS_PREFIXES = [
  "/auth/",
  "/__mira/",
  "/api/",
  "/session",
  "/prompt",
  "/health",
  "/metrics",
  "/config",
  "/engines",
  "/dashboard",
  "/evolution",
  "/playbooks",
  "/missions",
  "/workspaces",
  "/workspace",
  "/admin",
  "/gateway",
  "/canary",
  "/learning",
  "/knowledge",
  "/finding",
  "/job",
  "/guardrails",
  "/providers",
  "/agents",
  "/skills",
  "/mcp",
  "/commands",
  "/voice",
  "/sandbox",
  "/events",
  "/ws",
  "/dev/",
  "/src/",
  "/@vite",
  "/@solid-refresh",
  "/@fs/",
  "/node_modules/",
]

function shouldCacheAsset(url, request) {
  if (url.origin !== self.location.origin) return false
  if (request.mode === "navigate") return false
  const p = url.pathname
  if (p === "/" || p.endsWith("/manifest.json")) return true
  return (
    p.includes("/assets/") ||
    p.includes("/icons/") ||
    /\.(?:png|svg|ico|webp|woff2?|ttf)$/i.test(p)
  )
}

// Install: precache the static shell so the app opens offline once visited.
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(() => {})
  )
})

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  )
})

// Network-first for everything: API, auth, token, SSE, and dev module paths always bypass
// the cache; only fall back to the cached shell for navigation requests when offline.
self.addEventListener("fetch", (event) => {
  const { request } = event
  if (request.method !== "GET") return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (BYPASS_PREFIXES.some((prefix) => url.pathname.startsWith(prefix) || url.pathname.includes(prefix))) {
    return
  }

  event.respondWith(
    fetch(request)
      .then((res) => {
        if (res && res.ok && shouldCacheAsset(url, request)) {
          const copy = res.clone()
          caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {})
        }
        return res
      })
      .catch(() =>
        caches
          .match(request)
          .then((hit) => hit || (request.mode === "navigate" ? caches.match("./") : null))
          .then((res) => res || Response.error())
      )
  )
})
