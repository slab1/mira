// WorkspaceRouter.tsx - Clean workspace routing with lazy-loaded pages
import { Switch, Match, Show, Suspense, lazy, type JSX } from 'solid-js';
import { type WorkspaceId } from './TopNav';
import type { AppStore } from '../stores/app';

const EvolutionPage = lazy(() => import('../pages/Evolution'));
const MissionsPage = lazy(() => import('../pages/Missions'));
const IntelligencePage = lazy(() => import('../pages/Intelligence'));
const ChangesPage = lazy(() => import('../pages/Changes'));
const SystemPage = lazy(() => import('../pages/System'));
const DashboardPage = lazy(() => import('../pages/Dashboard'));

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
  renderWork?: () => JSX.Element;
}) {
  return (
    <Suspense fallback={<PageLoadingFallback />}>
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
          <ChangesPage />
        </Match>

        <Match when={props.workspace === 'system'}>
          <SystemPage />
        </Match>

        <Match when={props.workspace === 'dashboard'}>
          <DashboardPage />
        </Match>

        <Match when={props.workspace === 'work'}>
          <Show when={props.renderWork}>
            {(render) => render()()}
          </Show>
        </Match>
      </Switch>
    </Suspense>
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
