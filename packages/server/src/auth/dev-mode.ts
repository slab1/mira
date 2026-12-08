/**
 * Dev-like mode gates insecure conveniences (the built-in dev token, the raw
 * interactive terminal default). It is true only when explicitly requested
 * (MIRA_DEV_MODE=1) or when NODE_ENV is 'development' or 'test'. An unset or
 * unknown NODE_ENV (e.g. a forgotten env var on a deployed box) is NOT dev-like.
 */
export function isDevLike(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.MIRA_DEV_MODE === '1') return true
  return env.NODE_ENV === 'development' || env.NODE_ENV === 'test'
}
