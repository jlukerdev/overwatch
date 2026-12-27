// Per-mode Views (MODE-4): each app mode keeps its own View list, its own last View and its own
// default View (VIEW-9), so a Protect View never names an RTSP stream and an RTSP View never names
// a Protect camera.
//
// Where they are stored (SPEC §6): the Protect mode's fields are the top-level `views` /
// `lastViewId` / `defaultViewId` (where the first two were before modes existed, so an existing
// install loads unchanged, MODE-1), and the RTSP mode's are `rtsp.views` / `rtsp.lastViewId` /
// `rtsp.defaultViewId`.
//
// What the renderer sees: **only the active mode's fields**, under the top-level names. The View
// switcher, editor and grid were written for `settings.views` / `settings.lastViewId` and work on
// either list unchanged. The other mode's list never crosses IPC — and neither does a duplicate of
// the active RTSP list under `rtsp.views`: `settingsForRenderer` sends the `rtsp` block with an
// empty list and a null last View, so the renderer has exactly one place to read Views from.
//
// Pure, no Electron, no I/O: generic over anything shaped like `Settings`, so it serves both the
// stored `Config` (which adds `schemaVersion`) and the `Settings` the renderer is shown.
import { APP_MODES, type AppMode, type Settings, type View } from '@shared/models'

/** One mode's Views, the View it last showed (VIEW-3/6) and the one it opens on (VIEW-9). */
export interface ModeViews {
  readonly views: View[]
  readonly lastViewId: string | null
  readonly defaultViewId: string | null
}

/** The fields this module reads and writes. `mode` decides which mode's fields are meant. */
type ModeViewsHolder = Pick<Settings, 'mode' | 'views' | 'lastViewId' | 'defaultViewId' | 'rtsp'>

/** The Views, last View and default View of `mode`, whatever mode is active. */
export function viewsOf(config: ModeViewsHolder, mode: AppMode): ModeViews {
  return mode === 'rtsp'
    ? {
        views: config.rtsp.views,
        lastViewId: config.rtsp.lastViewId,
        defaultViewId: config.rtsp.defaultViewId,
      }
    : { views: config.views, lastViewId: config.lastViewId, defaultViewId: config.defaultViewId }
}

/** The active mode's Views and last View (MODE-4). */
export function activeViews(config: ModeViewsHolder): ModeViews {
  return viewsOf(config, config.mode)
}

/**
 * `config` with `patch` written into `mode`'s fields, and only the fields `patch` has: an absent
 * field keeps its stored value (a `setLastView` writes `lastViewId` alone). The other mode's fields
 * are never touched. A new object; `config` is not mutated.
 *
 * VIEW-9: a new `views` list without the View `defaultViewId` names also clears the default (to
 * `null`), unless `patch` sets `defaultViewId` itself — so deleting the default View clears it in the
 * same write, and no write leaves a default pointing at nothing. A default that already dangled
 * (a hand edit) is cleared by the next list write the same way.
 */
export function withViewsOf<T extends ModeViewsHolder>(
  config: T,
  mode: AppMode,
  patch: Partial<ModeViews>,
): T {
  const storedDefault = viewsOf(config, mode).defaultViewId
  const nextViews = patch.views
  const defaultDropped =
    patch.defaultViewId === undefined &&
    nextViews !== undefined &&
    storedDefault !== null &&
    !nextViews.some((view) => view.id === storedDefault)
  const fields = {
    ...(nextViews === undefined ? {} : { views: nextViews }),
    ...(patch.lastViewId === undefined ? {} : { lastViewId: patch.lastViewId }),
    ...(patch.defaultViewId !== undefined
      ? { defaultViewId: patch.defaultViewId }
      : defaultDropped
        ? { defaultViewId: null }
        : {}),
  }
  if (mode === 'rtsp') return { ...config, rtsp: { ...config.rtsp, ...fields } }
  return { ...config, ...fields }
}

/** {@link withViewsOf} for the active mode: where `vp:views/*` writes go (MODE-4). */
export function withActiveViews<T extends ModeViewsHolder>(
  config: T,
  patch: Partial<ModeViews>,
): T {
  return withViewsOf(config, config.mode, patch)
}

/**
 * VIEW-9, at launch: `config` with each mode's `lastViewId` set to its `defaultViewId` where that
 * names one of the mode's stored Views. A mode with no default, or a default that names no View (a
 * dangling id, ignored like a dangling `lastViewId`, VIEW-6), keeps its last View. Main calls this
 * once per process, on the config it loaded, before the renderer can read the state; a reload of
 * the page does not re-apply it. A new object, or `config` itself when nothing changes.
 */
export function withDefaultViewsApplied<T extends ModeViewsHolder>(config: T): T {
  let next = config
  for (const mode of APP_MODES) {
    const { views, lastViewId, defaultViewId } = viewsOf(next, mode)
    if (defaultViewId === null || defaultViewId === lastViewId) continue
    if (!views.some((view) => view.id === defaultViewId)) continue
    next = withViewsOf(next, mode, { lastViewId: defaultViewId })
  }
  return next
}

/**
 * What `AppState.settings` carries (MODE-4): the active mode's Views, last View and default View
 * under the top-level names, and the `rtsp` block with **no** Views (`views: []`, `lastViewId:
 * null`, `defaultViewId: null`), so the inactive list never crosses IPC and the active RTSP list
 * does not cross twice. `rtsp.streams`
 * goes as it is: names and ids only, the URLs are in secrets.bin (RTSP-2). Everything else is
 * unchanged. A new object; `settings` is not mutated.
 */
export function settingsForRenderer(settings: Settings): Settings {
  const active = activeViews(settings)
  return {
    ...settings,
    views: active.views,
    lastViewId: active.lastViewId,
    defaultViewId: active.defaultViewId,
    rtsp: { ...settings.rtsp, views: [], lastViewId: null, defaultViewId: null },
  }
}
