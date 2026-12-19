// App entry: window creation, single-instance lock, lifecycle, and the one place where the
// main-process services are assembled from their parts (config, secrets, TLS pins, the shared
// Protect request throttle and the two API clients).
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
import {
  IPC_EVENTS,
  LAUNCH_FOCUS_QUERY_PARAM,
  PERF_RUN_QUERY_PARAM,
  type Recover,
  type RecoverReason,
} from '@shared/ipc'
import type { View } from '@shared/models'
import { STREAM_RUNTIME_DOWN, type StreamRuntime } from '@shared/streams'
import { buildAppMenuTemplate } from './appMenu'
import { isRtspMode } from './appMode'
import { APP_NAME, appIconPath, userDataOverride } from './branding'
import { createAccessClient, type AccessClient } from './access/client'
import type { DoorNotificationHandlers, DoorNotificationsHandle } from './access/doorStateMonitor'
import { accessNotificationsUrl, createAccessNotifications } from './access/notifications'
import { createUnlockLog } from './access/unlockLog'
import { withDefaultViewsApplied } from './config/modeViews'
import { createConfigStore, type ConfigStore } from './config/store'
import { type Config } from './config/schema'
import { createConnectionManager, type ConnectionManager } from './connection'
import { accessEndpoint, protectEndpoint } from './console/endpoints'
import { createIpcRouter, registerIpcHandlers } from './ipc/handlers'
import { basicHeaderSecrets } from './log/redact'
import { createAppLogger, teeConsole } from './logger'
import { FULL_SCREEN_SWITCH, launchFullScreenApplies } from './launchFullScreen'
import { isAppUrl } from './navigation'
import { createRateLimiter, type RateLimiter } from './net/rateLimiter'
import { startPerfRun } from './perf/perfMode'
import { parsePerfEnv, withPerfGridQuality, withPerfView } from './perf/perfStats'
import { writeFileAtomicSync } from './fs/atomic'
import { createPower, type Power } from './power'
import { createProtectClient, type ProtectClient } from './protect/client'
import {
  createSecretsStore,
  safeStorageCrypto,
  type Secrets,
  type SecretsStore,
} from './secrets/secrets'
import {
  applyPasswordStoreSwitch,
  describePasswordStoreSwitch,
  prepareLinuxKeystore,
} from './secrets/linuxKeystore'
import {
  createGo2rtcManager,
  go2rtcBinaryPath,
  type Go2rtcManager,
  type Go2rtcRuntime,
} from './streams/go2rtcManager'
import { createStreamRegistry, type StreamRegistry } from './streams/registry'
import { createConfigPinStore, createPinPersistence } from './tls/configPinStore'
import { createPinRegistry, type PinRegistry } from './tls/pinning'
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

/**
 * The main-process services (`Services`, below), created once at startup by `startServices`.
 * Declared up here, before the app log, because the log's secrets provider reads their
 * credentials on every line, including the first ones (P6.3).
 */
let services: Services | null = null

/**
 * The go2rtc sidecar (P2.1). `null` if startup failed, and the sidecar is **not** running just
 * because this exists: go2rtc starts lazily, on the first `ensureStream` (see `buildStreaming`).
 * Up here for the same reason as `services`: the log redacts its per-launch credential.
 */
let go2rtc: Go2rtcManager | null = null

// The single-instance lock is taken here, as soon as `userData` is final (the lock lives there)
// and before the app log opens: a second launch must not write to, or rotate, the running
// instance's log. It only quits (below, where `gotTheLock` is checked).
const gotTheLock = app.requestSingleInstanceLock()

// P6.3 (NFR-9): the rotating app log, `<userData>/logs/app.log`, as early as `userData` is final
// and only in the instance holding the lock. From here on every console call in main is written
// there and to the terminal, **redacted** in both (src/main/logger.ts, src/main/log/redact.ts).
// The only line before this point is the ELECTRON_RUN_AS_NODE refusal above, which exits at once
// and goes to the terminal only; a second instance logs to the terminal only.
const logsDir = join(app.getPath('userData'), 'logs')
/** The console as it was before the tee: the log's own failures are reported through it. */
const rawConsoleError = console.error.bind(console)
const appLog = gotTheLock
  ? createAppLogger({ dir: logsDir, secrets: liveLogSecrets, reportError: rawConsoleError })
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

// P2.5 perf harness (`npm run perf`): on only with VP_PERF_QUALITY set in an unpackaged build. It
// overrides the grid quality and the Views the renderer is shown (in memory, never saved) and
// drives the window from `startPerfRun` below; see src/main/perf/.
const perfEnv = parsePerfEnv(process.env, app.isPackaged)
if (perfEnv.kind === 'invalid') {
  console.error(`[perf] ${perfEnv.problem}`)
  process.exit(2)
}
if (perfEnv.kind === 'ignored') console.warn(`[perf] ${perfEnv.reason}`)
const perfConfig = perfEnv.kind === 'on' ? perfEnv.config : null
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

/**
 * The main-process services, created once at startup. The typed IPC handlers (P1.5) hand the
 * renderer a trimmed view of this and nothing more: `secrets`, `credentials` and the clients never
 * cross the contextBridge (CON-2, NFR-9) — the renderer gets trimmed models, booleans saying
 * whether a credential is stored, and loopback go2rtc names (P2.2) instead.
 */
export interface Services {
  readonly config: ConfigStore
  readonly secrets: SecretsStore
  /**
   * True only on Linux when no keyring was found and the secrets are kept with Electron's built-in
   * key instead (user decision, F1.0.3-4; secrets/linuxKeystore.ts). Settings warns about it.
   */
  readonly keystorePlainText: boolean
  /** The config as loaded (or defaults). The connection manager replaces it on a console change. */
  current: Config
  /**
   * The decrypted secrets, held in memory because the API clients read them **synchronously** on
   * every request. The `setSecret`/`clearSecret` handlers update these together with `secrets.set()`.
   * Never logged, never sent to the renderer (CON-2, R5).
   */
  readonly credentials: Secrets
  /** TOFU certificate pins (CON-3), stored in the two `console` fingerprint fields of SPEC §6. */
  readonly pins: PinRegistry
  /** One throttle for every Protect call, REST and WebSocket, because R9's budget is per key. */
  readonly limiter: RateLimiter
  /**
   * A Protect client for the console **as configured right now**, built on first use and rebuilt
   * when the address changes. Throws a `ConsoleEndpointError` while no host is set (CON-1) and a
   * `PinRequiredError` on the first request to an unpinned console (CON-3) — both of which are
   * Settings' business to resolve (P1.6), not this module's.
   */
  protect(): ProtectClient
  /** The same for the Access developer API. It makes no call at all while Access is off (DOOR-0). */
  access(): AccessClient
}

/** The services, or `null` before `startServices()` has finished. */
export function getServices(): Services | null {
  return services
}

/** CON-5/CAM-1/2: the connection status and the camera inventory. `null` if startup failed. */
let connection: ConnectionManager | null = null

/** Removes every IPC handler again; set once the router is bound to `ipcMain`. */
let disposeIpcHandlers: (() => void) | null = null

/** The stream registry (P2.2), next to `go2rtc` (declared above the app log). */
let streams: StreamRegistry | null = null

/**
 * P6.2: the display-sleep blocker (NFR-8) and the wake / network-change triggers (NFR-7). Built
 * once the app is ready (`powerMonitor` may not be used before), whether or not the services
 * started: keeping the display awake does not need a console.
 */
let power: Power | null = null

/**
 * NFR-7: the machine woke or its network changed (`src/main/power.ts`, coalesced there). Everything
 * that waits out a backoff is told to stop waiting:
 *
 *  - the connection manager: both Protect feeds reconnect now (each still takes a rate-limit permit,
 *    R9) and a running door-state monitor reads at once and reconnects its socket — read-only, never
 *    a door action (DOOR-3/4);
 *  - go2rtc, **only if it gave up** (`failed`, after its restart budget ran out — easily done while
 *    the machine slept). Otherwise nothing: its own 5 s health poll restarts a runtime that died,
 *    and it serves loopback only, so a network change does not touch it. The renderer's
 *    `ensureStream` would also restart a `failed` one, but only once a player asks, and every
 *    player is about to (next point): starting it here saves that round.
 *  - the renderer (`IPC_EVENTS.recover`): each player forgets its backoff and retries now. A hint
 *    only; `sendToRenderer` drops it while there is no window.
 */
function recoverAll(reason: RecoverReason): void {
  // Each step guarded on its own: one that throws must not cost the others, least of all the
  // renderer's push (its players are what the user is looking at).
  try {
    connection?.recover(reason)
  } catch (err: unknown) {
    console.error(`[connection] recover after ${reason} failed: ${message(err)}`)
  }
  try {
    const sidecar = go2rtc
    if (sidecar?.state() === 'failed') {
      void sidecar.start().catch((err: unknown) => {
        console.error(`[go2rtc] restart after ${reason} failed: ${message(err)}`)
      })
    }
  } catch (err: unknown) {
    console.error(`[go2rtc] restart after ${reason} failed: ${message(err)}`)
  }
  try {
    const payload: Recover = { reason }
    sendToRenderer(IPC_EVENTS.recover.channel, payload)
  } catch (err: unknown) {
    console.error(`[power] could not tell the renderer to recover: ${message(err)}`)
  }
}

/**
 * The event sink the connection manager pushes through. Only the main window and only while it
 * exists: `webContents.send` on a destroyed window throws, and the app has exactly one window, so
 * an event with nowhere to go is simply dropped — the renderer asks for `getState` at mount.
 */
function sendToRenderer(channel: string, payload: unknown): void {
  // QUAL-8's "refresh on camera changes", hooked here rather than in `connection.ts`: the
  // inventory event is *already* the signal — it is sent after every connect, reconnect and
  // add/remove (CAM-2) — and this sink is the one place that sees it, so the registry learns about
  // a re-read without the connection manager having to know that streams exist at all. Dropping a
  // cached URL interrupts nothing (see `StreamRegistry.invalidate`), so doing it on every inventory
  // event rather than diffing the list costs at most one GET per camera/quality next time.
  if (channel === IPC_EVENTS.cameras.channel) streams?.invalidate()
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
      const header = go2rtc?.authHeader() ?? null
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

/** `IPC_EVENTS.streamRuntime`'s payload for a runtime (SPEC §6.1). */
function streamRuntimePayload(runtime: Go2rtcRuntime | null): StreamRuntime {
  return runtime === null
    ? STREAM_RUNTIME_DOWN
    : { state: 'up', port: runtime.port, epoch: runtime.epoch }
}

/**
 * Loads config, opens the secrets store and assembles everything that talks to the console: the
 * pin registry over the config's two fingerprint fields (CON-3), the shared request throttle (R9)
 * and the two API clients. This is the only place that touches Electron's `app` and `safeStorage`:
 * every module below takes its directory, crypto, endpoint, credentials and dispatcher as
 * parameters, which is what keeps them unit-testable in plain Node (see their headers).
 *
 * **Nothing here connects.** Resolving an address and reading a pin are offline; the first request
 * happens when the user asks for one (CON-4, P1.6).
 *
 * Nothing here is fatal. A corrupt config has already been moved aside and replaced with defaults
 * by the store, and an unavailable keystore only means the user cannot save a key yet — in both
 * cases the app must still start so they can see and fix it in Settings (P1.6).
 */
async function startServices(): Promise<void> {
  const dir = app.getPath('userData')
  const config = createConfigStore({ dir })
  // Linux only, before the store is first used: with `basic_text` (always, unless the user chose
  // another store), store the secrets with Electron's built-in key and say so in Settings (user
  // decision, F1.0.3-4). A no-op that touches no Linux API on macOS and Windows, where CON-2's
  // no-plaintext rule is unchanged.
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
  const secrets = createSecretsStore({ dir, crypto: safeStorageCrypto(safeStorage) })

  const loaded = await config.load()
  if (loaded.source === 'recovered') {
    // config.json holds no secrets (CON-2), so this text is safe to log as is.
    console.error(`[config] ${loaded.recovery.problem}`)
  }

  // The live config and the decrypted secrets. Everything below closes over these rather than
  // taking a copy, so editing the address or the key in Settings (P1.6) reaches the clients without
  // anything being rebuilt by hand.
  // VIEW-9: each mode opens on its default View, if it has one that exists. Once per process, here,
  // before the renderer can read the state, so a page reload keeps the View the user switched to.
  // Stored as the last View too, so clearing the default later reopens the View this session
  // showed, not the one before it. A failed write only costs that; a perf run writes nothing.
  let current = withDefaultViewsApplied(loaded.config)
  if (current !== loaded.config && perfConfig === null) {
    await config.update(withDefaultViewsApplied).catch((err: unknown) => {
      console.error('[config] Could not store the default View as the last View:', err)
    })
  }
  const credentials: Secrets = {}
  // `current` as a property, for the helpers that replace it (the pin store's writer).
  const live = {
    get current() {
      return current
    },
    set current(next: Config) {
      current = next
    },
  }

  const pins = createPinRegistry(
    createConfigPinStore({
      getConsole: () => current.console,
      // CON-3: the pin goes into `current` at once and is written through `config.update`, which
      // touches only the pin fields (see createPinPersistence).
      setConsole: createPinPersistence({
        live,
        store: config,
        onError: (err) => {
          console.error('[config] Could not save the accepted certificate pin:', err)
        },
      }),
    }),
  )

  // One limiter for both clients and, later, both subscriptions: the console's 10 requests per
  // second are counted per API key, and a WebSocket upgrade spends one too (SPEC §5.1, R9).
  const limiter = createRateLimiter()

  // The clients are cached per resolved base URL. Rebuilding on an address change matters because
  // the pinned Agent and the pin are both keyed by host:port.
  let protectCache: { baseUrl: string; client: ProtectClient } | null = null
  const protect = (): ProtectClient => {
    const endpoint = protectEndpoint(current.console)
    const cached = protectCache
    if (cached !== null && cached.baseUrl === endpoint.baseUrl) return cached.client
    const client = createProtectClient({
      endpoint,
      apiKey: () => credentials.protectApiKey ?? null,
      // Read per request, so re-accepting a certificate takes effect without a new client.
      dispatcher: () => pins.agentFor(endpoint.host, endpoint.port),
      limiter,
      log: (line) => {
        console.log(`[protect] ${line}`)
      },
    })
    protectCache = { baseUrl: endpoint.baseUrl, client }
    return client
  }

  let accessCache: { baseUrl: string; client: AccessClient } | null = null
  const access = (): AccessClient => {
    const endpoint = accessEndpoint(current.console)
    const cached = accessCache
    if (cached !== null && cached.baseUrl === endpoint.baseUrl) return cached.client
    const client = createAccessClient({
      endpoint,
      // DOOR-0, read per call: the feature is off by default and the switch is in Settings (P5.3).
      enabled: () => current.console.accessEnabled,
      token: () => credentials.accessToken ?? null,
      dispatcher: () => pins.agentFor(endpoint.host, endpoint.port),
      log: (line) => {
        console.log(`[access] ${line}`)
      },
    })
    accessCache = { baseUrl: endpoint.baseUrl, client }
    return client
  }

  // Published before anything that can fail below, so a write-back or keystore problem cannot
  // leave the app with no services for the rest of the session. `current` is an accessor pair over
  // the closure variable, so a later assignment is visible to the pin store and both clients.
  services = {
    config,
    secrets,
    keystorePlainText: linuxKeystore.plainText,
    get current() {
      return current
    },
    set current(next: Config) {
      current = next
    },
    credentials,
    pins,
    limiter,
    protect,
    access,
  }

  if (loaded.source === 'file' && loaded.migratedFrom !== null) {
    // Write the upgraded file back once, so every later launch loads it directly. Through `update`
    // like every other write, so it cannot race one that is already queued (VIEW-6).
    console.warn(`[config] migrated from schemaVersion ${String(loaded.migratedFrom)}`)
    await config.update((latest) => latest)
  }

  if (!secrets.isEncryptionAvailable()) {
    // CON-2 allows no plaintext fallback (the Linux `basic_text` exception has already made the
    // keystore available above, when it applies), so this is a real limitation, not a warning to
    // swallow.
    console.error(
      '[secrets] The OS keystore is unavailable, so the API key cannot be stored. ' +
        'Connecting will need the key re-entered every launch.',
    )
  } else {
    const stored = await secrets.read()
    if (stored.status === 'unreadable' || stored.status === 'io-error') {
      console.error(`[secrets] ${stored.problem}`)
    }
    // Into the existing object, not over it: the clients hold this reference.
    Object.assign(credentials, stored.secrets)
  }

  reportConnectionReadiness(current, pins, credentials)
}

/**
 * One offline line per endpoint saying whether the app *could* connect: it resolves the addresses
 * and reads the stored pins but **sends nothing**. Testing the connection is a deliberate user
 * action in Settings (CON-4, P1.6), and an app that silently reached for the console at every
 * launch would also spend rate-limit permits nobody asked for (R9).
 *
 * Nothing here can print a secret: the API key and token appear only as "stored" or "not stored".
 */
function reportConnectionReadiness(config: Config, pins: PinRegistry, credentials: Secrets): void {
  const describe = (
    label: string,
    resolve: () => { host: string; port: number; hostPort: string },
    credential: string | undefined,
    credentialName: string,
  ): void => {
    let endpoint: { host: string; port: number; hostPort: string }
    try {
      endpoint = resolve()
    } catch (err) {
      console.log(`[${label}] not configured yet: ${message(err)}`)
      return
    }
    let pinned: string
    try {
      pinned =
        pins.pinnedFingerprint(endpoint.host, endpoint.port) === null
          ? 'certificate not accepted yet'
          : 'certificate pinned'
    } catch (err) {
      // A stored pin that is not a fingerprint at all: the user has to re-accept it (CON-3).
      pinned = `certificate pin unusable (${message(err)})`
    }
    const held = credential === undefined ? 'not stored' : 'stored'
    console.log(`[${label}] ${endpoint.hostPort}: ${pinned}, ${credentialName} ${held}`)
  }

  describe('protect', () => protectEndpoint(config.console), credentials.protectApiKey, 'API key')
  if (!config.console.accessEnabled) {
    // DOOR-0: off by default, and while it is off the app makes no Access call at all.
    console.log('[access] disabled (DOOR-0)')
    return
  }
  describe('access', () => accessEndpoint(config.console), credentials.accessToken, 'token')
}

/**
 * DOOR-6 (P5.5): opens the Access notifications WebSocket for the door-state monitor, on the
 * endpoint configured **right now** and with the same token and pinned-dispatcher getters as the
 * Access REST client (read per upgrade, so an edited token or a re-accepted certificate reaches the
 * next reconnect). The connection manager calls this only when the monitor starts, so never while
 * Access is off (DOOR-0). `null` while the address does not resolve: the monitor then only polls.
 *
 * The socket reconnects by itself and stops for good on an auth or pin failure. Its failures are
 * logged here and never move the Access status (the same policy as the Protect events feed):
 * `GET /doors` polling is the source of truth and covers for it. The token is never logged.
 */
function openDoorNotifications(
  started: Services,
  handlers: DoorNotificationHandlers,
): DoorNotificationsHandle | null {
  let endpoint: ReturnType<typeof accessEndpoint>
  try {
    endpoint = accessEndpoint(started.current.console)
  } catch {
    return null
  }
  const socket = createAccessNotifications({
    url: accessNotificationsUrl(endpoint),
    token: () => started.credentials.accessToken ?? null,
    dispatcher: () => started.pins.agentFor(endpoint.host, endpoint.port),
    onNotification: (notification) => {
      handlers.onNotification(notification)
    },
    onStateChange: (state) => {
      handlers.onStateChange(state)
    },
    // No `onError`: the subscription already writes each failure to `log`, once.
    log: (line) => {
      console.log(`[access] ${line}`)
    },
  })
  socket.start()
  return {
    stop: () => {
      socket.stop()
    },
    // NFR-7 (P6.2): a wake or a network change cuts its backoff short (`ConnectionManager.recover`).
    reconnectNow: () => {
      socket.reconnectNow()
    },
  }
}

/**
 * P6.3: the secret values the app log redacts, read on every line so a key saved or cleared in
 * Settings is covered from the next line on: the Protect API key, the Access token, the stored RTSP
 * stream URLs and go2rtc's per-launch API credential (its Basic value, username and password).
 * `services` and `go2rtc` are declared above the logger, so this is safe to call from the first
 * line on.
 */
function liveLogSecrets(): string[] {
  const credentials = services?.credentials
  return [
    ...(credentials?.protectApiKey === undefined ? [] : [credentials.protectApiKey]),
    ...(credentials?.accessToken === undefined ? [] : [credentials.accessToken]),
    // RTSP-2: every stored stream URL as a value, on top of the redactor's RTSP(S) URL pattern
    // (NFR-9), so a URL is replaced even where it appears in a shape the pattern does not match.
    ...Object.values(credentials?.rtspUrls ?? {}).flatMap((urls) =>
      Object.values(urls).filter((url): url is string => typeof url === 'string' && url !== ''),
    ),
    ...basicHeaderSecrets(go2rtc?.authHeader() ?? null),
  ]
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

/**
 * The streaming half of main (P2.1/P2.2): the go2rtc sidecar and the stream registry, built next to
 * the connection manager and from the same live services.
 *
 * **Nothing is spawned here.** go2rtc starts lazily, on the first `ensureStream` (`registry.ts`), so
 * a user who only opens Settings never gets a sidecar — and the app never holds an upstream RTSPS
 * session nobody is watching. NFR-6 ("streams live within 5 s of launch") may later want a
 * *pre-start* as soon as a View is restored, i.e. `void go2rtc.start()` once P3's last-View restore
 * exists (P3/P6); it is deliberately not done now, because today there is no View to open and the
 * only thing a pre-start could do is spawn a process for nothing.
 */
function buildStreaming(started: Services, manager: ConnectionManager): void {
  /**
   * The pinned console host (CON-3, R4), read per call so a mid-session address change is picked
   * up. `null` while nothing is configured: `protectEndpoint` throws a `ConsoleEndpointError` then,
   * and "no host" is exactly what R4's check must see rather than an exception (CON-1).
   */
  const consoleHost = (): string | null => {
    try {
      return protectEndpoint(started.current.console).host
    } catch {
      return null
    }
  }

  const sidecar = createGo2rtcManager({
    // ARCHITECTURE §4: the generated config lives beside config.json, and holds RTSPS URLs, so the
    // manager writes it 0600 and deletes it as soon as go2rtc has read it (SPEC §5.3).
    configDir: app.getPath('userData'),
    binaryPath: go2rtcBinary,
    consoleHost,
    // RTSP-5: in RTSP mode a source is accepted only if the registry validated it from the
    // secrets. Late-bound: the registry is built just below, after the manager it uses.
    rtspMode: () => isRtspMode(started.current),
    rtspSource: (name) => streams?.rtspSource(name) ?? null,
    log: (line) => {
      // Already redacted by the manager: no credential and no source URL (CON-2, NFR-9).
      console.log(`[go2rtc] ${line}`)
    },
  })
  go2rtc = sidecar

  streams = createStreamRegistry({
    manager: sidecar,
    // Per call, not bound once: the client is rebuilt when the console address changes.
    protect: () => started.protect(),
    // CAM-1: `GET /v1/cameras` is the authority and the manager caches its last read.
    cameras: () => manager.cachedCameras(),
    consoleHost,
    // MODE-4: in RTSP streams mode `ensureStream` takes its RTSP branch and makes no Protect call
    // (RTSP-3). Read per call from the live config, like everything else here.
    protectMode: () => !isRtspMode(started.current),
    // RTSP-3/5: the configured streams and the decrypted URLs, both per call (the handlers update
    // them in place on every save and delete).
    rtspStreams: () => started.current.rtsp.streams,
    rtspUrls: () => started.credentials.rtspUrls,
    log: (line) => {
      console.log(`[streams] ${line}`)
    },
  })

  // The port changes on every (re)start, so both the header filter and the renderer follow the
  // runtime instead of remembering a port (P2.1, SPEC §5.3). The runtime is deliberately **not**
  // part of `AppState` (SPEC §6.1), which is why it is pushed.
  sidecar.onRuntimeChange((runtime) => {
    applyGo2rtcHeaderInjection(runtime)
    sendToRenderer(IPC_EVENTS.streamRuntime.channel, streamRuntimePayload(runtime))
  })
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
    setting: getServices()?.current.ui.launchFullScreen ?? false,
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
    sendToRenderer(
      IPC_EVENTS.streamRuntime.channel,
      streamRuntimePayload(go2rtc?.runtime() ?? null),
    )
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
    connection?.watchDoors(false)
    connection?.watchDoorsScreen(false)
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
  const manager = connection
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
    go2rtcPid: () => go2rtc?.pid() ?? null,
    stopStreaming: async () => {
      streams?.shutdown()
      await go2rtc?.stop()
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
      // A failure here must not stop the app: the user needs Settings to fix whatever it was.
      await startServices().catch((err: unknown) => {
        console.error('[services] Failed to start:', err)
      })
      // The connection manager and the IPC router, in that order. Creating the manager connects
      // nothing: it only derives its status from the config and the stored pins, which are offline
      // reads. The one launch-time connect is `connectOnLaunch()` below, and only for a console a
      // previous session connected to successfully (CON-4, R9).
      const started = getServices()
      if (started !== null) {
        connection = createConnectionManager({
          services: started,
          emit: sendToRenderer,
          log: (line) => {
            console.log(`[connection] ${line}`)
          },
          // DOOR-5: `<userData>/logs/unlock.log`, one JSON line per attempt. Its write failures go
          // to `console.error('[unlock-log] …')` and never change an unlock's answer.
          unlockLog: createUnlockLog({ dir: logsDir }),
          // DOOR-6: only ever called while the door-state monitor runs (Access on, token stored,
          // and the Live screen watching a linked door or the Doors screen open).
          openDoorNotifications: (handlers) => openDoorNotifications(started, handlers),
        })
        // P2.1/P2.2, after the connection manager because the registry reads its cached inventory.
        buildStreaming(started, connection)
      }
      // P6.2, before the IPC router so `setViewVisible` finds it. Recovery stays wired during a perf
      // run too: it only cuts backoffs short, and a run that sleeps or loses its network has failed
      // its measurement either way; the harness's own blocker is untouched.
      try {
        power = createPower({
          blocker: powerSaveBlocker,
          monitor: powerMonitor,
          recover: recoverAll,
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
          getServices,
          getManager: () => connection,
          getRegistry: () => streams,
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
      if (perfConfig === null && started?.current.mode !== 'rtsp') {
        void connection?.connectOnLaunch()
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
    const manager = connection
    connection = null
    const sidecar = go2rtc
    go2rtc = null
    // The registry only holds caches; the sidecar is a process, so it is the one that has to be
    // told. Same not-awaited, failure-logged pattern as the connection shutdown below, and for the
    // same reason: `will-quit` would have to be deferred with `preventDefault()` to await it, and
    // the manager SIGKILLs the child after its grace period anyway (P2.1).
    streams?.shutdown()
    streams = null
    void sidecar?.stop().catch((err: unknown) => {
      console.error('[go2rtc] Shutdown failed:', err)
    })
    // Not awaited: `will-quit` would have to be deferred with `preventDefault()` to do that, and
    // what is left to do — closing the devices socket and the pinned Agents — only matters while
    // the process lives. A failure is logged rather than allowed to hold up the quit.
    void manager?.shutdown().catch((err: unknown) => {
      console.error('[connection] Shutdown failed:', err)
    })
    // Last (P6.3): release the app log's file descriptor. A shutdown failure logged after this
    // (the two not-awaited stops above) reopens it for that line.
    appLog?.close()
  })
}
