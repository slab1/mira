import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

const { rpc, setApiUrl, setToken } = (await import(
  '../src/rpc/client.ts?real'
)) as typeof import('../src/rpc/client')

const originalFetch = globalThis.fetch
const originalLocalStorage = globalThis.localStorage

beforeEach(() => {
  const store = new Map<string, string>()
  globalThis.localStorage = {
    get length() {
      return store.size
    },
    clear: () => store.clear(),
    getItem: (k: string) => store.get(k) ?? null,
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    removeItem: (k: string) => {
      store.delete(k)
    },
    setItem: (k: string, v: string) => {
      store.set(k, String(v))
    },
  } as Storage
  setApiUrl('http://127.0.0.1:4096')
  setToken('mission-token')
})

afterEach(() => {
  globalThis.fetch = originalFetch
  globalThis.localStorage = originalLocalStorage
})

describe('TUI Playbooks and Missions RPC Client', () => {
  test('listPlaybooks queries GET /playbooks and formats response', async () => {
    let capturedUrl = ''
    let capturedAuth: string | null = null
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input)
      capturedAuth = new Headers(init?.headers).get('Authorization')
      return Response.json({
        playbooks: [
          {
            id: 'deploy-k8s',
            name: 'Deploy to Kubernetes',
            description: 'Canary rollout playbook',
            activeVersion: 2,
            revisionCount: 3,
            updatedAt: '2026-12-21T09:00:00Z',
          },
        ],
      })
    }) as unknown as typeof fetch

    const playbooks = await rpc.listPlaybooks()
    expect(capturedUrl).toBe('http://127.0.0.1:4096/playbooks')
    expect(capturedAuth).toBe('Bearer mission-token')
    expect(playbooks).toHaveLength(1)
    expect(playbooks[0]!.id).toBe('deploy-k8s')
    expect(playbooks[0]!.activeVersion).toBe(2)
  })

  test('listPendingPlaybookApprovals queries GET /playbooks/approvals/pending', async () => {
    let capturedUrl = ''
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      capturedUrl = String(input)
      return Response.json({
        pending: [
          {
            id: 'deploy-k8s',
            version: 3,
            proposedBy: 'agent-dev',
            diffSummary: '+ 2 replicas',
            status: 'pending',
            createdAt: '2026-12-21T09:05:00Z',
          },
        ],
      })
    }) as unknown as typeof fetch

    const pending = await rpc.listPendingPlaybookApprovals()
    expect(capturedUrl).toBe('http://127.0.0.1:4096/playbooks/approvals/pending')
    expect(pending).toHaveLength(1)
    expect(pending[0]!.version).toBe(3)
  })

  test('decidePlaybookRevision sends POST /playbooks/:id/revisions/:version/decision', async () => {
    let capturedUrl = ''
    let capturedMethod = ''
    let capturedBody = ''
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input)
      capturedMethod = init?.method ?? 'GET'
      capturedBody = String(init?.body ?? '')
      return Response.json({ ok: true, version: 3, status: 'approved' })
    }) as unknown as typeof fetch

    const res = await rpc.decidePlaybookRevision('deploy-k8s', '3', 'approve', 'Production ready')
    expect(capturedUrl).toBe('http://127.0.0.1:4096/playbooks/deploy-k8s/revisions/3/decision')
    expect(capturedMethod).toBe('POST')
    expect(JSON.parse(capturedBody)).toEqual({
      action: 'approve',
      rationale: 'Production ready',
    })
    expect(res).toEqual({ ok: true, version: 3, status: 'approved' })
  })

  test('listMissions queries GET /missions', async () => {
    let capturedUrl = ''
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      capturedUrl = String(input)
      return Response.json({
        missions: [
          {
            id: 'm-101',
            title: 'Verify zero trust egress',
            subagents: ['net-sec', 'dns-guard'],
            proofStatus: 'passed',
            startedAt: '2026-12-21T08:00:00Z',
            completedAt: '2026-12-21T08:02:00Z',
          },
        ],
      })
    }) as unknown as typeof fetch

    const missions = await rpc.listMissions()
    expect(capturedUrl).toBe('http://127.0.0.1:4096/missions')
    expect(missions).toHaveLength(1)
    expect(missions[0]!.subagents).toEqual(['net-sec', 'dns-guard'])
  })

  test('getMissionProof queries GET /missions/:sessionId/proof', async () => {
    let capturedUrl = ''
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      capturedUrl = String(input)
      return Response.json({
        sessionId: 'sess-abc',
        preflight: { status: 'passed' },
        proofBundle: { checks: [{ name: 'shadow-tests', status: 'pass' }] },
      })
    }) as unknown as typeof fetch

    const proof = await rpc.getMissionProof('sess-abc')
    expect(capturedUrl).toBe('http://127.0.0.1:4096/missions/sess-abc/proof')
    expect(proof).toBeDefined()
    expect(proof?.sessionId).toBe('sess-abc')
    expect(proof?.preflight).toEqual({ status: 'passed' })
  })
})
