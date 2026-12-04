/**
 * PITBE — Mount Manager
 *
 * Constructs minimal filesystem mount specifications for isolated execution
 * providers (Docker/Podman & Bubblewrap), verifying that Mira's core source,
 * DB, and host credentials are never mounted into user-project workspaces.
 */

import { existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { resolveMiraRepoRoot } from '../util/repo-root.js'
import { isWithinRoot } from './integrity-monitor.js'
import { isBlockedWorkspaceRoot, WorkspaceConfinementError } from './errors.js'

export interface MountSpec {
  hostPath: string
  containerPath: string
  readOnly: boolean
}

export interface BuildMountsResult {
  workspaceMount: MountSpec
  scratchHomeHostDir: string
  dockerMountFlags: string[]
  bwrapMountFlags: string[]
}

function validateSafeMountHostPath(hostPath: string, label: string, allowMiraCore: boolean): string {
  if (!hostPath || hostPath.includes(':') || /[\0\n\r]/.test(hostPath)) {
    throw new WorkspaceConfinementError(`${label} contains unsafe characters for mount specification`)
  }
  const abs = resolve(hostPath)
  const real = existsSync(abs) ? realpathSync(abs) : abs
  if (isBlockedWorkspaceRoot(real)) {
    throw new WorkspaceConfinementError(`Refusing to mount protected host directory "${real}"`)
  }
  if (!allowMiraCore) {
    const coreRoot = resolveMiraRepoRoot()
    if (isWithinRoot(real, coreRoot) || isWithinRoot(coreRoot, real)) {
      throw new WorkspaceConfinementError(
        `Refusing to mount Mira core repository "${coreRoot}" into user-project execution boundary`,
      )
    }
  }
  return real
}

export function buildIsolatedMounts(opts: {
  workspaceId: string
  workingDirectory: string
  writable: boolean
  isMiraCoreDev?: boolean
}): BuildMountsResult {
  const safeWsDir = validateSafeMountHostPath(
    opts.workingDirectory,
    'workingDirectory',
    Boolean(opts.isMiraCoreDev),
  )

  const scratchHomeHostDir = join(tmpdir(), 'mira-agent-homes', opts.workspaceId.replace(/[^a-zA-Z0-9_-]/g, '_'))
  const workspaceMount: MountSpec = {
    hostPath: safeWsDir,
    containerPath: '/workspace',
    readOnly: !opts.writable,
  }

  const dockerMountFlags: string[] = [
    '-v',
    `${workspaceMount.hostPath}:${workspaceMount.containerPath}:${workspaceMount.readOnly ? 'ro' : 'rw'}`,
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=256m',
    '--tmpfs',
    '/home/mira-agent:rw,nosuid,size=64m',
  ]

  const bwrapMountFlags: string[] = [
    '--unshare-all',
    '--die-with-parent',
    '--ro-bind',
    '/usr',
    '/usr',
    ...(existsSync('/bin') ? ['--ro-bind', '/bin', '/bin'] : []),
    ...(existsSync('/lib') ? ['--ro-bind', '/lib', '/lib'] : []),
    ...(existsSync('/lib64') ? ['--ro-bind', '/lib64', '/lib64'] : []),
    '--ro-bind',
    '/etc/resolv.conf',
    '/etc/resolv.conf',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/home/mira-agent',
    workspaceMount.readOnly ? '--ro-bind' : '--bind',
    workspaceMount.hostPath,
    workspaceMount.containerPath,
    '--chdir',
    workspaceMount.containerPath,
  ]

  return {
    workspaceMount,
    scratchHomeHostDir,
    dockerMountFlags,
    bwrapMountFlags,
  }
}
