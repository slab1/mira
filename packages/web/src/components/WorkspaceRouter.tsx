// WorkspaceRouter.tsx - Clean workspace routing with lazy-loaded pages
import { Switch, Match, type JSX } from 'solid-js';
import { type WorkspaceId } from './TopNav';
import type { AppStore } from '../stores/app';
import { LazyBoundary, lazyWithRetry } from './LazyBoundary';

const EvolutionPage = lazyWithRetry(() => import('../pages/Evolution'));
const MissionsPage = lazyWithRetry(() => import('../pages/Missions'));
const IntelligencePage = lazyWithRetry(() => import('../pages/Intelligence'));
const ChangesPage = lazyWithRetry(() => import('../pages/Changes'));
const SystemPage = lazyWithRetry(() => import('../pages/System'));
const DashboardPage = lazyWithRetry(() => import('../pages/Dashboard'));
const PlaybooksPage = lazyWithRetry(() => import('../pages/Playbooks'));

function PageLoadingFallback() {
  return (
    <div
      style={{
        flex: '1',
        display: 'grid',
        'place-items': 'center',
        padding: '24px',
        color: 'var(--fg-muted)',
        'font-size': 'var(--fs-sm)',
      }}
    >
      Loading view…
    </div>
  );
}

/**
 * ============================================================================
 * WORKSPACE ROUTER
 * ============================================================================
 * Routes workspaces to lazy-loaded pages with clear separation of concerns.
 */
export function WorkspaceRouter(props: {
  workspace: WorkspaceId;
  workTab?: 'chat' | 'brio';
  store: AppStore;
  viewMode?: string;
  onOpenInChat?: (id: string) => void;
  renderWork?: JSX.Element | (() => JSX.Element);
}) {
  return (
    <LazyBoundary label="workspace view" fallback={<PageLoadingFallback />}>
      <Switch fallback={<UnknownWorkspace />}>
        <Match when={props.workspace === 'evolution'}>
          <EvolutionPage />
        </Match>

        <Match when={props.workspace === 'missions'}>
          <MissionsPage
            store={props.store}
            onOpenInChat={props.onOpenInChat}
          />
        </Match>

        <Match when={props.workspace === 'intelligence'}>
          <IntelligencePage
            store={props.store}
            onOpenInChat={props.onOpenInChat}
          />
        </Match>

        <Match when={props.workspace === 'changes'}>
          <ChangesPage store={props.store} />
        </Match>

        <Match when={props.workspace === 'system'}>
          <SystemPage />
        </Match>

        <Match when={props.workspace === 'dashboard'}>
          <DashboardPage />
        </Match>

        <Match when={props.workspace === 'playbooks'}>
          <PlaybooksPage store={props.store} />
        </Match>

        <Match when={props.workspace === 'work'}>
          {typeof props.renderWork === 'function' ? props.renderWork() : props.renderWork}
        </Match>
      </Switch>
    </LazyBoundary>
  );
}

function UnknownWorkspace() {
  return (
    <div style={{
      'flex': '1',
      'display': 'grid',
      'place-items': 'center',
      'padding': '24px',
      'color': 'var(--fg-muted)',
      'font-size': 'var(--fs-lg)'
    }}>
      Unknown workspace
    </div>
  );
}
