// App entry, and the desktop app's Electron host for the backend in `src/core`: window creation,
// menus, single-instance lock, lifecycle, and the ports `createCore` needs (safeStorage, the
// renderer's event sink, go2rtc's path and header injection).
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  powerMonitor,
  powerSaveBlocker,
  safeStorage,
  screen,
  session,
  shell,
} from 'electron'
import { IPC_EVENTS, LAUNCH_FOCUS_QUERY_PARAM, PERF_RUN_QUERY_PARAM } from '@shared/ipc'
import type { View } from '@shared/models'
import { createCore } from '../core/core'
import { writeFileAtomicSync } from '../core/fs/atomic'
import { createIpcRouter, registerIpcHandlers } from '../core/ipc/handlers'
import { createAppLogger, teeConsole } from '../core/logger'
import { createPower, type Power } from '../core/power'
import { safeStorageCrypto } from '../core/secrets/secrets'
import { go2rtcBinaryPath, type Go2rtcRuntime } from '../core/streams/go2rtcManager'
import { buildAppMenuTemplate } from './appMenu'
import { APP_NAME, appIconPath, userDataOverride } from './branding'
import { FULL_SCREEN_SWITCH, launchFullScreenApplies } from './launchFullScreen'
import { isAppUrl } from './navigation'
import { startPerfRun } from './perf/perfMode'
import { parsePerfEnv, withPerfGridQuality, withPerfView } from './perf/perfStats'
import {
  applyPasswordStoreSwitch,
  describePasswordStoreSwitch,
  prepareLinuxKeystore,
} from './secrets/linuxKeystore'
import {
  createShowRestored,
  DEFAULT_WINDOW_SIZE,
  fitBoundsToDisplays,
  readSavedWindowState,
  trackWindowState,
  WINDOW_STATE_FILE,
  type WindowState,
} from './windowState'

// With ELECTRON_RUN_AS_NODE set, the Electron binary runs as a plain Node interpreter: `app` and
// `BrowserWindow` are undefined and every line below fails with a confusing TypeError. VS Code
// terminals inherit the variable from the extension host (P0.5 hit it on Windows), and `npm run
// dev` strips it (scripts/electron-vite.ts) — this catches a direct `electron .` launch.
if (process.env.ELECTRON_RUN_AS_NODE !== undefined && process.env.ELECTRON_RUN_AS_NODE !== '') {
  console.error(
    'OverWatch is being run as a Node script, not as an Electron app, because ' +
      'ELECTRON_RUN_AS_NODE is set in this environment. Unset it and start the app again.',
  )
  process.exit(1)
}

// P6.1 branding (BRAND-1, BRAND-5), before anything reads a path and before `ready`. The name is set
// here rather than left to package.json's `productName` so an unpackaged run (`electron .`, which
// also reads it) and the packaged app agree, and so the menus, the About panel and `app.getName()`
// say OverWatch from the first line on.
app.setName(APP_NAME)
// The rename must not move the user's data. Electron's default `userData` is `<appData>/<productName>`,
// which is now `<appData>/OverWatch`; pointing the packaged app back at `<appData>/View Protect` keeps
// the Views, settings, accepted certificate pins, `secrets.bin` and — on Windows — the DPAPI-protected
// key in Chromium's `Local State` that decrypts it (the G6 "data kept" check). An unpackaged run (dev,
// `npx electron out/main/index.js`, the perf harness) uses `<appData>/View Protect Dev` instead (P7.1),
// so it neither shares Views and settings with an installed OverWatch nor collides with its
// single-instance lock (which lives in `userData`); that folder starts empty. `sessionData`
// (Chromium's caches, Local State) follows `userData` because it is set before `ready`. A
// `--user-data-dir` on the command line wins in both cases, so the blank-profile checks still get a
// blank profile (CLAUDE.md).
// What does change on macOS is the keychain entry `safeStorage` uses, "<name> Safe Storage": the
// stored API key and token become unreadable once and are re-entered in Settings (SPEC BRAND-5).
const userDataDir = userDataOverride({
  appData: app.getPath('appData'),
  hasUserDataDirSwitch: app.commandLine.hasSwitch('user-data-dir'),
  isPackaged: app.isPackaged,
})
if (userDataDir !== null) app.setPath('userData', userDataDir)
// CON-2 on Linux (F1.0.3-4): OverWatch never uses the system keyring there (user decision: an
// autologin Pi leaves gnome-keyring locked, and its unlock prompt would block an unattended camera
// wall), so ask Chromium for its built-in key before `ready`, unless the user passed
// `--password-store` themselves. A no-op on macOS and Windows (secrets/linuxKeystore.ts). Logged
// once the app log is open, below.
const passwordStoreChoice = applyPasswordStoreSwitch(process.platform, app.commandLine)

// P2.5 perf harness (`npm run perf`): on only with VP_PERF_QUALITY set in an unpackaged build. It
// overrides the grid quality and the Views the renderer is shown (in memory, never saved) and
// drives the window from `startPerfRun` below; see src/main/perf/. Only parsed here, because the
// core needs to know; a problem is reported below, once the app log is open.
const perfEnv = parsePerfEnv(process.env, app.isPackaged)
const perfConfig = perfEnv.kind === 'on' ? perfEnv.config : null

/** P6.3 (NFR-9): the folder holding `app.log` and `unlock.log`. */
const logsDir = join(app.getPath('userData'), 'logs')

/**
 * The backend (src/core/core.ts). Created here, before the app log, because the log's secrets
 * provider reads it on every line, including the first ones (P6.3). Creating it does nothing yet:
 * it starts once the app is ready.
 */
const core = createCore({
  dataDir: app.getPath('userData'),
  logsDir,
  prepareCrypto: () => {
    // Linux only: with `basic_text` (always, unless the user chose another store), store the
    // secrets with Electron's built-in key and say so in Settings (user decision, F1.0.3-4). A
    // no-op that touches no Linux API on macOS and Windows, where CON-2's no-plaintext rule is
    // unchanged.
    const linuxKeystore = prepareLinuxKeystore({
      platform: process.platform,
      safeStorage,
      log: {
        info: (line) => {
          console.info(line)
        },
        warn: (line) => {
          console.warn(line)
        },
      },
    })
    return {
      crypto: safeStorageCrypto(safeStorage),
      keystorePlainText: linuxKeystore.plainText,
    }
  },
  emit: sendToRenderer,
  go2rtcBinary,
  onStreamRuntime: applyGo2rtcHeaderInjection,
  storeDefaultViews: perfConfig === null,
})

// The single-instance lock is taken here, as soon as `userData` is final (the lock lives there)
// and before the app log opens: a second launch must not write to, or rotate, the running
// instance's log. It only quits (below, where `gotTheLock` is checked).
const gotTheLock = app.requestSingleInstanceLock()

// P6.3 (NFR-9): the rotating app log, `<userData>/logs/app.log`, as early as `userData` is final
// and only in the instance holding the lock. From here on every console call in main is written
// there and to the terminal, **redacted** in both (src/core/logger.ts, src/core/log/redact.ts).
// The only line before this point is the ELECTRON_RUN_AS_NODE refusal above, which exits at once
// and goes to the terminal only; a second instance logs to the terminal only.
/** The console as it was before the tee: the log's own failures are reported through it. */
const rawConsoleError = console.error.bind(console)
const appLog = gotTheLock
  ? createAppLogger({
      dir: logsDir,
      secrets: () => core.logSecrets(),
      reportError: rawConsoleError,
    })
  : null
if (appLog !== null) {
  teeConsole(console, appLog)
  console.info(
    `[app] ${APP_NAME} ${app.getVersion()} starting: ${process.platform}/${process.arch}, ` +
      `Electron ${process.versions.electron}, Chrome ${process.versions.chrome}, ` +
      (app.isPackaged ? 'packaged' : 'unpackaged'),
  )
  // Which data folder this run uses (P7.1): dev and the installed app no longer share one.
  console.info(`[app] data folder: ${app.getPath('userData')}`)
  const passwordStoreLine = describePasswordStoreSwitch(passwordStoreChoice)
  if (passwordStoreLine !== null) console.info(passwordStoreLine)
}
// Monitor only: Electron's own handling of an uncaught exception is unchanged.
process.on('uncaughtExceptionMonitor', (err, origin) => {
  console.error(`[process] ${origin}:`, err)
})
// Logged, nothing more (the default would be Node's warning on stderr, which this replaces).
process.on('unhandledRejection', (reason) => {
  console.error('[process] unhandled promise rejection:', reason)
})

// The perf settings parsed above, reported now that the app log is open.
if (perfEnv.kind === 'invalid') {
  console.error(`[perf] ${perfEnv.problem}`)
  process.exit(2)
}
if (perfEnv.kind === 'ignored') console.warn(`[perf] ${perfEnv.reason}`)

/**
 * The perf run's View (P3.2), set by `startPerfRun` once it knows the cameras and read by the
 * router's `settingsView` on every state answer. Null until then, and always outside a perf run.
 * Lives only here: the stored config never sees it, because while it is set the router refuses
 * every View write (`viewWritesBlocked`).
 */
let perfView: View | null = null

let mainWindow: BrowserWindow | null = null

/** WIN-3: `--fullscreen` on this process's command line (src/main/launchFullScreen.ts). */
const fullScreenSwitch = app.commandLine.hasSwitch(FULL_SCREEN_SWITCH)
/** WIN-3: only the process's first window is a launch; set once `createWindow` has run. */
let windowCreated = false
/** Whether the launch path has finished starting the services (or failed to) and opened its window. */
let launchSettled = false

/** Removes every IPC handler again; set once the router is bound to `ipcMain`. */
let disposeIpcHandlers: (() => void) | null = null

/**
 * P6.2: the display-sleep blocker (NFR-8) and the wake / network-change triggers (NFR-7). Built
 * once the app is ready (`powerMonitor` may not be used before), whether or not the services
 * started: keeping the display awake does not need a console.
 */
let power: Power | null = null

/**
 * The event sink the core pushes through (`CorePorts.emit`). Only the main window and only while it
 * exists: `webContents.send` on a destroyed window throws, and the app has exactly one window, so
 * an event with nowhere to go is simply dropped — the renderer asks for `getState` at mount.
 */
function sendToRenderer(channel: string, payload: unknown): void {
  const win = mainWindow
  if (win === null || win.isDestroyed()) return
  win.webContents.send(channel, payload)
}

/**
 * The bundled go2rtc binary for this platform, in both layouts it can be in.
 *
 * Unpackaged (`npm run dev`, `electron .`) it sits where `scripts/fetch-go2rtc.ts` installs it:
 * `<repo>/resources/bin/<platform>-<arch>/go2rtc[.exe]`, which is exactly what `go2rtcBinaryPath`
 * builds. Packaged, `electron-builder.yml` copies **one** target's folder with `extraResources:
 * from: resources/bin/<platform>-${arch}, to: bin`, which **flattens** the platform-arch segment
 * away: the binary is at `<process.resourcesPath>/bin/go2rtc[.exe]`. The file name still comes from
 * `go2rtcBinaryPath` (via `basename`) so the `.exe` suffix is decided in one place.
 *
 * Resolved per start, not at import, so a path problem is reportable rather than fatal at launch.
 */
function go2rtcBinary(): string {
  const unpackaged = go2rtcBinaryPath(join(app.getAppPath(), 'resources'))
  return app.isPackaged ? join(process.resourcesPath, 'bin', basename(unpackaged)) : unpackaged
}

/**
 * SPEC §5.3 "Renderer isolation". Injects go2rtc's `Authorization: Basic …` and rewrites `Origin`
 * for the **current** go2rtc port, and nothing else.
 *
 * Both halves are required and both are deliberately narrow:
 *
 *  - The `Origin` rewrite is what lets go2rtc keep its strict default origin check (`api.origin:
 *    ""`). go2rtc accepts a WebSocket only when the `Origin` host equals the `Host`, which rejects
 *    the `file://` page and the dev server's origin alike. **Never `origin: "*"`** — any website
 *    open in the user's browser could then attach to the loopback port and watch the cameras.
 *  - The header injection is what keeps the credential in main (CON-2, NFR-9): the renderer is given
 *    a port and a stream name and can neither authenticate nor name a stream on its own.
 *
 * The filter is rebuilt on every runtime change because **the port changes on every (re)start**
 * (P2.1): a stale filter would keep injecting the credential at a port some other local process may
 * now hold. While go2rtc is down the listener is removed entirely, so nothing is injected anywhere;
 * `authHeader()` is also re-read per request, so even a request that races a restart cannot be sent
 * with the previous launch's credential.
 */
function applyGo2rtcHeaderInjection(runtime: Go2rtcRuntime | null): void {
  const { webRequest } = session.defaultSession
  if (runtime === null) {
    // go2rtc is not up: no port is ours, so nothing may be injected (not even an Origin).
    webRequest.onBeforeSendHeaders(null)
    return
  }
  const port = String(runtime.port)
  const origin = `http://127.0.0.1:${port}`
  webRequest.onBeforeSendHeaders(
    { urls: [`ws://127.0.0.1:${port}/*`, `${origin}/*`] },
    (details, callback) => {
      const header = core.go2rtc()?.authHeader() ?? null
      if (header === null) {
        // Between a crash and the restart the credential is gone: send the request unchanged rather
        // than with a header from the previous launch. go2rtc answers 401 and the player retries.
        callback({ requestHeaders: details.requestHeaders })
        return
      }
      callback({
        requestHeaders: { ...details.requestHeaders, Origin: origin, Authorization: header },
      })
    },
  )
}

/** Help → Show Log Files (P6.3): the folder holding `app.log` and `unlock.log`. */
function showLogFiles(): void {
  try {
    mkdirSync(logsDir, { recursive: true })
  } catch (err: unknown) {
    console.error(`[app] could not create ${logsDir}: ${message(err)}`)
  }
  shell
    .openPath(logsDir)
    .then((problem) => {
      if (problem !== '') console.error(`[app] could not open ${logsDir}: ${problem}`)
    })
    .catch((err: unknown) => {
      console.error(`[app] could not open ${logsDir}: ${message(err)}`)
    })
}

/** An error's message, for a log line. Never carries a secret: these errors are built from config. */
function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

const rendererIndexPath = join(__dirname, '../renderer/index.html')
// The dev server URL is only honoured in unpackaged runs.
const rendererDevUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL
const navigationOptions = { devUrl: rendererDevUrl, rendererIndexPath }

/** Chromium net error for a load that was aborted (e.g. superseded by another navigation). */
const ERR_ABORTED = -3

/**
 * The PNG app icon (BRAND-4), or `undefined` if it is missing from this build. Resolved once, in
 * `applyBranding`, and reused by every window.
 */
let appIcon: string | undefined

function resolveAppIcon(): string | undefined {
  const path = appIconPath({
    isPackaged: app.isPackaged,
    mainDir: __dirname,
    resourcesPath: process.resourcesPath,
  })
  if (existsSync(path)) return path
  console.warn(`[branding] App icon not found at ${path}; using Electron's.`)
  return undefined
}

/**
 * BRAND-2/3: OverWatch's own menu instead of Electron's default, and the About panel (name and
 * version, no copyright). Called once, at `ready`, before the window opens.
 */
function applyBranding(): void {
  const isMac = process.platform === 'darwin'
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      buildAppMenuTemplate({
        isMac,
        isPackaged: app.isPackaged,
        appName: APP_NAME,
        onShowLogFiles: showLogFiles,
      }),
    ),
  )
  // A packaged macOS app uses the bundle's .icns everywhere, so the PNG is not shipped there
  // (electron-builder.yml copies it for Windows only) and looking for it would only log a warning.
  appIcon = isMac && app.isPackaged ? undefined : resolveAppIcon()
  const icon = appIcon
  app.setAboutPanelOptions({
    applicationName: APP_NAME,
    applicationVersion: app.getVersion(),
    // macOS shows `version` in brackets after the version as the build number. Unpackaged that is
    // Electron's own CFBundleVersion (e.g. "45.3.1"), which reads like a second app version; empty
    // leaves just "Version 1.0.0".
    version: '',
    // BRAND-3: no copyright line. Explicitly empty, because macOS otherwise falls back to the
    // bundle's NSHumanReadableCopyright, which electron-builder fills in by default.
    copyright: '',
    // Windows/Linux only; macOS takes the bundle's icon.
    ...(icon === undefined || isMac ? {} : { iconPath: icon }),
  })
  // A packaged macOS app shows the bundle's .icns; an unpackaged run would show Electron's.
  if (isMac && !app.isPackaged && icon !== undefined) app.dock?.setIcon(icon)
}

/** P7.1, WIN-1: `<userData>/window-state.json`, the window's last normal size, place and state. */
function windowStatePath(): string {
  return join(app.getPath('userData'), WINDOW_STATE_FILE)
}

const logWindowState = (line: string): void => {
  console.info(`[window-state] ${line}`)
}

/**
 * P7.1, WIN-1: the last session's window state (src/main/windowState.ts), or null for a first run
 * or an unusable file. `bounds` is null when the saved place no longer fits on a connected display:
 * the window then keeps the default size, which Electron centres, but the maximized / full-screen
 * flags still apply. A perf run always gets null: its summary records the window size, and runs
 * must compare.
 */
function restoredWindowState(): {
  bounds: WindowState['bounds'] | null
  maximized: boolean
  fullScreen: boolean
} | null {
  if (perfConfig !== null) return null
  const saved = readSavedWindowState(() => readFileSync(windowStatePath(), 'utf8'), logWindowState)
  if (saved === null) return null
  const fitted = fitBoundsToDisplays(saved.bounds, screen.getAllDisplays())
  if (fitted === null) {
    logWindowState('the saved place is not on a connected display; using the default size')
  }
  return { bounds: fitted, maximized: saved.maximized, fullScreen: saved.fullScreen }
}

/** The dev server's URL with `query` added (or as it is, for none). */
function withQuery(url: string, query: Readonly<Record<string, string>> | null): string {
  if (query === null) return url
  const out = new URL(url)
  for (const [key, value] of Object.entries(query)) out.searchParams.set(key, value)
  return out.toString()
}

function createWindow(): void {
  const icon = process.platform === 'darwin' ? undefined : appIcon
  const win = new BrowserWindow({
    // P7.1: always the default here; restored bounds are applied with `setBounds` below.
    ...DEFAULT_WINDOW_SIZE,
    minWidth: 640,
    minHeight: 400,
    show: false,
    backgroundColor: '#0b0d10',
    title: APP_NAME,
    // Windows/Linux window and taskbar icon (BRAND-4); macOS uses the app's own.
    ...(icon === undefined ? {} : { icon }),
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  })
  mainWindow = win
  // P7.1: the last session's size and place, applied after construction and before the window is
  // shown (`show: false`): constructor bounds can be scaled by the primary display's factor on
  // Windows with mixed DPI, `setBounds` is not. Then save the normal bounds and the maximized /
  // full-screen flags (WIN-1) as they change, and once more on close — not during a perf run, which
  // must not change the next launch. The tracker is told what was restored, so the events that
  // `setBounds`, `maximize()` and `setFullScreen()` fire write nothing unless the window ended up
  // somewhere else.
  const saved = restoredWindowState()
  if (saved?.bounds != null) win.setBounds(saved.bounds)
  // WIN-3: "Launch in full screen" or `--fullscreen` (src/main/launchFullScreen.ts). Full screen
  // over the restored bounds and maximized flag, so leaving it goes back to the last normal size and
  // place. The tracker below is still told what was *restored*, so the `enter-full-screen` this
  // causes is saved like any other change of state.
  const launchFull = launchFullScreenApplies({
    setting: core.services()?.current.ui.launchFullScreen ?? false,
    cliSwitch: fullScreenSwitch,
    perfRun: perfConfig !== null,
    firstWindow: !windowCreated,
  })
  windowCreated = true
  if (perfConfig === null) {
    const path = windowStatePath()
    trackWindowState({
      window: win,
      write: (text) => {
        writeFileAtomicSync(path, text)
      },
      log: logWindowState,
      // Bounds that did not fit are the default size Electron centred: what the window has now.
      restored:
        saved === null
          ? null
          : {
              bounds: saved.bounds ?? win.getNormalBounds(),
              maximized: saved.maximized,
              fullScreen: saved.fullScreen,
            },
    })
  }

  // WIN-1: maximized before the first `show()`, so Windows and Linux draw the first frame
  // maximized (`maximize()` also shows a hidden window, but without focus; `show()` focuses). Full
  // screen once the window is visible: macOS native full screen animates from a window on screen
  // and ignores a hidden one. Both flags set: full screen over a maximized window, so leaving full
  // screen returns to maximized. One helper that runs once, for both paths that show the window.
  const showRestored = createShowRestored(
    win,
    launchFull ? { maximized: saved?.maximized ?? false, fullScreen: true } : saved,
  )
  win.once('ready-to-show', showRestored)
  // WIN-2: the renderer's full-screen button follows the window, whoever changed it (the button,
  // View → Toggle Full Screen, the OS's own control), and hears the current state once per
  // completed load (below), so it is right after a reload too.
  win.on('enter-full-screen', () => {
    sendToRenderer(IPC_EVENTS.windowState.channel, { fullScreen: true })
  })
  win.on('leave-full-screen', () => {
    sendToRenderer(IPC_EVENTS.windowState.channel, { fullScreen: false })
  })
  // The go2rtc runtime is not part of `AppState` (SPEC §6.1), so a renderer that mounts after the
  // sidecar came up would never hear about it: `onRuntimeChange` had already fired, and the next
  // push may be hours away. One push per completed load — including a reload — is what makes the
  // `streamRuntime` event complete. Sent even when go2rtc is down (as `down`), so the player knows
  // the difference between "no gateway" and "no news yet".
  win.webContents.on('did-finish-load', () => {
    sendToRenderer(IPC_EVENTS.streamRuntime.channel, core.streamRuntime())
    sendToRenderer(IPC_EVENTS.windowState.channel, { fullScreen: win.isFullScreen() })
  })
  // If the renderer fails to load, ready-to-show may never fire: show the window anyway.
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    if (errorCode === ERR_ABORTED) return
    console.error(`Renderer failed to load ${validatedURL}: ${errorDescription}`, errorCode)
    if (!win.isDestroyed() && !win.isVisible()) showRestored()
  })
  // The page is gone: it reloaded, its process crashed, or the window closed. A renderer in any of
  // those states never gets to say "stop", so everything it had asked for ends here:
  //
  //  - DOOR-6: the door-state monitor runs only while the Live screen says it is watching
  //    (`watchDoors`), and P5.6's Doors screen flag (`watchDoorsScreen`) keeps it running too, with
  //    a request per door for the lock rules. Both are cleared, and with them the polling and the
  //    notifications socket; the renderer mounts whichever screen it lands on and says so again.
  //  - NFR-8 (P6.2): the display-sleep blocker. The new page says `setViewVisible(true)` again
  //    once it shows a View.
  //
  // A same-document navigation (a hash or history change) keeps the page, so it is not one of
  // these (it is `did-navigate-in-page`).
  const pageGone = (reason: string): void => {
    if (mainWindow !== win) return
    core.connection()?.watchDoors(false)
    core.connection()?.watchDoorsScreen(false)
    power?.release(reason)
  }
  // `did-navigate`, not `did-start-navigation`: only a navigation that committed has replaced the
  // page. One that was started and cancelled (a reload the user backed out of at the unsaved-
  // changes prompt, a download) leaves the Live screen mounted, still watching and still shown.
  win.webContents.on('did-navigate', () => {
    pageGone('the page reloaded')
  })
  win.webContents.on('render-process-gone', () => {
    pageGone('the renderer process is gone')
  })
  // P6.3: the renderer's warnings and errors go to the app log (redacted like every line). Info and
  // debug stay in DevTools: the renderer logs per stream and would drown the file.
  win.webContents.on('console-message', (event) => {
    if (event.level !== 'warning' && event.level !== 'error') return
    const where = event.sourceId === '' ? '' : ` (${event.sourceId}:${String(event.lineNumber)})`
    const line = `[renderer] ${event.message.trim()}${where}`
    if (event.level === 'error') console.error(line)
    else console.warn(line)
  })
  win.on('closed', () => {
    pageGone('the window closed')
    if (mainWindow === win) mainWindow = null
  })
  // The renderer cancels an unload while the View editor has unsaved changes (VIEW-3,
  // `blockUnload`). Electron shows no prompt for that on its own, so ask here; "Leave" lets the
  // close or reload go ahead.
  win.webContents.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question',
      buttons: ['Leave', 'Stay'],
      defaultId: 1,
      cancelId: 1,
      title: 'Unsaved changes',
      message: 'You have unsaved changes to a View. Leave and discard them?',
    })
    if (choice === 0) event.preventDefault()
  })

  // A perf run marks the URL (`PERF_RUN_QUERY_PARAM`), so the renderer never opens it in a focus
  // mode remembered from an ordinary session (VIEW-4): the harness clicks the header's "Live".
  // A reload keeps the query. WIN-3: a launch in full screen asks for focus mode the same way
  // (`LAUNCH_FOCUS_QUERY_PARAM`); the renderer drops that one from its URL as it reads it, so it
  // applies to the first load only. Never both: `launchFull` is false in a perf run.
  const query =
    perfConfig !== null
      ? { [PERF_RUN_QUERY_PARAM]: '1' }
      : launchFull
        ? { [LAUNCH_FOCUS_QUERY_PARAM]: '1' }
        : null
  const load = rendererDevUrl
    ? win.loadURL(withQuery(rendererDevUrl, query))
    : win.loadFile(rendererIndexPath, query === null ? {} : { query })
  load.catch((err: unknown) => {
    console.error('Failed to load renderer:', err)
  })
}

/** P2.5: hands the perf run the window and the few services it drives (see src/main/perf/). */
function startPerf(config: NonNullable<typeof perfConfig>): void {
  const manager = core.connection()
  const win = mainWindow
  if (manager === null || win === null) {
    console.error('[perf] the app services did not start, so there is nothing to measure')
    app.quit()
    return
  }
  startPerfRun({
    config,
    window: win,
    connect: () => manager.connect(),
    cameras: () => manager.cachedCameras(),
    setPerfView: (view) => {
      perfView = view
    },
    go2rtcPid: () => core.go2rtc()?.pid() ?? null,
    stopStreaming: async () => {
      core.streams()?.shutdown()
      await core.go2rtc()?.stop()
    },
  })
}

// SPEC §5.3: never answer an auth challenge — from go2rtc or from anything else — with a prompt or
// with credentials. Without this, a request that reaches the loopback port *without* the injected
// header (a stale filter, a restart in flight, a renderer-built URL) turns go2rtc's 401 into a
// Basic-auth dialog in front of the user's video wall, and a password typed into it would be sent
// to whatever holds that port. `preventDefault()` plus an empty `callback()` cancels the request
// instead, which is the honest outcome: the player sees it fail and re-asks `ensureStream`.
app.on('login', (event, _webContents, _details, _authInfo, callback) => {
  event.preventDefault()
  callback()
})

// P6.3: a renderer or helper process that died, with why. A clean exit (a helper winding down at
// quit) is an INFO line; anything else is an error worth finding in the log afterwards.
app.on('render-process-gone', (_event, _contents, details) => {
  const line = `[app] renderer process gone: ${details.reason}, exit code ${String(details.exitCode)}`
  if (details.reason === 'clean-exit') console.info(line)
  else console.error(line)
})
app.on('child-process-gone', (_event, details) => {
  const name = details.name ?? details.serviceName ?? details.type
  const line =
    `[app] ${details.type} process gone (${name}): ${details.reason}, ` +
    `exit code ${String(details.exitCode)}`
  if (details.reason === 'clean-exit') console.info(line)
  else console.error(line)
})

// Security baseline for every web contents the app creates.
app.on('web-contents-created', (_event, contents) => {
  // No new windows and no external links: the app has none, so deny everything.
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  // No navigation away from the app (also covers drag-and-drop of files/links onto the window).
  contents.on('will-navigate', (event, url) => {
    if (!isAppUrl(url, navigationOptions)) event.preventDefault()
  })
  contents.on('will-redirect', (event, url) => {
    if (!isAppUrl(url, navigationOptions)) event.preventDefault()
  })
  // No <webview> tags.
  contents.on('will-attach-webview', (event) => {
    event.preventDefault()
  })
})

if (!gotTheLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    // On macOS the app can stay alive with no window; open a fresh one. Not while the launch is
    // still starting its services: that path opens the window itself once they are ready, so it is
    // the launch window and reads "Launch in full screen" (WIN-3) from the loaded config.
    if (!mainWindow) {
      if (app.isReady() && launchSettled) createWindow()
      return
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  app
    .whenReady()
    .then(async () => {
      // A branding failure (menu, About panel, Dock icon) is cosmetic: log it and open the window.
      try {
        applyBranding()
      } catch (err: unknown) {
        console.error('[branding] Failed to apply:', err)
      }
      // Before the window, so a recovered config or an unavailable keystore is reported at launch.
      // A failed service start is logged by the core and does not reject.
      await core.start()
      // P6.2, before the IPC router so `setViewVisible` finds it. Recovery stays wired during a perf
      // run too: it only cuts backoffs short, and a run that sleeps or loses its network has failed
      // its measurement either way; the harness's own blocker is untouched.
      try {
        power = createPower({
          blocker: powerSaveBlocker,
          monitor: powerMonitor,
          recover: (reason) => {
            core.recover(reason)
          },
          log: (line) => {
            console.log(`[power] ${line}`)
          },
        })
      } catch (err: unknown) {
        console.error('[power] Failed to start:', err)
      }
      // Registered even when startup failed, so a call answers `not-ready` with a kind the UI can
      // branch on instead of arriving as a rejected `invoke` with no handler at all.
      disposeIpcHandlers = registerIpcHandlers(
        ipcMain,
        createIpcRouter({
          getServices: () => core.services(),
          getManager: () => core.connection(),
          getRegistry: () => core.streams(),
          getPower: () => power,
          getWindow: () => (mainWindow === null || mainWindow.isDestroyed() ? null : mainWindow),
          appVersion: () => app.getVersion(),
          ...(perfConfig === null
            ? {}
            : {
                settingsView: (s) =>
                  withPerfView(withPerfGridQuality(s, perfConfig.quality), perfView),
                // The renderer is shown only `[perf]` once the perf View is set, so a View write
                // from it would store that list over the user's Views. Refuse them for the run.
                viewWritesBlocked: () =>
                  perfView === null ? null : 'Views cannot be changed during a perf run.',
                // QUAL-1: the renderer is shown the run's grid quality as the default from the start,
                // so a Settings save would persist it as the user's own. Refused for the whole run.
                streamsWritesBlocked: () =>
                  'Stream quality defaults cannot be changed during a perf run.',
                // MODE-1/4: a switch would tear down the Protect streams the run is measuring and
                // persist a mode the user did not choose. Refused for the whole run.
                modeWritesBlocked: () => 'The app mode cannot be changed during a perf run.',
              }),
        }),
      )
      // A `second-instance` during the await above waits for this (`launchSettled`), so the window
      // is normally opened here; the check still stops a second one, which would be orphaned (only
      // the last is tracked as mainWindow).
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
      launchSettled = true
      if (perfConfig !== null) startPerf(perfConfig)
      // CON-4's launch exception: reconnect a console that worked last session, unless the user has
      // since cleared or replaced the key or moved the endpoint (the manager checks the flag, the
      // key and the pin, and sends nothing otherwise). After the router and the window, so the
      // renderer's `getState` is answered meanwhile. Its pushes need no ordering: one sent before the
      // page has loaded is dropped by `sendToRenderer` and the load's `getState` reads the newer
      // status and inventory instead, and the renderer subscribes before it loads (appStore), so
      // nothing after that is missed. Never during a perf run: the harness connects by itself
      // (SPEC §5.4). Not awaited, and it never rejects — a failure shows as a normal connection
      // error in the status.
      // MODE-4: never in RTSP streams mode, which makes no Protect call at all (the manager checks
      // the mode too; this keeps the intent visible where the launch happens).
      if (perfConfig === null && core.services()?.current.mode !== 'rtsp') {
        void core.connection()?.connectOnLaunch()
      }
      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow()
      })
    })
    .catch((err: unknown) => {
      console.error('App failed to start:', err)
      app.quit()
    })

  app.on('window-all-closed', () => {
    // During a perf run the harness quits by itself once its results are written (perfMode.ts).
    if (perfConfig !== null) return
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('will-quit', () => {
    disposeIpcHandlers?.()
    disposeIpcHandlers = null
    // First: no recover may start anything while the rest shuts down, and the blocker goes now.
    power?.dispose()
    power = null
    core.shutdown()
    // Last (P6.3): release the app log's file descriptor. A shutdown failure logged after this
    // (the two stops `core.shutdown()` does not await) reopens it for that line.
    appLog?.close()
  })
}
