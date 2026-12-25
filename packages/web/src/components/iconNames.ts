/**
 * Canonical icon names shared by navigation, modes, settings, and the Icon
 * component. Kept in a pure TS module so stores and tests can validate icon
 * references without pulling in Solid JSX.
 */
export const ICON_NAMES = [
  'work',
  'missions',
  'playbooks',
  'intelligence',
  'changes',
  'evolution',
  'system',
  'dashboard',
  'brio',
  'terminal',
  'agents',
  'tools',
  'files',
  'menu',
  'settings',
  'key',
  'benchmark',
  'autopilot',
  'permissions',
  'connectors',
  'commands',
  'community',
  'inbox',
  'trace',
] as const

export type IconName = (typeof ICON_NAMES)[number]
