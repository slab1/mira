export function Dot(props: { healthy: boolean | null; label?: string }) {
  const color = () =>
    props.healthy === true
      ? 'var(--ok)'
      : props.healthy === false
        ? 'var(--danger)'
        : 'var(--fg-faint)'
  return (
    <span
      style={{
        display: 'inline-block',
        width: '8px',
        height: '8px',
        'border-radius': '50%',
        background: color(),
        'box-shadow': props.healthy === true ? '0 0 0 4px var(--ok-soft)' : 'none',
        flex: 'none',
      }}
      aria-hidden="true"
    />
  )
}
