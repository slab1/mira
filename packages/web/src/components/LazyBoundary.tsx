import { ErrorBoundary, Suspense, lazy, type Component, type JSX } from 'solid-js'

export function lazyWithRetry<T extends Component<any>>(
  loader: () => Promise<{ default: T }>,
  retries = 2,
): ReturnType<typeof lazy<T>> {
  return lazy(async () => {
    let lastError: unknown
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await loader()
      } catch (err) {
        lastError = err
        if (attempt < retries) {
          await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)))
        }
      }
    }
    throw lastError
  })
}

export function LazyBoundary(props: {
  fallback: JSX.Element
  label?: string
  fullHeight?: boolean
  children: JSX.Element
}) {
  return (
    <ErrorBoundary
      fallback={(err, reset) => {
        const message = err instanceof Error ? err.message : String(err || 'Unknown loading error')
        return (
          <div
            role="alert"
            style={{
              flex: '1',
              height: props.fullHeight ? '100dvh' : undefined,
              display: 'grid',
              'place-items': 'center',
              padding: '24px',
              background: 'var(--bg-app)',
              color: 'var(--fg)',
            }}
          >
            <div
              style={{
                width: 'min(420px, 100%)',
                padding: '20px',
                'border-radius': '12px',
                border: '1px solid var(--danger-border)',
                background: 'var(--bg-surface)',
                display: 'flex',
                'flex-direction': 'column',
                gap: '10px',
              }}
            >
              <div style={{ 'font-size': '14px', 'font-weight': '700', color: 'var(--danger)' }}>
                Failed to load {props.label ?? 'view'}
              </div>
              <div
                style={{
                  'font-size': '12px',
                  color: 'var(--fg-muted)',
                  'line-height': '1.5',
                  'word-break': 'break-word',
                }}
              >
                {message}
              </div>
              <div style={{ display: 'flex', gap: '8px', 'margin-top': '4px' }}>
                <button
                  type="button"
                  class="btn btn-solid"
                  onClick={() => reset()}
                  style={{ padding: '6px 12px', 'font-size': '12px' }}
                >
                  Retry
                </button>
                <button
                  type="button"
                  class="btn btn-ghost"
                  onClick={() => window.location.reload()}
                  style={{
                    padding: '6px 12px',
                    'font-size': '12px',
                    border: '1px solid var(--border)',
                    'border-radius': '8px',
                  }}
                >
                  Reload page
                </button>
              </div>
            </div>
          </div>
        )
      }}
    >
      <Suspense fallback={props.fallback}>{props.children}</Suspense>
    </ErrorBoundary>
  )
}
