// The main-process half of the IPC contract (P1.5): one handler per channel in `src/shared/ipc.ts`,
// assembled into a plain `Map` from channel to handler and only then bound to Electron.
//
// The split is deliberate. `createIpcRouter` is a pure function of its injected dependencies — no
// Electron, no window, no `app` — so every rule below is unit-testable by calling a handler with a
// payload, and `registerIpcHandlers` is the three-line adapter that hands the map to `ipcMain`.
//
// Four rules every handler keeps, in this order:
//
//  1. **Validate the request** with that channel's own schema (CLAUDE.md). The preload validates
//     too, but it is not a trust boundary main controls: a renderer that was compromised invokes
//     the channel directly.
//  2. **Answer `not-ready` before touching anything.** `startServices()` is allowed to fail — a
//     corrupt config or an unavailable keystore must still leave an app the user can look at — so
//     the handlers are registered unconditionally and say so, rather than being absent and turning
//     every call into a rejected `invoke` with no `kind` to branch on.
//  3. **Never throw** (rule 2 of the contract). The body is wrapped and converted by `toIpcError`,
//     so a failure arrives as a value with a safe message instead of main's stack.
//  4. **A mutation answers with the whole `AppState`** (rule 3 of the contract). Saving a host or
//     accepting a certificate changes the pin, what is resolvable and whether Access is on, so the
//     new truth is built in one place ({@link appState}) rather than patched by the renderer.
//
// **No secret crosses this file** (CON-2, NFR-9). `setSecret` writes one into the keystore and into
// main's in-memory credentials and answers with booleans; nothing reads a credential back out, and
// no message, log line or error carries one.
import {
  IPC,
  ipcFail,
  ipcOk,
  type AcceptCertInput,
  type AppState,
  type CertInfo,
  type EndpointName,
  type IpcSecretKey,
  type IpcResult,
  type PinCheck,
} from '@shared/ipc'
import {
  SettingsSchema,
  newRtspStreamId,
  type AppMode,
  type ConsoleConfig,
  type RtspStream,
  type Settings,
  type View,
} from '@shared/models'
import { rtspUrlsStored, validateRtspStreamName, type RtspStreamUrls } from '@shared/rtsp'
import { applyViewChange, VIEW_GONE_REASON, type ViewChange } from '@shared/viewChanges'
import type { z } from 'zod'
import { AppModeError, MODE_SWITCHED_MESSAGE, RTSP_MODE_MESSAGES, isRtspMode } from '../appMode'
import {
  activeViews,
  settingsForRenderer,
  viewsOf,
  withViewsOf,
  type ModeViews,
} from '../config/modeViews'
import type { Config } from '../config/schema'
import type { ConfigStore } from '../config/store'
import { ViewChangeError } from '../config/viewChangeError'
import { accessEndpoint, protectEndpoint, type ConsoleEndpoint } from '../console/endpoints'
import type { ConnectionManager, DoorCaller } from '../connection'
import type { Power } from '../power'
import { SecretsError, type Secrets, type SecretsStore } from '../secrets/secrets'
import { StreamRegistryError, type StreamRegistry } from '../streams/registry'
import {
  RTSP_STREAM_MESSAGES,
  RtspStreamError,
  hasRtspUrl,
  mergeRtspUrls,
  sameRtspUrls,
} from '../streams/rtspStreams'
import {
  fetchLeafCert,
  fingerprintsMatch,
  type LeafCertInfo,
  type PinCheckResult,
  type PinRegistry,
} from '../tls/pinning'
import { toIpcError } from './errors'

/**
 * One channel's handler: a payload in, a contract result out. It never rejects (rule 3). `caller` is
 * who asks, for the door calls only (DEV-5): OverWatch Server sets it, the desktop app never does.
 */
export type IpcHandler = (payload: unknown, caller?: DoorCaller) => Promise<IpcResult<unknown>>

/**
 * The slice of Electron's `ipcMain` this module uses. Declared structurally so nothing here imports
 * Electron at all, not even a type: `src/main/index.ts` passes the real `ipcMain`, which satisfies
 * this as is, and that call is where the two shapes are checked against each other.
 */
export interface IpcMainLike {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => Promise<unknown>): void
  removeHandler(channel: string): void
}

/**
 * The slice of the core's `Services` the handlers use directly. Everything to do with connecting, the
 * camera inventory and persisting the console block goes through the {@link ConnectionManager}
 * instead, which is why `config` and the clients are absent here.
 */
export interface IpcHandlerServices {
  readonly secrets: Pick<
    SecretsStore,
    'isEncryptionAvailable' | 'set' | 'clear' | 'setRtspUrls' | 'clearRtspStream'
  >
  /** Linux only: secrets are kept with Electron's built-in key, no keyring (F1.0.3-4, CON-2). */
  readonly keystorePlainText: boolean
  /**
   * The decrypted credentials the clients read synchronously. `setSecret`/`clearSecret` update this
   * **in place** together with the keystore, so an edited key is used by the next request without
   * anything being rebuilt (CON-1). The stream handlers do the same for `rtspUrls` (RTSP-2): the log
   * redactor and `appState`'s booleans read this very object.
   */
  readonly credentials: Secrets
  /**
   * Read per call: the manager replaces it when the console block is saved, and the View handlers
   * replace it when the View list is (VIEW-6). Writable for that reason.
   */
  current: Config
  /** Where the View handlers persist to. The same store the manager saves the console block with. */
  readonly config: Pick<ConfigStore, 'update'>
  readonly pins: Pick<PinRegistry, 'checkEndpoint' | 'pinnedFingerprint' | 'acceptPin' | 'repin'>
}

export interface IpcRouterDeps {
  /** `null` until `startServices()` has finished, or for ever if it failed (rule 2). */
  readonly getServices: () => IpcHandlerServices | null
  readonly getManager: () => ConnectionManager | null
  /**
   * The go2rtc stream registry (P2.2), in the same style as {@link IpcRouterDeps.getManager}:
   * `null` until `src/core/core.ts` has built the sidecar manager and the registry, or for ever
   * if `startServices()` failed. Only `ensureStream` reads it, so a missing registry answers
   * `not-ready` on that one channel instead of making every other call unavailable.
   */
  readonly getRegistry: () => StreamRegistry | null
  /**
   * The display-sleep blocker (P6.2, NFR-8), built in `src/main/index.ts` once the app is ready.
   * Optional so the handler tests that never touch it need not build one; absent or `null`, the
   * `setViewVisible` channel answers `not-ready` like any other dependency that is not up.
   */
  readonly getPower?: () => Pick<Power, 'setViewVisible'> | null
  /**
   * The main window (WIN-2), as the slice `setFullScreen` uses; `null` while there is none.
   * Optional like `getPower`: absent or `null`, `setFullScreen` answers `not-ready`.
   */
  readonly getWindow?: () => { setFullScreen(flag: boolean): void } | null
  /**
   * `app.getVersion()`, injected rather than imported: reading it from Electron here would make
   * this module — and so every handler test — need an Electron runtime.
   */
  readonly appVersion: () => string
  /**
   * Reads an endpoint's leaf certificate **without** consulting the stored pin. Defaults to
   * `fetchLeafCert`; injected so the certificate handlers can be tested without a TLS socket.
   */
  readonly readLeaf?: typeof fetchLeafCert
  /**
   * Rewrites the settings the renderer is *shown*, in memory only. The P2.5 perf harness uses it to
   * run the grid at the quality under test (`withPerfGridQuality`) without writing anything: the
   * stored config, `services.current`, is never touched by this hook. Absent in normal runs.
   */
  readonly settingsView?: (settings: Settings) => Settings
  /**
   * A reason View writes (`changeViews`, `setLastView`, `setDefaultView`) are refused right now, or
   * `null` to allow them. The perf harness sets it while its in-memory perf View is shown: the renderer then sees
   * only `[perf]`, so any View mutation it sends would persist that list over the user's Views.
   * Refused before anything is written. Absent in normal runs.
   */
  readonly viewWritesBlocked?: () => string | null
  /**
   * The same for the QUAL-1 defaults (`setStreams`). During a perf run the renderer is shown the
   * run's grid quality as `defaultGridQuality` (`settingsView`), so a Settings save would send that
   * value back and persist the harness's quality as the user's own. Absent in normal runs.
   */
  readonly streamsWritesBlocked?: () => string | null
  /**
   * The same for `vp:app/mode` (MODE-1/4). A perf run measures Protect streams with its own Views
   * and quality shown in memory; a mode switch would tear down the very streams it measures and
   * persist a mode the user did not choose. Absent in normal runs.
   */
  readonly modeWritesBlocked?: () => string | null
}

/** Everything a handler body may assume exists, having passed rule 2. */
interface Ready {
  readonly services: IpcHandlerServices
  readonly manager: ConnectionManager
}

const NOT_READY =
  'OverWatch is still starting up, or its services failed to start. Look at the application ' +
  'log and try again.'

/** First zod issue as one line, for a message the UI can show. Quotes no value. */
function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0]
  if (!issue) return 'validation failed'
  const path = issue.path.join('.')
  return path === '' ? issue.message : `${path}: ${issue.message}`
}

/**
 * Removes one credential from the in-memory set. Deleted, not blanked: `credentialStored` is "the
 * field is there", and an empty string would read as a stored credential that fails every request.
 * Written as a switch because the key is dynamic and a literal one keeps it exhaustive.
 */
function forget(credentials: Secrets, key: IpcSecretKey): void {
  switch (key) {
    case 'protectApiKey':
      delete credentials.protectApiKey
      break
    case 'accessToken':
      delete credentials.accessToken
      break
  }
}

/**
 * Stands in for the stored fingerprint in a `mismatch` the contract has no arm for: the pin in
 * `config.json` is not a fingerprint at all. `PinCheck` requires a string there, and this says what
 * happened in words rather than inventing a plausible-looking hex value.
 */
const UNUSABLE_STORED_PIN = '(the stored value is not a SHA-256 fingerprint)'

/**
 * Whether the stored pin can be compared at all. `pinnedFingerprint` **throws** for a stored value
 * that is not a fingerprint, so this is also the one way to tell that state apart from "nothing
 * pinned yet" without reading an error message.
 */
function storedPinIsUsable(pins: IpcHandlerServices['pins'], endpoint: ConsoleEndpoint): boolean {
  try {
    pins.pinnedFingerprint(endpoint.host, endpoint.port)
    return true
  } catch {
    return false
  }
}

/** The endpoint a channel's `EndpointName` means. Throws `ConsoleEndpointError` (CON-1). */
function endpointFor(which: EndpointName, services: IpcHandlerServices): ConsoleEndpoint {
  const consoleConfig = services.current.console
  return which === 'protect' ? protectEndpoint(consoleConfig) : accessEndpoint(consoleConfig)
}

/** `LeafCertInfo` trimmed to what the CON-3 dialog shows: no DER, no key, no extensions. */
function toCertInfo(cert: LeafCertInfo): CertInfo {
  return {
    hostPort: cert.hostPort,
    fingerprint256: cert.fingerprint256,
    subjectCommonName: cert.subjectCommonName,
    issuerCommonName: cert.issuerCommonName,
    validFrom: cert.validFrom,
    validTo: cert.validTo,
    selfSigned: cert.selfSigned,
  }
}

/** The registry's three states as the contract's three (the shapes differ only in `endpoint`). */
function toPinCheck(result: PinCheckResult): PinCheck {
  switch (result.state) {
    case 'no-pin':
      return { state: 'no-pin', cert: toCertInfo(result.cert) }
    case 'match':
      return {
        state: 'match',
        cert: toCertInfo(result.cert),
        fingerprint256: result.fingerprint256,
      }
    case 'mismatch':
      return {
        state: 'mismatch',
        cert: toCertInfo(result.cert),
        expected: result.expected,
        actual: result.actual,
        message: result.message,
      }
  }
}

/**
 * Everything the renderer needs to draw itself (contract rule 3), built from the live services so
 * that `settings` and the connection status can never disagree.
 *
 * `SettingsSchema.parse` is what drops the `schemaVersion` envelope: zod strips unknown keys, so the
 * storage detail cannot reach the UI and the reply is a copy rather than main's own object.
 * `settingsForRenderer` then puts the **active mode's** Views under `views` / `lastViewId` and sends
 * the `rtsp` block without any (MODE-4), before the perf harness's `settingsView` — which replaces
 * the Views the renderer sees, whichever mode they came from.
 */
function appState(
  ready: Ready,
  version: string,
  settingsView: (settings: Settings) => Settings = (settings) => settings,
): AppState {
  const { services, manager } = ready
  return {
    version,
    settings: settingsView(settingsForRenderer(SettingsSchema.parse(services.current))),
    keystoreAvailable: services.secrets.isEncryptionAvailable(),
    keystorePlainText: services.keystorePlainText,
    // CON-2, NFR-9: whether a credential is stored, never a character of it.
    secretsStored: {
      protectApiKey: (services.credentials.protectApiKey ?? '') !== '',
      accessToken: (services.credentials.accessToken ?? '') !== '',
      // RTSP-2: per stream and quality, whether a URL is stored — booleans, never the URL.
      rtspUrls: rtspUrlsStored(services.credentials.rtspUrls),
    },
    connection: manager.status(),
    cameras: manager.cachedCameras(),
  }
}

/**
 * Every channel's handler, keyed by channel string. Pure: the only way in is the injected
 * dependencies, so a test needs no Electron, no window and no console.
 */
export function createIpcRouter(deps: IpcRouterDeps): ReadonlyMap<string, IpcHandler> {
  const router = new Map<string, IpcHandler>()
  const readLeaf = deps.readLeaf ?? fetchLeafCert

  /** Rules 1–3 in one place, so no handler can forget one. */
  function on<Req, Value>(
    spec: {
      readonly channel: string
      readonly request: z.ZodType<Req>
      readonly value: z.ZodType<Value>
    },
    body: (input: Req, ready: Ready, caller?: DoorCaller) => Promise<IpcResult<Value>>,
  ): void {
    router.set(spec.channel, async (payload, caller) => {
      const request = spec.request.safeParse(payload)
      if (!request.success) {
        return ipcFail('invalid-request', `${spec.channel}: ${firstIssue(request.error)}`)
      }
      const services = deps.getServices()
      const manager = deps.getManager()
      if (services === null || manager === null) {
        // Retryable: the services may simply not be up yet.
        return ipcFail('not-ready', NOT_READY, { retryable: true })
      }
      try {
        return await body(request.data, { services, manager }, caller)
      } catch (err) {
        return { ok: false, error: toIpcError(err) }
      }
    })
  }

  /** `AppState` for the channels that answer with it (rule 4). */
  const state = (ready: Ready): IpcResult<AppState> =>
    ipcOk(appState(ready, deps.appVersion(), deps.settingsView))

  on(IPC.getState, (_input, ready) => Promise.resolve(state(ready)))

  on(IPC.setConsole, async (input, ready) => {
    // The fingerprints are **not** in `ConsoleInput`: only `acceptCertificate`/`repinCertificate`
    // may write one, so saving a Settings form can never pin anything (CON-3). They are carried
    // over from the stored block here, and the manager clears whichever one no longer applies.
    const next: ConsoleConfig = {
      ...ready.services.current.console,
      host: input.host,
      accessEnabled: input.accessEnabled,
      // `null` is both the contract's and config.json's "cleared", and means "derive
      // `https://<host>:12445/api/v1/developer`" (SPEC §6), so it passes straight through.
      accessBaseUrl: input.accessBaseUrl,
    }
    await ready.manager.applyConsoleChange(next)
    return state(ready)
  })

  on(IPC.setSecret, async (input, ready) => {
    const { secrets, credentials } = ready.services
    if (!secrets.isEncryptionAvailable()) {
      // CON-2 allows no plaintext fallback, so this is a real limitation to report, not a warning
      // to swallow: the key cannot be stored at all and will be asked for again next launch.
      return ipcFail(
        'internal',
        'The OS keystore (Keychain on macOS, DPAPI on Windows) is not available, so the ' +
          'credential cannot be stored. OverWatch never writes a secret in plaintext (CON-2).',
      )
    }
    const replaced = credentials[input.key] !== input.value
    await secrets.set(input.key, input.value)
    // Into the live object the clients hold a reference to, so the next request uses it (CON-1).
    credentials[input.key] = input.value
    // CON-4: a new Protect key has to prove itself with a connect before a launch uses it unasked.
    if (input.key === 'protectApiKey' && replaced) await ready.manager.credentialReplaced()
    // DOOR-6: the door-state monitor needs a token to run, and one that stopped on a rejected token
    // has to hear that there is a new one.
    // P5.6: `trustChanged`, because the door list the Doors screen holds was read with the old one.
    if (input.key === 'accessToken') {
      ready.manager.accessInputsChanged('the Access token was saved', { trustChanged: true })
    }
    return state(ready)
  })

  on(IPC.clearSecret, async (input, ready) => {
    const { secrets, credentials } = ready.services
    // No keystore check: removing a stored secret has to work even when it cannot be written again.
    await secrets.clear(input.key)
    // Before the manager is told, so that what it emits already derives from the missing
    // credential — the clients read this object synchronously.
    forget(credentials, input.key)
    if (input.key === 'protectApiKey') {
      // The devices feed authenticates with the key that has just been deleted (CON-1/2).
      await ready.manager.credentialCleared()
    } else {
      // DOOR-6: nothing may keep reading door states on a token the user has removed. The manager
      // sees the missing credential (deleted above) and stops the monitor and its socket.
      ready.manager.accessInputsChanged('the Access token was cleared', { trustChanged: true })
    }
    return state(ready)
  })

  /**
   * DOOR-6: a door-state monitor that stopped because the Access certificate was not accepted (or
   * no longer matched) starts again once one is. Told for either endpoint: Access may answer on the
   * same `host:port` as Protect (SPEC §5.2), and for a monitor that is running fine it costs one
   * read. While the monitor may not run (Access off, nobody watching) it sends nothing.
   *
   * `trustChanged` (P5.6): a re-accepted certificate may be another machine's, so the door list the
   * Doors screen holds — the one `doorAction` takes door ids from — is dropped and read again.
   */
  const certificateChanged = (ready: Ready): void => {
    ready.manager.accessInputsChanged('a certificate was accepted', { trustChanged: true })
  }

  /**
   * MODE-4: the three certificate calls open a TLS connection to the console, which is a Protect or
   * Access contact like any other, so in RTSP mode they are refused before anything is read.
   * Thrown, so `toIpcError` maps it to `bad-request` like every other RTSP-mode refusal.
   */
  const requireProtectMode = (ready: Ready): void => {
    if (isRtspMode(ready.services.current)) throw new AppModeError(RTSP_MODE_MESSAGES.protect)
  }

  on(IPC.checkCertificate, async (input, ready) => {
    requireProtectMode(ready)
    const endpoint = endpointFor(input.endpoint, ready.services)
    if (storedPinIsUsable(ready.services.pins, endpoint)) {
      const result = await ready.services.pins.checkEndpoint(endpoint.host, endpoint.port)
      return ipcOk(toPinCheck(result))
    }
    // `config.json` only requires a non-empty string for the two fingerprint fields, so a
    // hand-edited or truncated value is possible — and `checkEndpoint` throws on one rather than
    // reading it as "unpinned", because treating it as unpinned would silently trust the next
    // certificate (CON-3). Answering with the throw would be a dead end: the UI could not render
    // the re-pin control that the error text itself tells the user to use. So the leaf is read
    // directly and reported as a mismatch, which is the arm that offers a re-pin. `expected` says
    // in words what is stored, because there is no fingerprint to put there.
    const cert = await readLeaf(endpoint.host, endpoint.port)
    return ipcOk({
      state: 'mismatch',
      cert: toCertInfo(cert),
      expected: UNUSABLE_STORED_PIN,
      actual: cert.fingerprint256,
      message:
        `The certificate pin stored for ${endpoint.hostPort} is not a SHA-256 fingerprint, so it ` +
        'cannot be compared with anything. The endpoint is presenting ' +
        `${cert.fingerprint256}. Check that fingerprint on the console itself and re-pin it to ` +
        'replace the stored value (CON-3).',
    })
  })

  on(IPC.acceptCertificate, async (input, ready) => {
    requireProtectMode(ready)
    const { endpoint, check, refusal } = await confirmPresented(input, ready)
    if (refusal !== null) return refusal
    if (check.state !== 'no-pin') {
      // An accept is the *first* pin. Letting it overwrite one would make a mismatch resolvable by
      // clicking the same button the dialog shows on first connect, which CON-3 forbids: replacing
      // a pin is `repinCertificate`, a separate, explicit action.
      return ipcFail(
        check.state === 'mismatch' ? 'pin-mismatch' : 'bad-request',
        check.state === 'mismatch'
          ? check.message
          : `${endpoint.hostPort} already has an accepted certificate. Use "re-pin" to replace it ` +
              '(CON-3).',
        { endpoint: endpoint.hostPort },
      )
    }
    ready.services.pins.acceptPin(endpoint.host, endpoint.port, input.fingerprint256)
    certificateChanged(ready)
    return state(ready)
  })

  on(IPC.repinCertificate, async (input, ready) => {
    requireProtectMode(ready)
    const endpoint = endpointFor(input.endpoint, ready.services)
    // The leaf is read **directly**, not through `checkEndpoint`: that compares against the stored
    // pin and throws when the stored value is unusable, which is one of the two states a re-pin
    // exists to recover from (the other being an ordinary mismatch). `repin()` is written to work
    // whatever is stored for exactly this reason (pinning.ts), so this path must not need the
    // stored value to be readable either. The CON-3 re-read still happens — against what the user
    // accepted, which is the comparison that matters.
    const cert = await readLeaf(endpoint.host, endpoint.port)
    const refusal = staleFingerprintRefusal(endpoint, cert.fingerprint256, input.fingerprint256)
    if (refusal !== null) return refusal
    ready.services.pins.repin(endpoint.host, endpoint.port, input.fingerprint256)
    certificateChanged(ready)
    return state(ready)
  })

  on(IPC.testConnection, async (_input, ready) => ipcOk(await ready.manager.testConnection()))

  on(IPC.connect, async (_input, ready) => {
    await ready.manager.connect()
    return state(ready)
  })

  on(IPC.listCameras, async (_input, ready) => ipcOk(await ready.manager.cameras()))

  on(IPC.snapshot, async (input, ready) => ipcOk(await ready.manager.snapshot(input)))

  // QUAL-7: booleans only. The manager reduces the GET's URLs to "is there one" before anything
  // comes back here, so no RTSPS URL is ever in this file's hands (CON-2, NFR-9).
  on(IPC.cameraStreamQualities, async (input, ready) =>
    ipcOk(await ready.manager.streamQualities(input.cameraId)),
  )

  /** A write-block hook's refusal, or `null` when the write may go ahead. */
  const writeRefusal = (blocked: (() => string | null) | undefined): IpcResult<never> | null => {
    const reason = blocked?.() ?? null
    // 'bad-request': the request is well formed but not one main will act on in this state, and
    // retrying it unchanged will not help while the block lasts.
    return reason === null ? null : ipcFail('bad-request', reason)
  }
  const viewWriteRefusal = (): IpcResult<never> | null => writeRefusal(deps.viewWritesBlocked)

  on(IPC.changeViews, async (input, ready) => {
    const refused = viewWriteRefusal()
    if (refused) return refused
    const { change, lastViewId, mode } = input
    if (change.kind === 'add' && change.scope === 'personal') {
      return ipcFail('bad-request', 'Only OverWatch Server has personal Views.')
    }
    await saveViewChange(ready.services, mode, change, (views) => {
      if (lastViewId === undefined) return {}
      requireView(views, lastViewId)
      return { lastViewId }
    })
    return state(ready)
  })

  on(IPC.setLastView, async (input, ready) => {
    const refused = viewWriteRefusal()
    if (refused) return refused
    const { viewId, mode } = input
    // MODE-4: a switch made from the other mode's list (the mode changed since the renderer read
    // it) is refused, not checked against the wrong list. `saveFields` checks again inside the write.
    if (mode !== ready.services.current.mode) throw new AppModeError(MODE_SWITCHED_MESSAGE)
    const { views } = activeViews(ready.services.current)
    if (viewId !== null && !views.some((view) => view.id === viewId)) {
      // A switch to a View that is not stored is a stale id on the renderer's side (the View was
      // deleted in between). Refused rather than stored: a dangling `lastViewId` is tolerated on
      // load (VIEW-6), but there is no reason to *write* one.
      return ipcFail('not-found', 'That View no longer exists.')
    }
    await saveFields(ready, {}, { mode, patch: { lastViewId: viewId } })
    return state(ready)
  })

  on(IPC.setDefaultView, async (input, ready) => {
    // VIEW-9. A View write like `setLastView`, so the perf run's block covers it too: the renderer
    // is shown only `[perf]` then, and its id must not be stored as the user's default.
    const refused = viewWriteRefusal()
    if (refused) return refused
    const { defaultViewId, mode } = input
    // MODE-4, as for `setLastView`; `saveFields` checks again inside the write.
    if (mode !== ready.services.current.mode) throw new AppModeError(MODE_SWITCHED_MESSAGE)
    const { views } = activeViews(ready.services.current)
    if (defaultViewId !== null && !views.some((view) => view.id === defaultViewId)) {
      // A stale id on the renderer's side: tolerated on load, never written (as for `setLastView`).
      return ipcFail('not-found', 'That View no longer exists.')
    }
    await saveFields(ready, {}, { mode, patch: { defaultViewId } })
    return state(ready)
  })

  on(IPC.setLaunchFullScreen, async (input, ready) => {
    // WIN-3. Read at the next launch only (src/main/index.ts), so nothing else changes now. Not
    // blocked during a perf run: the setting is the user's own value, which nothing in the run
    // shows the renderer differently, and a perf run ignores it at launch (SPEC §5.4).
    const saved = await ready.services.config.update((latest) => ({
      ...latest,
      ui: { ...latest.ui, launchFullScreen: input.launchFullScreen },
    }))
    ready.services.current = {
      ...ready.services.current,
      ui: { ...ready.services.current.ui, launchFullScreen: saved.ui.launchFullScreen },
    }
    return state(ready)
  })

  on(IPC.setStreams, async (input, ready) => {
    const refused = writeRefusal(deps.streamsWritesBlocked)
    if (refused) return refused
    // QUAL-1. Both fields are required `Quality` values (SetStreamsInputSchema), so this cannot
    // store the package channel or default a field the renderer forgot to send.
    await saveFields(ready, { streams: input })
    return state(ready)
  })

  /**
   * MODE-1/4: `setMode` calls run one at a time, each after the previous one has saved its mode and
   * finished its teardown. Without this, the same-mode check below could read `current.mode` before
   * an earlier switch's save had landed: protect→rtsp followed quickly by rtsp→protect would see
   * "already Protect", answer without saving, and leave the app in RTSP mode.
   */
  let modeQueue: Promise<unknown> = Promise.resolve()
  const serializeMode = <T>(task: () => Promise<T>): Promise<T> => {
    const run = modeQueue.then(task, task)
    modeQueue = run.catch(() => undefined)
    return run
  }

  on(IPC.setMode, (input, ready) =>
    serializeMode(async () => {
      // MODE-1/4. The same mode again changes nothing and tears nothing down: it only answers.
      // Read inside the queue, so it is the mode the previous switch committed.
      if (input.mode === ready.services.current.mode) return state(ready)
      const refused = writeRefusal(deps.modeWritesBlocked)
      if (refused) return refused
      // Only `mode` is written. The console block, the pins, the door links, both modes' Views and
      // every secret stay exactly as stored (MODE-4): a switch is never a reset.
      await saveFields(ready, { mode: input.mode })
      // Both halves start at once: `modeChanged` stops the door monitor and the feeds before it
      // queues behind any connect in progress (entering RTSP) and pushes the new mode's inventory,
      // and the go2rtc streams go now rather than after that connect (MODE-4). Neither rejects.
      // Every stream is unregistered in **both** directions: the other mode's sources would fail
      // the manager's check for this one (R4 / RTSP-5), and a go2rtc restart replays the whole
      // desired set and asserts every entry. The registry is absent before the sidecar is built,
      // when there is nothing registered anyway.
      await Promise.all([ready.manager.modeChanged(), deps.getRegistry()?.unregisterAll()])
      if (!isRtspMode(ready.services.current)) {
        // MODE-4: back in Protect mode, a launch (CON-4): connects only when the launch rule
        // allows. Not awaited — the answer must not wait out a connect — and it never rejects; a
        // failure shows in the status the usual way.
        void ready.manager.connectOnLaunch()
      }
      return state(ready)
    }),
  )

  /**
   * RTSP-1/2: stream saves and deletes run one at a time, on their own queue, so two overlapping
   * saves cannot interleave their secrets and config writes (one stream's URLs written, then the
   * other's name check reading a list the first has not saved yet).
   */
  let rtspQueue: Promise<unknown> = Promise.resolve()
  /** The work a task left for after its reply ({@link afterRtspReply}), picked up by the queue. */
  let rtspAfterReply: Promise<void> | null = null
  const serializeRtsp = <T>(task: () => Promise<T>): Promise<T> => {
    const run = rtspQueue.then(task, task)
    // The next save or delete also waits for this one's after-reply work, so it can never
    // overtake a deferred drop of the same stream.
    rtspQueue = run
      .catch(() => undefined)
      .then(() => {
        const deferred = rtspAfterReply
        rtspAfterReply = null
        return deferred
      })
    return run
  }

  /**
   * RTSP-3: runs `work` just **after** the current task's reply has gone out (`setImmediate`: the
   * reply is sent from the promise chain, which settles before any macrotask). The renderer works
   * out a stream's served quality from `secretsStored.rtspUrls`, which only changes when the reply
   * lands, so a go2rtc drop or a `cameras` push before it would make a cell re-ask for the old
   * quality and get a fallback handle. Never rejects. One per task, at most.
   */
  const afterRtspReply = (work: () => Promise<void> | void): void => {
    rtspAfterReply = new Promise<void>((resolve) => {
      setImmediate(() => {
        void (async () => {
          try {
            await work()
          } catch {
            // Fixed text: nothing from the error, which could in theory carry a URL (CON-2).
            console.error('[rtsp] The work after a stream save or delete failed.')
          } finally {
            resolve()
          }
        })()
      })
    })
  }

  /**
   * RTSP-3, after a stream save has been written and answered: the stream's go2rtc registrations
   * dropped when the URLs it plays changed, then the inventory push. Neither rejects.
   */
  const rtspStreamSaved = async (ready: Ready, id: string, urlsChanged: boolean): Promise<void> => {
    if (urlsChanged) await deps.getRegistry()?.rtspStreamChanged(id)
    ready.manager.rtspStreamsChanged()
  }

  // RTSP-1/2. Config and secrets only: no Protect or Access call, so no mode gate (a stream can be
  // set up before switching to RTSP mode). No perf-run block either: the harness runs Protect
  // only, and nothing it shows the renderer (`settingsView`) touches `rtsp.streams` or a URL.
  //
  // CON-2: no URL is ever in a message, a log line or an error from here; every refusal is a fixed
  // sentence (src/core/streams/rtspStreams.ts), and the reply carries booleans only.
  //
  // RTSP-3: after a successful write, a save or delete pushes the new RTSP inventory as `cameras`
  // (in RTSP mode only: `rtspStreamsChanged`), and a save that changed the URLs, or a delete, drops
  // every go2rtc registration of that stream (`rtspStreamChanged`), so the next `ensureStream`
  // reads the new URL. A rename alone keeps the registrations: the URL they play is unchanged.
  // A save does both just after its reply (`afterRtspReply`, which says why); a delete drops before
  // its reply (the stream is already out of the list, so a re-ask is `not-found`, never a fallback
  // handle, and its URLs must stay in memory until go2rtc no longer plays them) and pushes after.
  on(IPC.saveRtspStream, (input, ready) =>
    serializeRtsp(async () => {
      const { services } = ready
      const { secrets, credentials } = services
      const editing = input.id
      const streams = services.current.rtsp.streams
      if (editing !== undefined && !streams.some((stream) => stream.id === editing)) {
        return ipcFail('not-found', RTSP_STREAM_MESSAGES.notFound)
      }
      const nameCheck = validateRtspStreamName(input.name, streams, editing)
      if (!nameCheck.ok) return ipcFail('bad-request', nameCheck.reason)

      // Generated before anything is written, so the secrets and the config use the same id.
      const id = editing ?? newRtspStreamId()
      const previous: RtspStreamUrls | undefined = credentials.rtspUrls?.[id]
      const next = mergeRtspUrls(previous, input.urls)
      if (!hasRtspUrl(next)) {
        // RTSP-2: a stream needs at least one URL. Refused before anything is written.
        return ipcFail(
          'bad-request',
          // An imported stream has none yet, so there is no last one to clear.
          previous === undefined
            ? RTSP_STREAM_MESSAGES.createNeedsUrl
            : RTSP_STREAM_MESSAGES.lastUrl,
        )
      }
      const urlsChanged = !sameRtspUrls(previous, next)
      if (urlsChanged && !secrets.isEncryptionAvailable()) {
        // CON-2 allows no plaintext fallback. A rename alone touches config only and goes ahead.
        return ipcFail('internal', RTSP_STREAM_MESSAGES.keystore)
      }

      // Secrets first: a stream is never in config.json without its URLs having been stored.
      if (urlsChanged) {
        await secrets.setRtspUrls(id, next)
        setStoredRtspUrls(credentials, id, next)
      }
      const name = input.name.trim()
      try {
        await saveRtspStreams(ready, (latest) => {
          // Checked again against what is stored at the moment of writing.
          if (editing !== undefined && !latest.some((stream) => stream.id === editing)) {
            throw new RtspStreamError('not-found', RTSP_STREAM_MESSAGES.notFound)
          }
          const check = validateRtspStreamName(name, latest, editing)
          if (!check.ok) throw new RtspStreamError('bad-request', check.reason)
          return editing === undefined
            ? [...latest, { id, name }]
            : latest.map((stream) => (stream.id === editing ? { ...stream, name } : stream))
        })
      } catch (err) {
        // The config write failed or was refused: put the URLs back as they were, so a new stream
        // leaves no orphan entry in secrets.bin and an edit is not half applied.
        if (urlsChanged) {
          await restoreRtspUrls(secrets, credentials, id, previous)
          // RTSP-3: a cell may have registered the abandoned URL while it was in memory; it must
          // not keep playing. Never rejects.
          await deps.getRegistry()?.rtspStreamChanged(id)
        }
        throw err
      }
      // Just after the reply, which carries the new `secretsStored.rtspUrls` (RTSP-3).
      afterRtspReply(() => rtspStreamSaved(ready, id, urlsChanged))
      return state(ready)
    }),
  )

  on(IPC.deleteRtspStream, (input, ready) =>
    serializeRtsp(async () => {
      const { services } = ready
      if (!services.current.rtsp.streams.some((stream) => stream.id === input.id)) {
        return ipcFail('not-found', RTSP_STREAM_MESSAGES.notFound)
      }
      // Config first, so the stream is gone from the list before its URLs are. Only `rtsp.streams`
      // is written: Views are never edited, and a cell that showed this stream draws "Camera not
      // found" (RTSP-1).
      await saveRtspStreams(ready, (latest) => {
        if (!latest.some((stream) => stream.id === input.id)) {
          throw new RtspStreamError('not-found', RTSP_STREAM_MESSAGES.notFound)
        }
        return latest.filter((stream) => stream.id !== input.id)
      })
      // Gone from the list: out of go2rtc before its URLs leave secrets.bin and memory (the log
      // redactor covers a URL only while it is in memory), and off the screen just after the reply.
      await deps.getRegistry()?.rtspStreamChanged(input.id)
      afterRtspReply(() => {
        ready.manager.rtspStreamsChanged()
      })
      // Nothing stored for it: no secrets.bin read or write at all. A clear on a file the keystore
      // cannot decrypt is refused and leaves the file as it is (secrets.ts), so there is no point
      // reading it unless this stream has something to remove.
      if (services.credentials.rtspUrls?.[input.id] === undefined) return state(ready)
      // No keystore needed: removing a stored secret works even when it cannot be written again.
      try {
        await services.secrets.clearRtspStream(input.id)
      } catch (err) {
        // The stream is already deleted from config.json, so the answer is still the new state.
        // Its URLs stay encrypted in secrets.bin under an id nothing refers to (also when the file
        // cannot be decrypted: the store refuses rather than delete it), and stay in memory so the
        // log redactor keeps covering them. The message is the store's fixed text (CON-2).
        console.error(
          `[rtsp] A deleted stream's addresses could not be removed from secrets.bin: ${
            err instanceof SecretsError ? err.message : 'unexpected error'
          }`,
        )
        return state(ready)
      }
      setStoredRtspUrls(services.credentials, input.id, {})
      return state(ready)
    }),
  )

  on(IPC.setDoorLinks, async (input, ready) => {
    // DOOR-2: local config only, so no Access call and no DOOR-0 refusal — the links are kept while
    // Access is off (DOOR-0) and a save is as valid then as at any other time. Nothing is checked
    // against the inventory or the door list on purpose: a link whose camera or door the app cannot
    // see right now is the user's to remove, never main's to prune. No perf-run block either: the
    // harness's `settingsView` does not touch `doorLinks`, so what the renderer sends back is the
    // user's own map, not a value the harness put on screen.
    await saveFields(ready, { doorLinks: input.links })
    // DOOR-6: the monitor reports the linked doors only. Emptied links stop it, a first link starts
    // it (if the Live screen is watching), and changed ones are re-read and re-filtered at once.
    ready.manager.accessInputsChanged('the door links were saved')
    return state(ready)
  })

  // DOOR-3/4/5 (P5.4). Only the camera ref crosses; the manager resolves the door from the saved
  // links, applies DOOR-0, makes the one PUT and writes the unlock log, and answers an `IpcResult`
  // with `retryable: false` on every failure, so it is passed through as is. No perf-run block: the
  // harness never presses the unlock control, and nothing it shows the renderer (`settingsView`)
  // touches `doorLinks` or the Access switch, so an unlock during a run is the user's own.
  on(IPC.unlockDoor, (input, ready, caller) => ready.manager.unlockDoor(input.cameraRef, caller))

  // DOOR-6 (P5.5). Before the services are ready this answers `not-ready` like the door handlers
  // above (rule 2) rather than an empty map: the renderer can tell "main is not up" from "nothing is
  // known", and asks again. No perf-run block, deliberately: watching changes no config, and the
  // harness's Views link no doors unless the user's own `doorLinks` do — in which case the lock
  // state shown is real. DOOR-0 and every other precondition are the manager's.
  on(IPC.watchDoors, (input, ready, caller) =>
    Promise.resolve(ready.manager.watchDoors(input.watching, caller)),
  )

  // P5.6. `not-ready` before the services are up, like `watchDoors`; after that it never fails for
  // a console reason (the reason is the state's `error`). No perf-run block: opening the Doors
  // screen changes no config, and what it shows is the console's own doors.
  on(IPC.watchDoorsScreen, (input, ready, caller) =>
    Promise.resolve(ready.manager.watchDoorsScreen(input.open, caller)),
  )

  // DOOR-3/4/5 (P5.6): **changes a physical door.** The payload has passed `DoorActionInputSchema`
  // (a non-empty door id, a known action, minutes for `custom` and only for it) before this line;
  // an invalid one never reaches the manager and is not in `unlock.log` (the P5.4 decision: the
  // log is for attempts, not for malformed IPC). Everything else is the manager's, in its order:
  // DOOR-0, the door id against the list main read itself, the hub check, the one PUT, the log. It
  // answers an `IpcResult` with `retryable: false` on every failure, so it is passed through as is.
  // No perf-run block, as for `unlockDoor`: the harness never opens the Doors screen, and nothing
  // it shows the renderer (`settingsView`) touches Access.
  on(IPC.doorAction, (input, ready, caller) => ready.manager.doorAction(input, caller))

  // DOOR-3/4/5 (P5.6): **changes every door.** Both flags `true` is refused by the schema above
  // this line; the manager applies DOOR-0, sends the one PUT and writes the log. Passed through.
  on(IPC.setDoorEmergency, (input, ready, caller) => ready.manager.setDoorEmergency(input, caller))

  on(IPC.setAccessPolling, async (input, ready) => {
    // DOOR-6 (P5.6). Local config only: no Access call and no DOOR-0 refusal, like `setDoorLinks` —
    // the intervals are kept while Access is off and simply unused. Every field is a whole number
    // of seconds inside its range (`SetAccessPollingInputSchema`); the range is checked **here in
    // main**, whatever the renderer's form allowed. No perf-run block either: `settingsView` does
    // not touch `accessPolling`, so what the renderer sends back is the user's own values.
    await saveFields(ready, { accessPolling: input })
    // Applied without a restart: the monitor re-arms its pending timers from the new values.
    ready.manager.accessPollingChanged()
    return state(ready)
  })

  // NFR-8 (P6.2). Local only: no console call, no config write, and so no perf-run block — the
  // harness keeps the display awake with a blocker of its own (`perfMode.ts`), independent of this
  // one. Rule 2 as for every channel; the power module is one more dependency that may not be up.
  on(IPC.setViewVisible, (input) => {
    const power = deps.getPower?.() ?? null
    if (power === null) return Promise.resolve(ipcFail('not-ready', NOT_READY, { retryable: true }))
    return Promise.resolve(ipcOk(power.setViewVisible(input.visible)))
  })

  // WIN-2. Local only, like `setViewVisible`: no console call and no config write (the window
  // tracker saves the state, src/main/windowState.ts). Answers before the change is done — macOS
  // animates it — and the state follows as `IPC_EVENTS.windowState`.
  on(IPC.setFullScreen, (input) => {
    const win = deps.getWindow?.() ?? null
    if (win === null) return Promise.resolve(ipcFail('not-ready', NOT_READY, { retryable: true }))
    win.setFullScreen(input.fullScreen)
    return Promise.resolve(ipcOk(null))
  })

  on(IPC.ensureStream, async (input) => {
    const registry = deps.getRegistry()
    if (registry === null) {
      // Rule 2 again, for the one dependency the other channels do not need: the sidecar and the
      // registry are built after `startServices()`, so a call that arrives before that (or after a
      // failed startup) says so rather than looking like a gateway that crashed.
      return ipcFail('not-ready', NOT_READY, { retryable: true })
    }
    try {
      // QUAL-8. The handle carries a stream name, a loopback port and an epoch — never the RTSPS
      // URL the registry read to build it (CON-2, NFR-9, SPEC §6.1).
      return ipcOk(await registry.ensureStream(input.cameraId, input.quality))
    } catch (err) {
      // The registry's own refusals already carry the contract's kind and its `retryable`: an
      // unknown camera is `not-found`, a package channel on a camera without one is `bad-request`,
      // and go2rtc not being up is `gateway-down`, retryable, because main keeps restarting it and
      // announces the new runtime on `IPC_EVENTS.streamRuntime`. Everything else — a 401 from the
      // console, a 429 on the GET, an unpinned certificate — is a Protect failure and goes through
      // `toIpcError` below, which keeps the kind the client decided on.
      if (err instanceof StreamRegistryError) {
        return ipcFail(err.kind, err.message, { retryable: err.retryable })
      }
      throw err
    }
  })

  return router
}

type SavedField = 'streams' | 'doorLinks' | 'accessPolling' | 'mode'

/**
 * VIEW-6, VIEW-9, QUAL-1, DOOR-2, DOOR-6, MODE-1/4: persists settings fields (the stream quality
 * defaults, the door links, the Access read intervals, the app mode, and one mode's View list,
 * active View and default View), then makes them the live config.
 *
 * Both halves touch only the fields being saved. On disk, `config.update` applies them to the latest
 * stored config inside the store's write queue, so a console or pin write queued ahead of this one
 * is kept rather than overwritten with the console block as it was when this call started. In
 * memory, only those fields are taken from the result and merged onto `services.current` **as it
 * is after the write**: the whole result would be wrong, because the pin store puts an accepted pin
 * into `current` before its own write is queued, so `current` can be ahead of anything this write
 * returned.
 *
 * **Views go to one mode's slot** (MODE-4): the top-level pair for Protect, `rtsp.views` /
 * `rtsp.lastViewId` for RTSP (`withViewsOf`), and only the fields given — the rest of the `rtsp`
 * block (its streams, the other field) is taken from `latest` inside the write, never from the
 * `current` this call started with. `views.mode` is the mode whose list the renderer edited (the
 * request's own `mode`, from the `AppState` it was made from). Inside the write it is
 * compared with the mode **stored at that moment**: if a mode switch was written in between, the
 * write is refused (`AppModeError`, `bad-request`) and nothing is saved. Writing to the new mode's
 * slot would put one mode's Views (Protect camera ids) into the other's list, and writing to the old
 * slot would save a list the user is no longer looking at; the renderer, which has the new state by
 * then, can simply do it again. The slot written is therefore always the one that was read, and the
 * in-memory merge writes that same slot, so a switch landing after the write cannot misroute it
 * either. A `views` save and a `mode` change never travel in one call.
 *
 * `views.patch` as a function gets that mode's fields as stored, inside the write. It may throw to
 * abandon the write.
 */
async function saveFields(
  { services }: { readonly services: Pick<IpcHandlerServices, 'config' | 'current'> },
  patch: Partial<Pick<Config, SavedField>>,
  views?: {
    readonly mode: AppMode
    readonly patch: Partial<ModeViews> | ((stored: ModeViews) => Partial<ModeViews>)
  },
): Promise<void> {
  let viewsPatch: Partial<ModeViews> = {}
  const saved = await services.config.update((latest) => {
    if (views === undefined) return { ...latest, ...patch }
    if (latest.mode !== views.mode) throw new AppModeError(MODE_SWITCHED_MESSAGE)
    viewsPatch =
      typeof views.patch === 'function' ? views.patch(viewsOf(latest, views.mode)) : views.patch
    return { ...withViewsOf(latest, views.mode, viewsPatch), ...patch }
  })
  const merged: Config = {
    ...services.current,
    ...('streams' in patch ? { streams: saved.streams } : {}),
    ...('doorLinks' in patch ? { doorLinks: saved.doorLinks } : {}),
    ...('accessPolling' in patch ? { accessPolling: saved.accessPolling } : {}),
    ...('mode' in patch ? { mode: saved.mode } : {}),
  }
  if (views === undefined) {
    services.current = merged
    return
  }
  // The saved values of the fields written, from the slot written, onto the same slot in memory.
  // A `views` write may also have cleared the default (VIEW-9, `withViewsOf`), so the default is
  // taken whenever either was written.
  const written = viewsOf(saved, views.mode)
  services.current = withViewsOf(merged, views.mode, {
    ...('views' in viewsPatch ? { views: written.views } : {}),
    ...('lastViewId' in viewsPatch ? { lastViewId: written.lastViewId } : {}),
    ...('views' in viewsPatch || 'defaultViewId' in viewsPatch
      ? { defaultViewId: written.defaultViewId }
      : {}),
  })
}

export function requireView(views: readonly View[], id: string | null): void {
  if (id === null || views.some((view) => view.id === id)) return
  throw new ViewChangeError('not-found', VIEW_GONE_REASON)
}

/**
 * VIEW-3: one change to `mode`'s list, applied inside the write to the list as stored then, so two
 * changes made at once both stay. `settle` gets the new list and says what else to write with it; it
 * may throw a {@link ViewChangeError} to refuse the whole change. A stored last View that the change
 * deletes is cleared, like the default (`withViewsOf`). OverWatch Server calls this itself, because
 * there the last View is each device's own (src/server/calls.ts).
 */
export async function saveViewChange(
  services: Pick<IpcHandlerServices, 'config' | 'current'>,
  mode: AppMode,
  change: ViewChange,
  settle: (views: readonly View[], before: readonly View[]) => Partial<ModeViews>,
): Promise<void> {
  await saveFields(
    { services },
    {},
    {
      mode,
      patch: (stored) => {
        const changed = applyViewChange(stored.views, change)
        if (!changed.ok) throw new ViewChangeError(changed.kind, changed.reason)
        const { views } = changed
        const lastStays = views.some((view) => view.id === stored.lastViewId)
        return {
          views,
          ...(lastStays ? {} : { lastViewId: null }),
          ...settle(views, stored.views),
        }
      },
    },
  )
}

/**
 * RTSP-1/2: persists `rtsp.streams`, then makes it the live list, in the spirit of {@link saveFields}.
 * `mutate` gets the **stored** list inside the store's write queue and returns the new one; the rest
 * of the `rtsp` block (both of its View fields) and every other field are taken from `latest`,
 * never from the `current` this call started with. In memory only `rtsp.streams` is taken from the
 * result and merged onto `services.current` as it is after the write. `mutate` may throw (an
 * `RtspStreamError`) to abandon the write; nothing is saved then.
 */
async function saveRtspStreams(
  ready: Ready,
  mutate: (latest: readonly RtspStream[]) => RtspStream[],
): Promise<void> {
  const { services } = ready
  const saved = await services.config.update((latest) => ({
    ...latest,
    rtsp: { ...latest.rtsp, streams: mutate(latest.rtsp.streams) },
  }))
  services.current = {
    ...services.current,
    rtsp: { ...services.current.rtsp, streams: saved.rtsp.streams },
  }
}

/**
 * RTSP-2: one stream's URLs in main's in-memory credentials, **in place** on the object the log
 * redactor and `appState` read. An empty set removes the stream's entry, and an emptied map removes
 * `rtspUrls` itself, matching secrets.bin (never `{}`, never a stream with no URL).
 */
function setStoredRtspUrls(credentials: Secrets, id: string, urls: RtspStreamUrls): void {
  if (hasRtspUrl(urls)) {
    credentials.rtspUrls ??= {}
    credentials.rtspUrls[id] = { ...urls }
    return
  }
  if (credentials.rtspUrls === undefined) return
  // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- the id is `rtsp-<uuid>`.
  delete credentials.rtspUrls[id]
  if (Object.keys(credentials.rtspUrls).length === 0) delete credentials.rtspUrls
}

/**
 * Puts a stream's URLs back to `previous` (none for a new stream) after the config write of a save
 * failed. Best effort: a failure here is logged with fixed text and the original error is the one
 * the caller reports. The in-memory set follows what secrets.bin then holds.
 */
async function restoreRtspUrls(
  secrets: IpcHandlerServices['secrets'],
  credentials: Secrets,
  id: string,
  previous: RtspStreamUrls | undefined,
): Promise<void> {
  try {
    await secrets.setRtspUrls(id, previous ?? {})
    setStoredRtspUrls(credentials, id, previous ?? {})
  } catch (err) {
    // The store's fixed text only, never the URL (CON-2).
    console.error(
      `[rtsp] A stream's addresses could not be put back after a failed save: ${
        err instanceof SecretsError ? err.message : 'unexpected error'
      }`,
    )
  }
}

/**
 * CON-3's re-read, shared by accept and re-pin: the leaf is fetched again and compared with the
 * fingerprint the **user was shown**. Without this, a certificate swapped between the dialog
 * opening and the click would be pinned sight unseen — the dialog would have shown one certificate
 * and the app would have trusted another.
 */
async function confirmPresented(
  input: AcceptCertInput,
  ready: Ready,
): Promise<{
  readonly endpoint: ConsoleEndpoint
  readonly check: PinCheckResult
  readonly refusal: IpcResult<never> | null
}> {
  const endpoint = endpointFor(input.endpoint, ready.services)
  const check = await ready.services.pins.checkEndpoint(endpoint.host, endpoint.port)
  return {
    endpoint,
    check,
    refusal: staleFingerprintRefusal(endpoint, check.cert.fingerprint256, input.fingerprint256),
  }
}

/**
 * The refusal when the certificate on the wire is no longer the one the user accepted, or `null`
 * when the two agree. Shared by accept and re-pin because both are a decision about a specific
 * certificate: whichever of them is clicked, what gets pinned must be what was on screen.
 */
function staleFingerprintRefusal(
  endpoint: ConsoleEndpoint,
  presented: string,
  accepted: string,
): IpcResult<never> | null {
  if (fingerprintsMatch(presented, accepted)) return null
  return ipcFail(
    'pin-mismatch',
    `${endpoint.hostPort} is now presenting a different certificate (${presented}) from the one ` +
      `that was accepted (${accepted}). Nothing was pinned. Check the console's own fingerprint ` +
      'before trusting the new one (CON-3).',
    { endpoint: endpoint.hostPort },
  )
}

/**
 * Binds the router to Electron and returns the undo. Every channel is removed on dispose, so a
 * reload or a shutdown cannot leave a handler bound to services that are gone.
 */
export function registerIpcHandlers(
  ipcMain: IpcMainLike,
  router: ReadonlyMap<string, IpcHandler>,
): () => void {
  for (const [channel, handler] of router) {
    // The `IpcMainInvokeEvent` is deliberately dropped: it carries `sender` and `ports`, and no
    // handler has any business with either. Nor is a `caller` ever passed: it is the one window.
    ipcMain.handle(channel, (_event: unknown, payload: unknown) => handler(payload))
  }
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const channel of router.keys()) ipcMain.removeHandler(channel)
  }
}
