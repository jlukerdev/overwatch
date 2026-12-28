// A page whose session ended reloads itself, which lands on the pairing page. If the server then
// says "paired" and refuses the calls again, that would reload for ever, so a second automatic
// reload soon after the first is not made: the caller shows a message with a button instead.
// Once the page has had a working connection for a while there is no loop (`clearReload`), so a
// device whose role is changed twice in a row just reloads twice.
export const RELOADED_AT_KEY = 'vp:web/reloadedAt'
export const RELOAD_GUARD_MS = 30_000

/** Whether to reload now; remembers it when so. Without working storage, never: a loop is worse. */
export function claimReload(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null,
  nowMs: number,
): boolean {
  if (storage === null) return false
  try {
    const last = Number(storage.getItem(RELOADED_AT_KEY) ?? Number.NaN)
    // `abs`: a clock set back must not block it for longer than the window.
    if (Math.abs(nowMs - last) < RELOAD_GUARD_MS) return false
    storage.setItem(RELOADED_AT_KEY, String(nowMs))
    return true
  } catch {
    return false
  }
}

/** The page works, so the next reload is not a loop. */
export function clearReload(storage: Pick<Storage, 'removeItem'> | null): void {
  try {
    storage?.removeItem(RELOADED_AT_KEY)
  } catch {
    // The guard then only stays a little longer.
  }
}
