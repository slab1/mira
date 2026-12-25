/**
 * Minimal shim for @opentui/solid when the package is not installed or disk is full.
 * Provides Box/Text as div/span proxies so Vite preview works.
 * Real terminal TUI will use the actual @opentui/solid (Box with Yoga layout, Text with SGR).
 */
import { splitProps, type JSX } from "solid-js"

// Use `any` for props to allow arbitrary HTML attributes (role, aria-*, data-*)
// without fighting Solid's strict JSX typing. The real @opentui/solid Box
// accepts these via its Yoga layout props; the shim just needs to not error.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function Box(props: any): JSX.Element {
  const [local, rest] = splitProps(props as Record<string, unknown>, ["children"])
  return <div {...(rest as JSX.HTMLAttributes<HTMLDivElement>)}>{local.children as JSX.Element}</div>
}

export function Text(props: { children?: JSX.Element } & Record<string, unknown>): JSX.Element {
  return <>{props.children}</>
}

export function render(_fn: () => JSX.Element, _opts?: unknown): void {
  // native TUI render is handled by @opentui/core; no-op in shim
}

export default { Box, Text, render }
