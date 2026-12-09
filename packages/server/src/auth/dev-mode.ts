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

/**
 * Production-like mode: everything that is not explicitly dev-like. Security gates should
 * use this instead of `NODE_ENV === 'production'`, so an unset or unexpected NODE_ENV
 * (a forgotten variable on a deployed host) gets the strict behaviour, not the lax one.
 */
export function isProduction(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isDevLike(env)
}
