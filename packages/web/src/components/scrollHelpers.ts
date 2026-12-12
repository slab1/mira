export type ScrollPinInput = {
  currentlyPinned: boolean
  isProgrammaticScroll: boolean
  scrollTop: number
  lastScrollTop: number
  scrollHeight: number
  clientHeight: number
  pinThresholdPx?: number
}

export type ScrollPinResult = {
  pinned: boolean
  nextLastScrollTop: number
}

/**
 * Determine whether the chat scroll container should stay pinned to the bottom.
 * Never unpins during programmatic auto-follow or when layout growth/composer
 * resizing pushes the bottom edge down; only unpins on genuine upward scroll.
 */
export function resolveScrollPinState(input: ScrollPinInput): ScrollPinResult {
  const threshold = input.pinThresholdPx ?? 40
  const distFromBottom = input.scrollHeight - input.scrollTop - input.clientHeight
  if (distFromBottom < threshold) {
    return { pinned: true, nextLastScrollTop: input.scrollTop }
  }
  if (input.isProgrammaticScroll) {
    return { pinned: input.currentlyPinned, nextLastScrollTop: input.lastScrollTop }
  }
  const scrolledUp = input.scrollTop < input.lastScrollTop - 2
  return {
    pinned: scrolledUp ? false : input.currentlyPinned,
    nextLastScrollTop: input.scrollTop,
  }
}
