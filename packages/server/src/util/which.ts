/**
 * `Bun.which` resolves against the PATH Bun captured at startup and ignores later
 * `process.env.PATH` changes, so isolation detection could see binaries the current
 * environment no longer exposes (and tests that restrict PATH were host-dependent).
 * Always resolve against the live PATH.
 */
export function whichLive(cmd: string): string | null {
  return Bun.which(cmd, { PATH: process.env.PATH ?? '' }) ?? null
}
