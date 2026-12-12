import { describe, expect, test } from 'bun:test'
import { isBlockedWorkspaceRoot } from './errors.js'

describe('isBlockedWorkspaceRoot', () => {
  test.each([
    '/',
    '/etc/ssh',
    '/var/lib/docker',
    '/var/log',
    '/home/u/.gnupg',
    '/home/u/.kube/config.d',
    '/home/u/.docker',
    '/home/u/.config/gcloud/legacy',
  ])('blocks %s', (p) => expect(isBlockedWorkspaceRoot(p)).toBe(true))

  test.each([
    '/home/u/projects/app',
    '/var/www/site',
    '/srv/app',
    '/tmp/work',
    '/home/u/docker-notes',
  ])('allows %s', (p) => expect(isBlockedWorkspaceRoot(p)).toBe(false))
})
