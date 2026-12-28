// NFR-7 without Electron: a container is not told that its computer slept. Timers stand still during
// a sleep and the wall clock does not, so a tick that comes much too late by the wall clock is a
// wake. A clock that was corrected forward looks the same and costs one needless reconnect.
//
// A clock that was changed, in either direction, also matters by itself: to the certificates, which
// have dates in them (./renewal.ts). That is the wall clock against the monotonic one.
import type { PowerMonitorLike, PowerSaveBlockerLike } from '../core/power'

export const TICK_MS = 5_000
export const JUMP_MS = 20_000

export interface SleepMonitor extends PowerMonitorLike {
  /** The wall clock moved by itself, forward or back; also after most sleeps. Returns the undo. */
  onClockJump(listener: () => void): () => void
  stop(): void
}

export function createSleepMonitor(
  now: () => number = Date.now,
  elapsed: () => number = () => performance.now(),
): SleepMonitor {
  const listeners = new Set<() => void>()
  const jumpListeners = new Set<() => void>()
  let last = now()
  let lastElapsed = elapsed()
  const timer = setInterval(() => {
    const at = now()
    const atElapsed = elapsed()
    const passed = at - last
    const drift = passed - (atElapsed - lastElapsed)
    last = at
    lastElapsed = atElapsed
    if (passed >= JUMP_MS) for (const listener of [...listeners]) listener()
    if (Math.abs(drift) >= JUMP_MS) for (const listener of [...jumpListeners]) listener()
  }, TICK_MS)
  timer.unref()
  return {
    // There is no telling that a sleep is about to begin.
    on: (event, listener) => (event === 'resume' ? listeners.add(listener) : undefined),
    removeListener: (event, listener) => (event === 'resume' ? listeners.delete(listener) : false),
    onClockJump: (listener) => {
      jumpListeners.add(listener)
      return () => jumpListeners.delete(listener)
    },
    stop: () => {
      clearInterval(timer)
    },
  }
}

/** The server has no display. The browser keeps its own awake. */
export const NO_DISPLAY: PowerSaveBlockerLike = {
  start: () => 0,
  stop: () => undefined,
  isStarted: () => false,
}
