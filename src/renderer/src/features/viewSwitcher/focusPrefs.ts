// Focus mode, remembered per machine (VIEW-4; ./focusMode has the rules for when it applies). What
// is stored is the user's *request* — App's `focusRequested` — not whether the chrome is hidden
// right now: a window closed in focus mode opens in focus mode as soon as the Live screen shows,
// and every way the request is dropped (leaving Live, opening the editor, a mode switch, the exit
// control, `F`) stores "off", so the chrome stays back after a relaunch too.
//
// Kept in the renderer's `localStorage`, like the switcher's collapse (./switcherPrefs) and for the
// same reasons: a convenience of this window on this machine that nothing in main reads, and
// losing it costs one key press. Storage can be missing or throw (a blocked or full profile), so
// every access is wrapped and a failure reads as "off" — the safe side, since off shows the header.
//
// **Never in a perf run.** The P2.5 harness opens Live by clicking the header's "Live" button and
// shares the development profile (and so this storage) with ordinary dev runs: a remembered focus
// mode would hide that button. Main marks a perf run's URL (`PERF_RUN_QUERY_PARAM`), and then the
// stored value is neither read nor written. The storage and the query string are passed in, so the
// rules are tested without a DOM.
//
// **Launch in full screen** (WIN-3). Main marks the first load's URL (`LAUNCH_FOCUS_QUERY_PARAM`)
// when the window opened full screen at launch, and then focus mode starts requested whatever was
// stored. `takeLaunchFocus` removes the mark from the URL as it reads it, so a reload after the
// user left focus mode does not ask again.
import { LAUNCH_FOCUS_QUERY_PARAM, PERF_RUN_QUERY_PARAM } from '@shared/ipc'

/** The `localStorage` key. The value is `'1'` when focus mode was requested; anything else is off. */
export const FOCUS_MODE_KEY = 'vp:focusMode/requested'

/** Whether the page was loaded for a P2.5 perf run, from its `location.search`. */
export function isPerfRun(search: string): boolean {
  return new URLSearchParams(search).has(PERF_RUN_QUERY_PARAM)
}

/**
 * Whether focus mode was left requested. `false` when nothing was stored, storage fails, or this
 * is a perf run.
 */
export function readFocusRequested(
  storage: Pick<Storage, 'getItem'> | null,
  perfRun: boolean,
): boolean {
  if (perfRun) return false
  try {
    return storage?.getItem(FOCUS_MODE_KEY) === '1'
  } catch {
    return false
  }
}

/**
 * Remembers the request; a storage failure is ignored (the request still holds for this session),
 * and a perf run writes nothing, so it never changes what the next ordinary launch opens in.
 */
export function writeFocusRequested(
  storage: Pick<Storage, 'setItem'> | null,
  perfRun: boolean,
  requested: boolean,
): void {
  if (perfRun) return
  try {
    storage?.setItem(FOCUS_MODE_KEY, requested ? '1' : '0')
  } catch {
    // Nothing to do: see the header.
  }
}

/** Whether `search` carries main's launch-in-full-screen mark (WIN-3). Never in a perf run. */
export function hasLaunchFocus(search: string): boolean {
  const params = new URLSearchParams(search)
  return params.has(LAUNCH_FOCUS_QUERY_PARAM) && !params.has(PERF_RUN_QUERY_PARAM)
}

/** `search` without the launch mark, every other parameter kept (`''` when none is left). */
export function withoutLaunchFocus(search: string): string {
  const params = new URLSearchParams(search)
  params.delete(LAUNCH_FOCUS_QUERY_PARAM)
  const rest = params.toString()
  return rest === '' ? '' : `?${rest}`
}

/**
 * WIN-3: whether this load was asked to start in focus mode, removing the mark from the page's
 * URL (`history.replaceState`, no navigation) so a reload is not asked again. `false` outside a
 * window, and when the URL cannot be changed the answer still holds for this load.
 */
export function takeLaunchFocus(): boolean {
  const search = pageSearch()
  if (!hasLaunchFocus(search)) return false
  try {
    const { pathname, hash } = window.location
    window.history.replaceState(
      window.history.state,
      '',
      `${pathname}${withoutLaunchFocus(search)}${hash}`,
    )
  } catch {
    // The mark stays: a reload would ask for focus mode once more, which is harmless.
  }
  return true
}

/** This page's query string, or `''` outside a window (the node test environment). */
export function pageSearch(): string {
  try {
    return typeof window === 'undefined' ? '' : window.location.search
  } catch {
    return ''
  }
}
