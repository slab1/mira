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

import { CONTAINER_EGRESS_SOCKET_PATH } from './network-policy.js'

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

function validateSafeMountHostPath(
  hostPath: string,
  label: string,
  allowMiraCore: boolean,
): string {
  // A colon can inject extra fields into Docker's `-v host:container:mode`
  // mount spec, so colons are rejected — EXCEPT a single leading Windows drive
  // letter (`C:\` or `C:/`), which is a legitimate part of a Windows host path.
  // Without this exception every Windows workingDirectory (which always carries
  // the `C:` drive) was refused, breaking isolated container/bwrap mounts on
  // Windows. Any colon after the drive letter is still rejected.
  const withoutDriveLetter = hostPath.replace(/^[A-Za-z]:[\\/]/, '')
  if (!hostPath || withoutDriveLetter.includes(':') || /[\0\n\r]/.test(hostPath)) {
    throw new WorkspaceConfinementError(
      `${label} contains unsafe characters for mount specification`,
    )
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
  embeddedRootfsDir?: string
  egressProxySocketPath?: string
}): BuildMountsResult {
  const safeWsDir = validateSafeMountHostPath(
    opts.workingDirectory,
    'workingDirectory',
    Boolean(opts.isMiraCoreDev),
  )

  const scratchHomeHostDir = join(
    tmpdir(),
    'mira-agent-homes',
    opts.workspaceId.replace(/[^a-zA-Z0-9_-]/g, '_'),
  )
  const workspaceMount: MountSpec = {
    hostPath: safeWsDir,
    containerPath: '/workspace',
    readOnly: !opts.writable,
  }

  const safeProxySock = opts.egressProxySocketPath
    ? validateSafeMountHostPath(opts.egressProxySocketPath, 'egressProxySocketPath', false)
    : undefined

  const dockerMountFlags: string[] = [
    '-v',
    `${workspaceMount.hostPath}:${workspaceMount.containerPath}:${workspaceMount.readOnly ? 'ro' : 'rw'}`,
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=256m',
    '--tmpfs',
    '/home/mira-agent:rw,nosuid,size=64m',
    ...(safeProxySock ? ['-v', `${safeProxySock}:${CONTAINER_EGRESS_SOCKET_PATH}:rw`] : []),
  ]

  const safeRootfs = opts.embeddedRootfsDir
    ? validateSafeMountHostPath(opts.embeddedRootfsDir, 'embeddedRootfsDir', false)
    : undefined

  const bwrapRootBinds: string[] = safeRootfs
    ? ['--ro-bind', safeRootfs, '/']
    : [
        '--ro-bind',
        '/usr',
        '/usr',
        ...(existsSync('/bin') ? ['--ro-bind', '/bin', '/bin'] : []),
        ...(existsSync('/lib') ? ['--ro-bind', '/lib', '/lib'] : []),
        ...(existsSync('/lib64') ? ['--ro-bind', '/lib64', '/lib64'] : []),
        '--ro-bind',
        '/etc/resolv.conf',
        '/etc/resolv.conf',
      ]

  const bwrapMountFlags: string[] = [
    '--unshare-all',
    '--die-with-parent',
    ...bwrapRootBinds,
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/home/mira-agent',
    ...(safeProxySock ? ['--bind', safeProxySock, CONTAINER_EGRESS_SOCKET_PATH] : []),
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
