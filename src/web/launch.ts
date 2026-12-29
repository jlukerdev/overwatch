// What a browser does when OverWatch is opened in it, before the app reads the state. The desktop
// app's main process does both at launch.
//  - **Focus mode**, if this device is set to start in it (WIN-3): on every page load, because iPadOS
//    reloads a page it dropped by itself, and a wall iPad must come back without the header.
//  - **The default View** (VIEW-9): once per browser session (sessionStorage), so a reload keeps the
//    View the user has moved on to. A load that could not find out leaves it for the next one.
import type { ViewProtectApi } from '@shared/ipc'

/** `DONE` once the default View was shown, or found not needed, in this browser session. */
const LAUNCHED_KEY = 'vp:web/launched'
const DONE = '1'
const PENDING = '0'
/** The app starts without this after so long; a View switch must not land on a wall in use. */
export const LAUNCH_WAIT_MS = 4000

export interface LaunchDeps {
  readonly api: Pick<ViewProtectApi, 'getState' | 'setLastView'>
  /** `null` when the browser blocks it: a launch and a reload then look the same, so no default View. */
  readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null
  readonly wait: (ms: number) => Promise<void>
  /** Marks this page load to start in focus mode. */
  readonly requestFocusMode: () => void
}

/** Never rejects, and never takes much longer than LAUNCH_WAIT_MS. */
export async function applyLaunch(deps: LaunchDeps): Promise<void> {
  const pending = defaultPending(deps.storage)
  let late = false
  const apply = async (): Promise<void> => {
    const state = await deps.api.getState()
    if (late || !state.ok) return
    const { ui, views, defaultViewId, lastViewId, mode } = state.value.settings
    if (ui.launchFullScreen) deps.requestFocusMode()
    if (!pending) return
    if (
      defaultViewId !== null &&
      defaultViewId !== lastViewId &&
      views.some((view) => view.id === defaultViewId)
    ) {
      // May answer after the app has started: the wall then keeps its View (`keepShownView`).
      const applied = await deps.api.setLastView({ viewId: defaultViewId, mode })
      if (!applied.ok) return
    }
    deps.storage?.setItem(LAUNCHED_KEY, DONE)
  }
  const waited = deps.wait(LAUNCH_WAIT_MS).then(() => {
    late = true
  })
  await Promise.race([apply().catch(() => undefined), waited])
}

/**
 * Whether the default View is still to be shown in this browser session. Writes first, because where
 * nothing can be kept every reload would show it again.
 */
function defaultPending(storage: LaunchDeps['storage']): boolean {
  try {
    if (storage === null || storage.getItem(LAUNCHED_KEY) === DONE) return false
    storage.setItem(LAUNCHED_KEY, PENDING)
    return true
  } catch {
    return false
  }
}
