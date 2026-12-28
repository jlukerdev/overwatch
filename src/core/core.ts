// The Electron-free backend, assembled in one place from its parts: config, secrets, TLS pins, the
// shared Protect request throttle, the two API clients, the connection manager, the go2rtc sidecar
// and the stream registry.
//
// **No Electron here, nor anywhere in `src/core`** (lint-enforced, eslint.config.mjs). What differs
// between hosts comes in through {@link CorePorts}; the desktop app's are in `src/main/index.ts`.
import { IPC_EVENTS, type Recover, type RecoverReason } from '@shared/ipc'
import { STREAM_RUNTIME_DOWN, type StreamRuntime } from '@shared/streams'
import { createAccessClient, type AccessClient } from './access/client'
import type { DoorNotificationHandlers, DoorNotificationsHandle } from './access/doorStateMonitor'
import { accessNotificationsUrl, createAccessNotifications } from './access/notifications'
import { createUnlockLog } from './access/unlockLog'
import { isRtspMode } from './appMode'
import { withDefaultViewsApplied } from './config/modeViews'
import type { Config } from './config/schema'
import { createConfigStore, type ConfigStore } from './config/store'
import { createConnectionManager, type ConnectionManager } from './connection'
import { accessEndpoint, protectEndpoint } from './console/endpoints'
import { basicHeaderSecrets } from './log/redact'
import { createRateLimiter, type RateLimiter } from './net/rateLimiter'
import { createProtectClient, type ProtectClient } from './protect/client'
import {
  createSecretsStore,
  type CryptoPort,
  type Secrets,
  type SecretsStore,
} from './secrets/secrets'
import {
  createGo2rtcManager,
  type Go2rtcManager,
  type Go2rtcRuntime,
} from './streams/go2rtcManager'
import { createStreamRegistry, type StreamRegistry } from './streams/registry'
import { createConfigPinStore, createPinPersistence } from './tls/configPinStore'
import { createPinRegistry, type PinRegistry } from './tls/pinning'

/** What {@link CorePorts.prepareCrypto} answers. */
export interface HostCrypto {
  /** Encrypts and decrypts `secrets.bin` (CON-2). */
  readonly crypto: CryptoPort
  /** True when `crypto` uses a built-in key rather than an OS keystore, so Settings must warn. */
  readonly keystorePlainText: boolean
}

/** What a host supplies. Nothing here is called before {@link Core.start}. */
export interface CorePorts {
  /** The folder holding `config.json`, `secrets.bin` and go2rtc's short-lived config. */
  readonly dataDir: string
  /** The folder holding `unlock.log` (DOOR-5). */
  readonly logsDir: string
  /** Called once, inside `start()`, just before the secrets store is created. */
  prepareCrypto(): HostCrypto
  /** Pushes one event to the renderer. An event with nowhere to go is dropped. */
  emit(channel: string, payload: unknown): void
  /** The go2rtc binary's path. Asked per start, so a path problem is reportable, not fatal. */
  go2rtcBinary(): string
  /**
   * go2rtc came up on a new port with a new credential, or went down (`null`). Called before the
   * `streamRuntime` event goes out, so the host can authenticate the first request that follows it.
   */
  onStreamRuntime(runtime: Go2rtcRuntime | null): void
  /** Whether applying the default Views at launch is also saved (VIEW-9). False in a perf run. */
  readonly storeDefaultViews: boolean
}

/**
 * The core's services, created once at startup. The typed IPC handlers (P1.5) hand the
 * renderer a trimmed view of this and nothing more: `secrets`, `credentials` and the clients never
 * cross the contextBridge (CON-2, NFR-9) — the renderer gets trimmed models, booleans saying
 * whether a credential is stored, and loopback go2rtc names (P2.2) instead.
 */
export interface Services {
  readonly config: ConfigStore
  readonly secrets: SecretsStore
  /**
   * The host's {@link HostCrypto.keystorePlainText}: true when the secrets are kept with a built-in
   * key instead of an OS keystore (user decision, F1.0.3-4). Settings warns about it.
   */
  readonly keystorePlainText: boolean
  /** The config as loaded (or defaults). The connection manager replaces it on a console change. */
  current: Config
  /**
   * The decrypted secrets, held in memory because the API clients read them **synchronously** on
   * every request. The `setSecret`/`clearSecret` handlers update these together with
   * `secrets.set()`. Never logged, never sent to the renderer (CON-2, R5).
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

export interface Core {
  /**
   * Starts the services, then builds the connection manager and the streaming half if there are
   * services to build them from. A failed service start is logged, never thrown.
   */
  start(): Promise<void>
  /**
   * The services, or `null` until `start()` has published them (for ever if that failed or was cut
   * short by `shutdown()`). A shutdown after a finished start keeps them, for the log redactor.
   */
  services(): Services | null
  /** CON-5/CAM-1/2: the connection status and the camera inventory. `null` until built. */
  connection(): ConnectionManager | null
  /** The stream registry (P2.2). `null` until built. */
  streams(): StreamRegistry | null
  /** The go2rtc sidecar (P2.1). `null` until built; existing does not mean running. */
  go2rtc(): Go2rtcManager | null
  /** `IPC_EVENTS.streamRuntime`'s payload as of now, for a renderer that has just loaded. */
  streamRuntime(): StreamRuntime
  /** NFR-7: stop waiting out every backoff and reconnect now. */
  recover(reason: RecoverReason): void
  /** The secret values the app log redacts, as of now. Safe to call before `start()`. */
  logSecrets(): string[]
  /**
   * Stops streaming and the connection, for good: a `start()` that is still running, or comes later,
   * builds nothing. Returns at once and awaits nothing; failures are logged.
   * The host disposes its power handling first, so that no recover starts anything meanwhile.
   */
  shutdown(): void
}

/** Creates the backend without starting it: synchronous and free of side effects. */
export function createCore(ports: CorePorts): Core {
  /** Created once by `startServices`. The app log's secrets provider reads their credentials. */
  let services: Services | null = null

  /** CON-5/CAM-1/2: the connection status and the camera inventory. `null` if startup failed. */
  let connection: ConnectionManager | null = null

  /** The stream registry (P2.2). */
  let streams: StreamRegistry | null = null

  /**
   * The go2rtc sidecar (P2.1). `null` if startup failed, and the sidecar is **not** running just
   * because this exists: go2rtc starts lazily, on the first `ensureStream` (see `buildStreaming`).
   */
  let go2rtc: Go2rtcManager | null = null

  /** Set by `shutdown()`, for good. A `start()` still waiting for the disk then builds nothing. */
  let stopped = false
  /** A call, because TypeScript assumes a checked `let` is unchanged after an `await`. */
  const isStopped = (): boolean => stopped

  /** The one way out for events: everything the core pushes to the renderer passes here. */
  function emit(channel: string, payload: unknown): void {
    // QUAL-8's "refresh on camera changes", hooked here rather than in `connection.ts`: the
    // inventory event is *already* the signal — it is sent after every connect, reconnect and
    // add/remove (CAM-2) — and this sink is the one place that sees it, so the registry learns
    // about a re-read without the connection manager having to know that streams exist at all.
    // Dropping a cached URL interrupts nothing (see `StreamRegistry.invalidate`), so doing it on
    // every inventory event rather than diffing the list costs at most one GET per camera/quality
    // next time.
    if (channel === IPC_EVENTS.cameras.channel) streams?.invalidate()
    ports.emit(channel, payload)
  }

  /**
   * NFR-7: the machine woke or its network changed (`src/core/power.ts`, coalesced there).
   * Everything that waits out a backoff is told to stop waiting:
   *
   *  - the connection manager: both Protect feeds reconnect now (each still takes a rate-limit
   *    permit, R9) and a running door-state monitor reads at once and reconnects its socket —
   *    read-only, never a door action (DOOR-3/4);
   *  - go2rtc, **only if it gave up** (`failed`, after its restart budget ran out — easily done
   *    while the machine slept). Otherwise nothing: its own 5 s health poll restarts a runtime that
   *    died, and it serves loopback only, so a network change does not touch it. The renderer's
   *    `ensureStream` would also restart a `failed` one, but only once a player asks, and every
   *    player is about to (next point): starting it here saves that round.
   *  - the renderer (`IPC_EVENTS.recover`): each player forgets its backoff and retries now. A hint
   *    only; the host drops it while there is no window.
   */
  function recover(reason: RecoverReason): void {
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
      emit(IPC_EVENTS.recover.channel, payload)
    } catch (err: unknown) {
      console.error(`[power] could not tell the renderer to recover: ${message(err)}`)
    }
  }

  /**
   * Loads config, opens the secrets store and assembles everything that talks to the console: the
   * pin registry over the config's two fingerprint fields (CON-3), the shared request throttle (R9)
   * and the two API clients. The host's ports are known to this file alone: every module below
   * takes its directory, crypto, endpoint, credentials and dispatcher as parameters, which is what
   * keeps them unit-testable in plain Node (see their headers).
   *
   * **Nothing here connects.** Resolving an address and reading a pin are offline; the first
   * request happens when the user asks for one (CON-4, P1.6).
   *
   * Nothing here is fatal. A corrupt config has already been moved aside and replaced with defaults
   * by the store, and an unavailable keystore only means the user cannot save a key yet — in both
   * cases the app must still start so they can see and fix it in Settings (P1.6).
   */
  async function startServices(): Promise<void> {
    const dir = ports.dataDir
    const config = createConfigStore({ dir })
    // Before the store is first used. On Linux this is where the desktop app turns on Electron's
    // built-in key for `basic_text` and says so in Settings (user decision, F1.0.3-4,
    // src/main/secrets/linuxKeystore.ts); on macOS and Windows CON-2's no-plaintext rule is
    // unchanged.
    const { crypto, keystorePlainText } = ports.prepareCrypto()
    const secrets = createSecretsStore({ dir, crypto })

    const loaded = await config.load()
    if (loaded.source === 'recovered') {
      // config.json holds no secrets (CON-2), so this text is safe to log as is.
      console.error(`[config] ${loaded.recovery.problem}`)
    }
    if (isStopped()) return

    // The live config and the decrypted secrets. Everything below closes over these rather than
    // taking a copy, so editing the address or the key in Settings (P1.6) reaches the clients
    // without anything being rebuilt by hand.
    // VIEW-9: each mode opens on its default View, if it has one that exists. Once per process,
    // here, before the renderer can read the state, so a page reload keeps the View the user
    // switched to. Stored as the last View too, so clearing the default later reopens the View this
    // session showed, not the one before it. A failed write only costs that; a perf run writes
    // nothing.
    let current = withDefaultViewsApplied(loaded.config)
    if (current !== loaded.config && ports.storeDefaultViews) {
      await config.update(withDefaultViewsApplied).catch((err: unknown) => {
        console.error('[config] Could not store the default View as the last View:', err)
      })
      if (isStopped()) return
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
        // DOOR-0, read per call: the feature is off by default and the switch is in Settings
        // (P5.3).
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
    // leave the app with no services for the rest of the session. `current` is an accessor pair
    // over the closure variable, so a later assignment is visible to the pin store and both
    // clients.
    services = {
      config,
      secrets,
      keystorePlainText,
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
      // Write the upgraded file back once, so every later launch loads it directly. Through
      // `update` like every other write, so it cannot race one that is already queued (VIEW-6).
      console.warn(`[config] migrated from schemaVersion ${String(loaded.migratedFrom)}`)
      // A full or read-only disk only costs the next launch the same upgrade: the config in memory
      // is already the new one, and the secrets below must still be loaded.
      await config
        .update((latest) => latest)
        .catch((err: unknown) => {
          console.error('[config] Could not save the upgraded config:', err)
        })
      if (isStopped()) return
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
      if (isStopped()) return
      if (stored.status === 'unreadable' || stored.status === 'io-error') {
        console.error(`[secrets] ${stored.problem}`)
      }
      // Into the existing object, not over it: the clients hold this reference.
      Object.assign(credentials, stored.secrets)
    }

    reportConnectionReadiness(current, pins, credentials)
  }

  /**
   * P6.3: the secret values the app log redacts, read on every line so a key saved or cleared in
   * Settings is covered from the next line on: the Protect API key, the Access token, the stored
   * RTSP stream URLs and go2rtc's per-launch API credential (its Basic value, username and
   * password). The state it reads exists as soon as `createCore` returns, so this is safe to call
   * from the first line on.
   */
  function logSecrets(): string[] {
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

  /**
   * The streaming half of the core (P2.1/P2.2): the go2rtc sidecar and the stream registry, built
   * next to the connection manager and from the same live services.
   *
   * **Nothing is spawned here.** go2rtc starts lazily, on the first `ensureStream` (`registry.ts`),
   * so a user who only opens Settings never gets a sidecar — and the app never holds an upstream
   * RTSPS session nobody is watching. NFR-6 ("streams live within 5 s of launch") may later want a
   * *pre-start* as soon as a View is restored, i.e. `void go2rtc.start()` once P3's last-View
   * restore exists (P3/P6); it is deliberately not done now, because today there is no View to open
   * and the only thing a pre-start could do is spawn a process for nothing.
   */
  function buildStreaming(started: Services, manager: ConnectionManager): void {
    /**
     * The pinned console host (CON-3, R4), read per call so a mid-session address change is picked
     * up. `null` while nothing is configured: `protectEndpoint` throws a `ConsoleEndpointError`
     * then, and "no host" is exactly what R4's check must see rather than an exception (CON-1).
     */
    const consoleHost = (): string | null => {
      try {
        return protectEndpoint(started.current.console).host
      } catch {
        return null
      }
    }

    const sidecar = createGo2rtcManager({
      // ARCHITECTURE §4: the generated config lives beside config.json, and holds RTSPS URLs, so
      // the manager writes it 0600 and deletes it as soon as go2rtc has read it (SPEC §5.3).
      configDir: ports.dataDir,
      binaryPath: () => ports.go2rtcBinary(),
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

    // The port changes on every (re)start, so both the host's header filter and the renderer follow
    // the runtime instead of remembering a port (P2.1, SPEC §5.3). The runtime is deliberately
    // **not** part of `AppState` (SPEC §6.1), which is why it is pushed.
    sidecar.onRuntimeChange((runtime) => {
      ports.onStreamRuntime(runtime)
      emit(IPC_EVENTS.streamRuntime.channel, streamRuntimePayload(runtime))
    })
  }

  async function start(): Promise<void> {
    if (isStopped()) return
    // A failure here must not stop the app: the user needs Settings to fix whatever it was.
    await startServices().catch((err: unknown) => {
      console.error('[services] Failed to start:', err)
    })
    if (isStopped()) {
      // Shut down meanwhile: nothing may be built that nobody would stop.
      services = null
      return
    }
    // Creating the manager connects nothing: it only derives its status from the config and the
    // stored pins, which are offline reads. The one launch-time connect is the host's call to
    // `connectOnLaunch()`, and only for a console a previous session connected to successfully
    // (CON-4, R9).
    const started = services
    if (started === null) return
    connection = createConnectionManager({
      services: started,
      emit,
      log: (line) => {
        console.log(`[connection] ${line}`)
      },
      // DOOR-5: `<logsDir>/unlock.log`, one JSON line per attempt. Its write failures go to
      // `console.error('[unlock-log] …')` and never change an unlock's answer.
      unlockLog: createUnlockLog({ dir: ports.logsDir }),
      // DOOR-6: only ever called while the door-state monitor runs (Access on, token stored, and
      // the Live screen watching a linked door or the Doors screen open).
      openDoorNotifications: (handlers) => openDoorNotifications(started, handlers),
    })
    // P2.1/P2.2, after the connection manager because the registry reads its cached inventory.
    buildStreaming(started, connection)
  }

  function shutdown(): void {
    stopped = true
    // References first, so nothing that still runs finds them and starts something again.
    const manager = connection
    connection = null
    const sidecar = go2rtc
    go2rtc = null
    // The registry only holds caches; the sidecar is a process, so it is the one that has to be
    // told. Not awaited, failure logged, like the connection shutdown below and for the same
    // reason: the host is quitting and must not be held up, and the manager SIGKILLs the child
    // after its grace period anyway (P2.1).
    streams?.shutdown()
    streams = null
    void sidecar?.stop().catch((err: unknown) => {
      console.error('[go2rtc] Shutdown failed:', err)
    })
    // Not awaited: what is left to do — closing the devices socket and the pinned Agents — only
    // matters while the process lives. A failure is logged rather than allowed to hold up the quit.
    void manager?.shutdown().catch((err: unknown) => {
      console.error('[connection] Shutdown failed:', err)
    })
  }

  return {
    start,
    services: () => services,
    connection: () => connection,
    streams: () => streams,
    go2rtc: () => go2rtc,
    streamRuntime: () => streamRuntimePayload(go2rtc?.runtime() ?? null),
    recover,
    logSecrets,
    shutdown,
  }
}

/** `IPC_EVENTS.streamRuntime`'s payload for a runtime (SPEC §6.1). */
function streamRuntimePayload(runtime: Go2rtcRuntime | null): StreamRuntime {
  return runtime === null
    ? STREAM_RUNTIME_DOWN
    : { state: 'up', port: runtime.port, epoch: runtime.epoch }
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
    // NFR-7 (P6.2): a wake or a network change cuts its backoff short
    // (`ConnectionManager.recover`).
    reconnectNow: () => {
      socket.reconnectNow()
    },
  }
}

/** An error's message, for a log line. Never a secret: these errors are built from config. */
function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
