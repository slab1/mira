import { createSignal, createEffect, onCleanup, type Accessor } from 'solid-js'

export interface StableFlagOptions {
  /** Condition must hold this long before the flag turns on (avoids flashing for instant starts). */
  showDelayMs: number
  /** Once on, the condition must be false this long before the flag turns off (avoids flicker at hand-off). */
  hideDelayMs: number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (id: unknown) => void
}

/**
 * Framework-free debounce state machine behind `createStableFlag`.
 * Turning on is delayed and turning off is held, so a condition that flips on and off
 * within a few frames never paints, and a hand-off (indicator -> first streamed text)
 * does not blink.
 */
export function createStableFlagMachine(opts: StableFlagOptions, onChange: (on: boolean) => void) {
  const set = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clear = opts.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>))
  let on = false
  let timer: unknown = null
  const cancel = () => {
    if (timer !== null) clear(timer)
    timer = null
  }
  return {
    get value() {
      return on
    },
    update(want: boolean) {
      cancel()
      if (want === on) return
      timer = set(
        () => {
          timer = null
          on = want
          onChange(on)
        },
        want ? opts.showDelayMs : opts.hideDelayMs,
      )
    },
    dispose: cancel,
  }
}

export function createStableFlag(
  cond: Accessor<boolean>,
  opts: StableFlagOptions,
): Accessor<boolean> {
  const [on, setOn] = createSignal(false)
  const machine = createStableFlagMachine(opts, setOn)
  createEffect(() => machine.update(cond()))
  onCleanup(machine.dispose)
  return on
}
