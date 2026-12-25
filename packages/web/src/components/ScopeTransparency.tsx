/**
 * ScopeTransparency — shows what Mira can/cannot do in each workspace.
 *
 * When `liveScope` is supplied (from GET /session/:id/governance), it renders
 * live server-enforced role, autonomy mode, guardrail status, and dynamic
 * capability/limitation lists instead of static copy.
 */

import { createSignal, For, Show } from 'solid-js'
import type { WorkspaceId } from './TopNav'

interface ScopeDef {
  can: string[]
  cannot: string[]
}

export interface LiveGovernanceScope {
  autonomyMode: 'watch' | 'assist' | 'autonomous'
  role: 'viewer' | 'operator' | 'admin'
  guardrailsEnforced: boolean
  canMutate: boolean
  askBeforeMutate: boolean
  source: 'server'
  can: string[]
  cannot: string[]
}

const SCOPE_MAP: Record<WorkspaceId, ScopeDef> = {
  work: {
    can: [
      'Chat with agents',
      'Edit files via coder lane',
      'Run bash commands',
      'Search codebase',
      'Export conversations',
    ],
    cannot: [
      'Direct database access',
      'Modify server config',
      'Access other sessions',
      'Run arbitrary scripts without approval',
    ],
  },
  missions: {
    can: [
      'Autonomous task execution',
      'Multi-step planning',
      'Tool orchestration',
      'Progress tracking',
    ],
    cannot: [
      'Skip approval gates',
      'Modify safety constraints',
      'Access credentials',
      'Bypass budget caps',
    ],
  },
  intelligence: {
    can: [
      'Search memory',
      'Query knowledge graph',
      'Research web',
      'Explain reasoning',
      'Show provenance',
    ],
    cannot: [
      'Modify memory directly',
      'Delete history',
      'Access raw embeddings',
      'Change confidence scores',
    ],
  },
  changes: {
    can: ['View diffs', 'Compare versions', 'View snapshots', 'Rollback changes', 'Export history'],
    cannot: ['Modify history', 'Skip verification', 'Auto-approve', 'Bypass tests'],
  },
  system: {
    can: [
      'View health status',
      'Check engine status',
      'View config',
      'Monitor costs',
      'View traces',
    ],
    cannot: [
      'Modify server config',
      'Restart services',
      'Change model routing',
      'Modify guardrails',
    ],
  },
  evolution: {
    can: [
      'Run evaluations',
      'Compare candidates',
      'Promote to canary',
      'View metrics',
      'Shadow test',
    ],
    cannot: ['Skip canary phase', 'Auto-promote', 'Modify test suite', 'Bypass quality gates'],
  },
  dashboard: {
    can: [
      'View metrics',
      'See agent stats',
      'Monitor governance',
      'Track costs',
      'View repo stats',
    ],
    cannot: ['Modify data', 'Change thresholds', 'Access raw logs', 'Modify proposals'],
  },
  playbooks: {
    can: [
      'Browse playbooks',
      'Inspect preflight & proof',
      'Propose revisions',
      'Review execution history',
    ],
    cannot: [
      'Bypass approval gates',
      'Edit playbooks directly',
      'Access credentials',
      'Skip preflight checks',
    ],
  },
}

export function ScopeTransparency(props: {
  workspace: WorkspaceId
  liveScope?: LiveGovernanceScope | null
  explicitPolicy?: boolean
}) {
  const [expanded, setExpanded] = createSignal(false)
  const scope = (): ScopeDef =>
    props.liveScope
      ? { can: props.liveScope.can, cannot: props.liveScope.cannot }
      : SCOPE_MAP[props.workspace]

  return (
    <div class="card" style={{ padding: '10px 12px' }}>
      <div
        onClick={() => setExpanded(!expanded())}
        role="button"
        tabindex="0"
        aria-expanded={expanded()}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            setExpanded(!expanded())
          }
        }}
        style={{
          display: 'flex',
          'align-items': 'center',
          'justify-content': 'space-between',
          cursor: 'pointer',
          gap: '8px',
        }}
      >
        <div style={{ display: 'flex', 'align-items': 'center', gap: '6px', 'min-width': '0' }}>
          <span
            style={{
              'font-size': 'var(--fs-xs)',
              'font-weight': '700',
              'text-transform': 'uppercase',
              'letter-spacing': '0.04em',
              color: 'var(--fg-muted)',
            }}
          >
            Scope
          </span>
          <Show when={props.liveScope}>
            {(ls) => (
              <span
                style={{
                  'font-size': '10px',
                  'font-weight': '600',
                  padding: '1px 5px',
                  'border-radius': '4px',
                  background: ls().guardrailsEnforced
                    ? 'var(--ok-soft, var(--accent-soft))'
                    : 'var(--warn-soft, var(--bg-active))',
                  color: ls().guardrailsEnforced ? 'var(--ok)' : 'var(--warn)',
                }}
              >
                {ls().role} · {ls().guardrailsEnforced ? 'guardrails on' : 'guardrails off'}
              </span>
            )}
          </Show>
          <span style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-faint)' }}>
            {expanded() ? '▲' : '▼'}
          </span>
        </div>
        <span style={{ 'font-size': 'var(--fs-xs)', color: 'var(--fg-faint)', 'flex-shrink': '0' }}>
          {scope().can.length} can · {scope().cannot.length} limits
        </span>
      </div>

      <Show when={expanded()}>
        <div
          style={{ 'margin-top': '10px', display: 'flex', 'flex-direction': 'column', gap: '10px' }}
        >
          <Show when={props.liveScope}>
            {(ls) => (
              <div style={{ 'font-size': 'var(--fs-2xs)', color: 'var(--fg-faint)' }}>
                Mode: <strong style={{ color: 'var(--fg)' }}>{ls().autonomyMode}</strong>
                {props.explicitPolicy === false
                  ? ' (default — select a mode to persist)'
                  : ' (enforced by server)'}
              </div>
            )}
          </Show>
          <div>
            <div
              style={{
                'font-size': 'var(--fs-xs)',
                'font-weight': '600',
                color: 'var(--ok)',
                'margin-bottom': '6px',
                'text-transform': 'uppercase',
                'letter-spacing': '0.04em',
              }}
            >
              Can Do
            </div>
            <ul
              style={{
                margin: 0,
                padding: 0,
                'list-style': 'none',
                display: 'flex',
                'flex-direction': 'column',
                gap: '4px',
              }}
            >
              <For each={scope().can}>
                {(item) => (
                  <li
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      gap: '8px',
                      'font-size': 'var(--fs-xs)',
                      color: 'var(--fg-muted)',
                    }}
                  >
                    <span style={{ color: 'var(--ok)', 'font-weight': '700' }}>✓</span>
                    {item}
                  </li>
                )}
              </For>
            </ul>
          </div>

          <div>
            <div
              style={{
                'font-size': 'var(--fs-xs)',
                'font-weight': '600',
                color: 'var(--danger)',
                'margin-bottom': '6px',
                'text-transform': 'uppercase',
                'letter-spacing': '0.04em',
              }}
            >
              Cannot Do
            </div>
            <ul
              style={{
                margin: 0,
                padding: 0,
                'list-style': 'none',
                display: 'flex',
                'flex-direction': 'column',
                gap: '4px',
              }}
            >
              <For each={scope().cannot}>
                {(item) => (
                  <li
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      gap: '8px',
                      'font-size': 'var(--fs-xs)',
                      color: 'var(--fg-faint)',
                    }}
                  >
                    <span style={{ color: 'var(--danger)', 'font-weight': '700' }}>✕</span>
                    {item}
                  </li>
                )}
              </For>
            </ul>
          </div>
        </div>
      </Show>
    </div>
  )
}
