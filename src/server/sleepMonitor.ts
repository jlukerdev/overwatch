// NFR-7 without Electron: a container is not told that its computer slept. Timers stand still during
// a sleep and the wall clock does not, so a tick that comes much too late by the wall clock is a
// wake. A clock that was corrected forward looks the same and costs one needless reconnect.
import type { PowerMonitorLike, PowerSaveBlockerLike } from '../core/power'

export const TICK_MS = 5_000
export const JUMP_MS = 20_000

export interface SleepMonitor extends PowerMonitorLike {
  stop(): void
}

export function createSleepMonitor(now: () => number = Date.now): SleepMonitor {
  const listeners = new Set<() => void>()
  let last = now()
  const timer = setInterval(() => {
    const at = now()
    const jumped = at - last >= JUMP_MS
    last = at
    if (jumped) for (const listener of [...listeners]) listener()
  }, TICK_MS)
  timer.unref()
  return {
    // There is no telling that a sleep is about to begin.
    on: (event, listener) => (event === 'resume' ? listeners.add(listener) : undefined),
    removeListener: (event, listener) => (event === 'resume' ? listeners.delete(listener) : false),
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
