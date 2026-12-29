// NFR-8 in a browser: the screen stays on while a View is on screen, with a Screen Wake Lock in place
// of main's power blocker. The browser takes the lock away whenever the page is hidden, and may
// refuse it (low battery, or no tap on the page yet), so it is asked for again when the page is back
// and at every tap while it is missing.

/** The part of `WakeLockSentinel` used here. */
export interface WakeLockLike {
  readonly released: boolean
  release(): Promise<void>
  addEventListener(type: 'release', listener: () => void): void
}

export interface KeepAwakeDeps {
  /** `null` where the browser has no wake lock. */
  readonly request: (() => Promise<WakeLockLike>) | null
  readonly isVisible: () => boolean
  readonly onVisible: (listener: () => void) => void
  readonly onTap: (listener: () => void) => void
}

export interface KeepAwake {
  /** Whether the screen is being kept on, once the browser has answered. */
  set(on: boolean): Promise<boolean>
}

export function createKeepAwake(deps: KeepAwakeDeps): KeepAwake {
  let wanted = false
  let lock: WakeLockLike | null = null
  let asking: Promise<void> | null = null
  /** Something changed while the browser was still answering: a refusal is worth one more try. */
  let askAgain = false
  /** Read after an `await`, where the compiler would still trust the earlier assignment. */
  const shouldAskAgain = (): boolean => askAgain

  const letGo = (held: WakeLockLike): void => {
    // Fails only for a lock that is already gone.
    held.release().catch(() => undefined)
  }

  const ask = async (request: () => Promise<WakeLockLike>): Promise<void> => {
    try {
      const got = await request()
      if (!wanted) letGo(got)
      else if (!got.released) {
        lock = got
        got.addEventListener('release', () => {
          if (lock === got) lock = null
        })
      }
    } catch {
      // Refused: the next tap or return asks again.
    }
  }

  const hold = async (): Promise<void> => {
    if (deps.request === null || !wanted || lock !== null || !deps.isVisible()) return
    if (asking !== null) {
      askAgain = true
      return asking
    }
    askAgain = false
    asking = ask(deps.request)
    await asking
    asking = null
    if (shouldAskAgain()) await hold()
  }

  deps.onVisible(() => void hold())
  deps.onTap(() => void hold())

  return {
    set: async (on) => {
      wanted = on
      if (on) await hold()
      else if (lock !== null) {
        const held = lock
        lock = null
        letGo(held)
      }
      return lock !== null
    },
  }
}
