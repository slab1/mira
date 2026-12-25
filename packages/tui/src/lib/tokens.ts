/**
 * Design Tokens — Monospace TUI Standard (2026)
 *
 * Grid: 12-col, 4px base spacing, single/double/rounded borders
 * Color: zinc dark ramp, violet accent, semantic ok/warn/danger, NO_COLOR support
 * Typography: monospace, design tokens, no scattered hex
 */

// ── Spacing (4px base) ──────────────────────────────────────────
export const space = {
  xs: '4px',
  sm: '8px',
  md: '12px',
  lg: '16px',
  xl: '24px',
  '2xl': '32px',
} as const

// ── Borders ─────────────────────────────────────────────────────
export const border = {
  single: '1px solid',
  double: '2px solid',
  rounded: '8px',
  pill: '6px',
  card: '10px',
  modal: '12px',
} as const

// ── Zinc dark ramp ──────────────────────────────────────────────
export const zinc = {
  50: '#fafafa',
  100: '#f4f4f5',
  200: '#e4e4e7',
  300: '#d4d4d8',
  400: '#a1a1aa',
  500: '#71717a',
  600: '#52525b',
  700: '#3f3f46',
  800: '#27272a',
  900: '#18181b',
  950: '#09090b',
} as const

// ── Metallic Gold accent ────────────────────────────────────────
export const gold = {
  200: '#fcebb3',
  300: '#f5d061',
  400: '#e5b842',
  500: '#d4af37',
  600: '#b38f24',
  soft: 'rgba(229,184,66,0.14)',
  border: 'rgba(229,184,66,0.45)',
  onAccent: '#07090e',
} as const

// ── Semantic ────────────────────────────────────────────────────
export const semantic = {
  ok: { bg: 'rgba(52,211,153,0.12)', border: 'rgba(52,211,153,0.38)', fg: '#34d399', solid: '#10b981' },
  warn: { bg: 'rgba(251,191,36,0.12)', border: 'rgba(251,191,36,0.38)', fg: '#fbbf24', solid: '#f59e0b' },
  danger: { bg: 'rgba(248,113,113,0.12)', border: 'rgba(248,113,113,0.42)', fg: '#f87171', solid: '#ef4444' },
  info: { bg: 'rgba(229,184,66,0.14)', border: 'rgba(229,184,66,0.45)', fg: '#e5b842', solid: '#d4af37' },
} as const

// ── Surface (Obsidian ramp) ─────────────────────────────────────
export const surface = {
  bg: '#07090e',
  canvas: '#0b0e17',
  card: '#101522',
  cardHover: '#161d2f',
  cardActive: 'rgba(229,184,66,0.14)',
  border: '#1e253a',
  borderStrong: '#2b3552',
  overlay: 'rgba(0,0,0,0.72)',
  input: '#07090e',
} as const

// ── Typography ──────────────────────────────────────────────────
export const font = {
  mono: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
  sans: "'Plus Jakarta Sans', ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial",
  display: "'Plus Jakarta Sans', ui-sans-serif, system-ui, sans-serif",
} as const

export const text = {
  xs: '10.5px',
  sm: '11.5px',
  base: '12.5px',
  md: '13.5px',
  lg: '14px',
  xl: '16px',
} as const

// ── Focus ───────────────────────────────────────────────────────
export const focus = {
  ring: '0 0 0 3px rgba(229,184,66,0.35)',
  border: '1px solid rgba(229,184,66,0.45)',
  bg: 'rgba(229,184,66,0.08)',
} as const

// ── NO_COLOR / TERM=dumb detection ──────────────────────────────
export function isNoColor(): boolean {
  try {
    if (typeof process !== 'undefined' && process.env?.NO_COLOR !== undefined) return true
    if (typeof process !== 'undefined' && process.env?.TERM === 'dumb') return true
    // Browser: check localStorage override or prefers-contrast
    if (typeof window !== 'undefined') {
      if (window.localStorage.getItem('mira.noColor') === '1') return true
      if (window.matchMedia('(prefers-contrast: more)').matches) return false
    }
  } catch {}
  return false
}

export function isDumbTerm(): boolean {
  try {
    if (typeof process !== 'undefined' && process.env?.TERM === 'dumb') return true
    if (typeof window !== 'undefined' && window.localStorage.getItem('mira.termDumb') === '1') return true
  } catch {}
  return false
}

// ── Helpers ─────────────────────────────────────────────────────
export function withNoColor<T extends Record<string, string>>(style: T): T {
  if (!isNoColor()) return style
  const out = { ...style } as Record<string, string>
  // Strip color/background that relies on color
  for (const k of Object.keys(out)) {
    if (k === 'color' || k === 'background' || k === 'backgroundColor' || k === 'borderColor') {
      // Keep but desaturate — use zinc
      if (k === 'color') out[k] = zinc[200]
      if (k.includes('background')) out[k] = 'transparent'
    }
  }
  return out as T
}

// ── Grid ────────────────────────────────────────────────────────
export const grid = {
  cols: 12,
  gap: space.md,
  sidebar: '30%',
  main: '70%',
  narrowBreakpoint: 80, // cols
} as const
