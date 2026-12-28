// App shell (P1.5): the one place that loads `AppState`, subscribes to main's pushes, and switches
// between the screens. Routing is a piece of state rather than a router — the prototype has two
// screens in Phase 1 and the Views come in Phase 3 (VIEW-1), so a URL would buy nothing.
//
// The third screen is Live (`LiveScreen`, P3.2): the View switcher and the active View. It is the
// first screen only when main is connecting by itself at this launch (CON-4's exception, a previous
// session's connect worked) and there is a View to show; otherwise nothing is live, and Live would
// open on "No cameras". The rule is `initialScreen` (Settings / Live / Cameras).
//
// The View editor (P3.3) is part of Live, but which View it is editing is kept here, so leaving Live
// for another screen and coming back reopens the editor rather than dropping it. Leaving with
// unsaved changes asks first (VIEW-3): the nav buttons consult `confirmLeave`, and a `beforeunload`
// listener (`blockUnload`) holds a window close or reload (main asks the user, src/main/index.ts).
//
// **Doors** (P5.6) is the fourth screen, between Cameras and Live in the nav. Its button and the
// screen itself exist only while the **saved** Access switch is on (DOOR-0): with Access off there
// is no button, no screen and so no Access call. If the switch goes off while Doors is the chosen
// screen, the app moves to Settings (where the switch is); unmounting the screen is what tells
// main to stop reading (`watchDoorsScreen(false)`, features/doors/useDoorsScreenWatch.ts).
//
// The connection indicator lives in the header, outside the switch: CON-5 asks for it to be visible
// at all times, not only on the Settings screen. Each badge is also a way into Settings, and on an
// OverWatch Server to its Camera system tab, even from another tab of Settings (`openSettings`).
//
// **Settings** (P5.8) is not a nav tab: it holds the mode choice and the console connection, and is
// opened by the gear button at the header's very end, after the badges. That button goes through the same `go`,
// so the unsaved-editor guard applies, and it is marked `aria-current` and drawn active like a nav
// button while Settings shows. A first run with no console still opens on Settings (`initialScreen`).
//
// **Focus mode** (UX polish 2026-11-17; features/viewSwitcher/focusMode.ts). The Live screen can ask
// for the whole window: the header is then not drawn (and Live hides its switcher). The request is
// state here because the header is; it applies only while Live is showing and the editor is closed
// (`focusModeApplies`), and it is dropped on leaving Live or opening the editor, so the chrome is
// back for good. The request is remembered per machine (VIEW-4, features/viewSwitcher/focusPrefs.ts):
// it starts from what was stored and every change is stored, drops included, so a window closed in
// focus mode opens in it again as soon as Live shows — at launch, or when the user first goes there
// from the screen the launch chose (only *leaving* Live drops it). A perf run ignores the stored
// value, since the harness clicks the header's "Live". While the header is hidden, Live shows the
// endpoints that are not connected itself (CON-5).
//
// **Full screen** (WIN-2, features/window/useFullScreen.ts). An icon-only button just before the
// Settings gear makes the window full screen or leaves it; it follows the window's real state, so
// View → Toggle Full Screen and the OS's own control move it too. Entering full screen with it on
// Live, editor closed, also turns on focus mode (`fullScreenButtonPress`); leaving with it is full
// screen alone. In focus mode, with no header, Live's one exit control leaves both full screen and
// focus mode while the window is full screen. A launch in full screen (WIN-3: the setting or
// `--fullscreen`) starts with focus mode requested, as if the button had been pressed.
//
// **The two modes** (MODE-3, ./navScreens). Everything above is Protect mode. In RTSP mode the nav
// is **Streams** then **Live**: there are no Cameras or Doors screens and no connection badges (no
// console). A screen the current mode does not have — Cameras or Doors after a switch to RTSP,
// Streams after a switch back, Doors once Access is saved as off — moves to Settings, where the
// switch was made. A mode switch also closes the View editor and ends focus mode, since each mode
// has its own Views (MODE-4). The first load's mode is not a switch: a remembered focus mode
// survives a launch in RTSP mode.
import { useEffect, useRef, useState, type JSX } from 'react'
import { CameraList } from './features/cameras/CameraList'
import { DoorsScreen } from './features/doors/DoorsScreen'
import { LiveScreen } from './features/grid/LiveScreen'
import { SettingsPage } from './features/settings/SettingsPage'
import { ConnectionBadge } from './features/status/ConnectionBadge'
import { StreamsScreen } from './features/streams/StreamsScreen'
import { focusModeApplies, fullScreenButtonPress } from './features/viewSwitcher/focusMode'
import {
  isPerfRun,
  pageSearch,
  readFocusRequested,
  takeLaunchFocus,
  writeFocusRequested,
} from './features/viewSwitcher/focusPrefs'
import { switcherStorage } from './features/viewSwitcher/switcherPrefs'
import { fullScreenOffered } from './features/window/fullScreenOffered'
import { useFullScreen } from './features/window/useFullScreen'
import { initialScreen, type Screen } from './initialScreen'
import { navClass } from './navClass'
import { navScreens, screenAvailable, type NavScreen } from './navScreens'
import { canEdit, doorsAvailable } from './state/access'
import { useAppStore } from './state/appStore'
import { blockUnload, confirmLeave } from './state/unsavedGuard'
import { ConfirmHost, confirmDialog } from './ui/ConfirmDialog'
import {
  AlertIcon,
  AppIcon,
  CameraIcon,
  DoorIcon,
  ExitFullScreenIcon,
  FullScreenIcon,
  GearIcon,
  GridIcon,
  RefreshIcon,
} from './ui/icons'
import { ToastHost } from './ui/Toast'

/** The header nav's buttons. The labels are what the perf harness clicks: never rename them. */
const NAV_ITEMS: Readonly<Record<NavScreen, { label: string; icon: JSX.Element }>> = {
  cameras: { label: 'Cameras', icon: <CameraIcon /> },
  doors: { label: 'Doors', icon: <DoorIcon /> },
  streams: { label: 'Streams', icon: <CameraIcon /> },
  grid: { label: 'Live', icon: <GridIcon /> },
}

export function App(): JSX.Element {
  const phase = useAppStore((s) => s.phase)
  const loadError = useAppStore((s) => s.loadError)
  const load = useAppStore((s) => s.load)
  const subscribe = useAppStore((s) => s.subscribe)
  // DOOR-0: the saved switch, not Settings' unsaved checkbox.
  const accessEnabled =
    useAppStore((s) => s.settings?.console.accessEnabled ?? false) && doorsAvailable()
  // MODE-1: Protect until the first load says otherwise.
  const loadedMode = useAppStore((s) => s.settings?.mode ?? null)
  const mode = loadedMode ?? 'protect'
  const [fullScreen, setFullScreen] = useFullScreen()

  const [screen, setScreen] = useState<Screen | null>(null)
  // How often a badge or an "Open settings" asked for the connection settings (`openSettings`).
  const [systemRequests, setSystemRequests] = useState(0)
  const body = useRef<HTMLElement>(null)
  // The id of the View the editor is on, or `null` when not editing (see the header).
  const [editingViewId, setEditingViewId] = useState<string | null>(null)
  // VIEW-4: a perf run neither reads nor writes the remembered focus mode (header).
  const [perfRun] = useState(() => isPerfRun(pageSearch()))
  // The user asked for focus mode; whether it applies right now is `focusMode` below. Starts from
  // the stored request, or on when main opened the window full screen at launch (WIN-3, first load
  // only), and every change is stored (VIEW-4).
  const [focusRequested, setFocusRequested] = useState(
    () => takeLaunchFocus() || readFocusRequested(switcherStorage(), perfRun),
  )
  useEffect(() => {
    writeFocusRequested(switcherStorage(), perfRun, focusRequested)
  }, [perfRun, focusRequested])
  // The mode the editor and focus mode belong to; a switch drops both (header). `null` until the
  // first load, which is not a switch. Adjusted during render, so the editor is never drawn with
  // the other mode's Views.
  const [modeShown, setModeShown] = useState(loadedMode)
  if (loadedMode !== null && loadedMode !== modeShown) {
    setModeShown(loadedMode)
    if (modeShown !== null) {
      setEditingViewId(null)
      setFocusRequested(false)
    }
  }

  useEffect(() => {
    window.addEventListener('beforeunload', blockUnload)
    return () => {
      window.removeEventListener('beforeunload', blockUnload)
    }
  }, [])

  useEffect(() => {
    // Subscribe before loading, so a status change that arrives during the load is not missed: the
    // store counts the pushes and keeps the newer of the two.
    const unsubscribe = subscribe()
    void (async () => {
      await load()
      // Settings for a fresh install (no host yet, CON-1), Live when main is reconnecting a console
      // that worked last session and there is a View (CON-4, VIEW-6), Cameras otherwise — see
      // `initialScreen`. Decided **once**, here, from the state that just landed — deriving it on
      // every render would move the user off Settings the moment they saved a host, unmounting the
      // form, the certificate panel and the re-pin confirmation mid-setup. The updater keeps a
      // choice the user managed to make while the load was still running.
      const { settings, secretsStored } = useAppStore.getState()
      const start = initialScreen(settings, secretsStored)
      // A View-only device has nothing to set up in Settings (DEV-2).
      const first = start === 'settings' && !canEdit() ? 'cameras' : start
      setScreen((chosen) => chosen ?? first)
    })()
    return unsubscribe
  }, [load, subscribe])

  // DOOR-0, MODE-3: a screen the mode or the saved Access switch no longer offers cannot stay the
  // chosen one (header). Adjusted during render, so that screen is not drawn even once more.
  const available = screen !== null && screenAvailable(screen, mode, accessEnabled)
  if (screen !== null && !available && phase === 'ready') setScreen('settings')

  // Settings until the load says otherwise (see the effect above).
  const current: Screen = available ? screen : 'settings'
  const focusMode = focusModeApplies(focusRequested, current === 'grid', editingViewId !== null)

  /** Switches screens, unless that would drop unsaved editor changes the user wants to keep. */
  const go = (next: Screen): void => {
    if (next === current) return
    void confirmLeave(confirmDialog).then((leave) => {
      if (!leave) return
      setScreen(next)
      // Leaving Live ends focus mode, so coming back shows the chrome. Going *to* Live keeps a
      // request remembered from the last session (VIEW-4).
      if (current === 'grid') setFocusRequested(false)
    })
  }

  /** Settings, at the connection: `go` alone does nothing when another tab of Settings is open. */
  const openSettings = (): void => {
    setSystemRequests((count) => count + 1)
    // Already there: `go` does nothing, so the body keeps the other tab's scroll position.
    if (current === 'settings') body.current?.scrollTo(0, 0)
    go('settings')
  }

  /** Opens or closes the View editor; opening it ends focus mode. */
  const setEditing = (id: string | null): void => {
    setEditingViewId(id)
    if (id !== null) setFocusRequested(false)
  }

  if (phase === 'loading') {
    return (
      <main className="app app--centred">
        <div className="emptyState" role="status">
          <span className="spinner emptyState__spinner" aria-hidden="true" />
          <h1 className="emptyState__title">Starting…</h1>
        </div>
      </main>
    )
  }

  if (phase === 'failed') {
    return (
      <main className="app app--centred">
        <div className="emptyState">
          <span className="emptyState__icon emptyState__icon--error">
            <AlertIcon />
          </span>
          <h1 className="app__title">OverWatch could not start</h1>
          <p className="emptyState__hint" role="alert">
            {loadError?.message ?? 'The app could not read its own state from the main process.'}
          </p>
          <div className="emptyState__actions">
            <button type="button" className="button button--primary" onClick={() => void load()}>
              <RefreshIcon />
              Try again
            </button>
          </div>
        </div>
      </main>
    )
  }

  return (
    <div className="app">
      {/* Focus mode: no header at all, so nothing hidden is still reachable by Tab. */}
      {focusMode ? null : (
        <header className="app__header">
          <h1 className="app__brand">
            <AppIcon />
            OverWatch
          </h1>
          <nav className="app__nav">
            {navScreens(mode, accessEnabled).map((target) => {
              const { label, icon } = NAV_ITEMS[target]
              return (
                <button
                  key={target}
                  type="button"
                  className={navClass(current === target)}
                  aria-current={current === target ? 'page' : undefined}
                  onClick={() => {
                    go(target)
                  }}
                >
                  {icon}
                  {label}
                </button>
              )
            })}
          </nav>
          <ConnectionBadge onOpenSettings={openSettings} />
          {/* WIN-2: follows the window's real state, whoever changed it. Not where there is none. */}
          {fullScreenOffered() ? (
            <button
              type="button"
              className={`${navClass(false)} app__navButton--icon`}
              aria-label={fullScreen ? 'Exit full screen' : 'Full screen'}
              title={fullScreen ? 'Exit full screen' : 'Full screen'}
              aria-pressed={fullScreen}
              onClick={() => {
                const press = fullScreenButtonPress(
                  fullScreen,
                  current === 'grid',
                  editingViewId !== null,
                )
                setFullScreen(press.fullScreen)
                if (press.requestFocus) setFocusRequested(true)
              }}
            >
              {fullScreen ? <ExitFullScreenIcon /> : <FullScreenIcon />}
            </button>
          ) : null}
          {/* Settings is not a nav tab (P5.8): an icon-only button at the header's very end. */}
          <button
            type="button"
            className={`${navClass(current === 'settings')} app__navButton--icon`}
            aria-label="Settings"
            title="Settings"
            aria-current={current === 'settings' ? 'page' : undefined}
            onClick={() => {
              go('settings')
            }}
          >
            <GearIcon />
          </button>
        </header>
      )}
      {/* The grid fills the body and must never scroll (VIEW-5); the other screens may. */}
      {/* Keyed by screen, so each screen opens scrolled to the top rather than where the last one
          was left (Settings scrolls with the body since P5.8). */}
      <main
        ref={body}
        key={current}
        className={current === 'grid' ? 'app__body app__body--fill' : 'app__body'}
      >
        {current === 'cameras' ? (
          <CameraList onOpenSettings={openSettings} />
        ) : current === 'doors' ? (
          <DoorsScreen onOpenSettings={openSettings} />
        ) : current === 'streams' ? (
          <StreamsScreen />
        ) : current === 'grid' ? (
          <LiveScreen
            editingViewId={editingViewId}
            onEditingChange={setEditing}
            focusMode={focusMode}
            onFocusModeChange={setFocusRequested}
            fullScreen={fullScreen}
            onExitFullScreen={() => {
              setFullScreen(false)
            }}
            onOpenSettings={openSettings}
            onOpenCameras={() => {
              // RTSP mode has no Cameras screen: its cameras are the Streams screen's (MODE-3).
              go(mode === 'rtsp' ? 'streams' : 'cameras')
            }}
          />
        ) : (
          <SettingsPage
            systemRequests={systemRequests}
            onOpenStreams={() => {
              go('streams')
            }}
          />
        )}
      </main>
      <ConfirmHost />
      {/* Outcomes of actions away from any form, e.g. a cell's unlock (P5.4). */}
      <ToastHost />
    </div>
  )
}
