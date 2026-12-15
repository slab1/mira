/**
 * Sandbox Toolchain Presets & Digest Policy
 *
 * Defines built-in container/rootfs presets so workspaces do not rely on a
 * single hardcoded `node:22-alpine` image.
 */

import { validateContainerImage, type ExecutionProfile } from './isolation.js'

export type SandboxPresetId = 'base-js' | 'polyglot' | 'minimal'

export interface SandboxPresetSpec {
  id: SandboxPresetId
  label: string
  description: string
  image: string
  /** Immutable reference when digest pinning is enforced in production. */
  pinnedDigest?: string
  tools: readonly string[]
  defaultMemory: string
  defaultCpus: string
  defaultPids: number
}

export const SANDBOX_PRESETS: Record<SandboxPresetId, SandboxPresetSpec> = {
  minimal: {
    id: 'minimal',
    label: 'Minimal POSIX',
    description: 'Lightweight Alpine shell environment for read-only inspection and scripts',
    image: 'node:22-alpine',
    tools: ['sh', 'node'],
    defaultMemory: '1g',
    defaultCpus: '1',
    defaultPids: 128,
  },
  'base-js': {
    id: 'base-js',
    label: 'Mira Base JS/TS',
    description: 'Bun, Node 22, Git, ripgrep, and POSIX utilities for TypeScript/JavaScript projects',
    image: 'oven/bun:1.4.0-alpine',
    tools: ['bun', 'node', 'git', 'rg', 'bash'],
    defaultMemory: '2g',
    defaultCpus: '2',
    defaultPids: 256,
  },
  polyglot: {
    id: 'polyglot',
    label: 'Mira Polyglot Devbox',
    description: 'Bun, Node, Python 3, Go, Git, and build tooling for multi-language repositories',
    image: 'oven/bun:1.4.0',
    tools: ['bun', 'node', 'python3', 'go', 'git', 'rg', 'bash'],
    defaultMemory: '4g',
    defaultCpus: '2',
    defaultPids: 512,
  },
}

export interface ResolvedSandboxImage {
  presetId: SandboxPresetId | 'custom'
  image: string
  tools: readonly string[]
}

export function resolveSandboxPreset(opts?: {
  preset?: string | null
  customImage?: string | null
  profile?: ExecutionProfile
  requireDigestPin?: boolean
}): ResolvedSandboxImage {
  const profile = opts?.profile ?? 'isolated-experiment'
  const requireDigestPin =
    opts?.requireDigestPin ?? process.env.MIRA_SANDBOX_REQUIRE_DIGEST === '1'

  const envImage = process.env.MIRA_SANDBOX_IMAGE?.trim()
  const rawCustom = opts?.customImage?.trim() || envImage
  if (rawCustom) {
    validateContainerImage(rawCustom, requireDigestPin, profile)
    return {
      presetId: 'custom',
      image: rawCustom,
      tools: [],
    }
  }

  const envPreset = process.env.MIRA_SANDBOX_PRESET?.trim()
  const requested = (opts?.preset?.trim() || envPreset || 'minimal') as SandboxPresetId
  const spec = SANDBOX_PRESETS[requested] ?? SANDBOX_PRESETS.minimal
  const effectiveImage =
    requireDigestPin && spec.pinnedDigest ? spec.pinnedDigest : spec.image
  validateContainerImage(effectiveImage, requireDigestPin, profile)

  return {
    presetId: spec.id,
    image: effectiveImage,
    tools: spec.tools,
  }
}

export function listSandboxPresets(): SandboxPresetSpec[] {
  return Object.values(SANDBOX_PRESETS)
}
