// CON-4 for a server nobody is looking at. The desktop app tries its launch connect once, and the user
// presses Connect if that failed. A Raspberry Pi that is up before the console after a power cut has
// no one to do that, so here the launch connect is repeated until the console answers.
//
// Only a failure that can pass by itself is repeated (`retryable`: unreachable, too slow, or a console
// that is still starting). A refused key, a changed certificate or a missing setting needs a person.
import type { ConnectionManager } from '../core/connection'

export const FIRST_RETRY_MS = 5_000
export const MAX_RETRY_MS = 60_000

export interface LaunchConnect {
  /** Call on every connection status change; it reads the status itself. */
  statusChanged(): void
  stop(): void
}

export interface LaunchConnectOptions {
  readonly manager: () => Pick<ConnectionManager, 'status' | 'connectOnLaunch'> | null
  /** Protect mode, and the stored launch flag, which a new key or console address clears. */
  readonly wanted: () => boolean
  readonly firstRetryMs?: number
}

export function createLaunchConnect(options: LaunchConnectOptions): LaunchConnect {
  const first = options.firstRetryMs ?? FIRST_RETRY_MS
  let delay = first
  let timer: NodeJS.Timeout | null = null
  let stopped = false

  function cancel(): void {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }

  /** The last connect failed, and in a way that may pass. A probe since then can have cleared the error. */
  function failedForNow(): boolean {
    const status = options.manager()?.status().protect
    return status?.phase === 'error' && status.error?.retryable !== false && options.wanted()
  }

  return {
    statusChanged() {
      const phase = options.manager()?.status().protect.phase
      // An attempt is running, ours or an Editor's. How it ends is the next change.
      if (stopped || phase === 'connecting') return
      if (!failedForNow()) {
        cancel()
        delay = first
        return
      }
      if (timer !== null) return
      timer = setTimeout(() => {
        timer = null
        // Read again: a mode, key or address change need not have changed the status.
        if (failedForNow()) void options.manager()?.connectOnLaunch()
      }, delay)
      timer.unref()
      delay = Math.min(delay * 2, MAX_RETRY_MS)
    },
    stop() {
      stopped = true
      cancel()
    },
  }
}
