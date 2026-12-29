// Puts the server together: the desktop app's backend (src/core) with this host's ports, and the
// HTTPS door in front of it. Nothing here reads the environment or ends the process (./main.ts).
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { IPC_EVENTS } from '@shared/ipc'
import { createCore, type Core, type CorePorts } from '../core/core'
import { errorCode } from '../core/fs/atomic'
import { createPower } from '../core/power'
import { SECRETS_FILE_NAME, type CryptoPort } from '../core/secrets/secrets'
import { createCalls } from './calls'
import { encryptedTlsFiles, openCertificates } from './certificates'
import { assertConfigNotNewer } from './configVersion'
import { openDeviceStore, type DeviceStore } from './devices'
import type { ServerEnv } from './env'
import { hostUrl } from './hosts'
import { createHttpServer, type HttpServer } from './httpServer'
import { createLaunchConnect, type LaunchConnect } from './launchConnect'
import { assertKeyOpens } from './keyCrypto'
import type { ServerLog } from './log'
import { createPairing } from './pairing'
import { startRenewal } from './renewal'
import { createSleepMonitor, NO_DISPLAY } from './sleepMonitor'
import { StartupError } from './startupError'
import { loadStaticFiles } from './staticFiles'

/** go2rtc gets this long to stop by itself; the whole shutdown must stay under 5 s. */
const GO2RTC_STOP_MS = 3_000
const HTTP_STOP_MS = 1_500
/** After the HTTP server has closed. */
const DEVICES_STOP_MS = 1_000

export function logsDirOf(dataDir: string): string {
  return join(dataDir, 'logs')
}

export interface AppOptions {
  readonly env: ServerEnv
  readonly crypto: CryptoPort
  readonly appVersion: string
  readonly log: ServerLog
  /** Shows text to whoever has the host's terminal, and never puts it in the app log. */
  readonly print: (text: string) => void
}

export interface App {
  /** The backend, whose `logSecrets()` the app log needs from the first line on. */
  readonly core: Core
  /** Resolves to the port, or to `null` if `stop()` came first. Rejects with a `StartupError`. */
  start(): Promise<number | null>
  /** Takes under 5 s. Never rejects. */
  stop(): Promise<void>
}

/** Synchronous and free of side effects, like `createCore`. */
export function createApp(
  options: AppOptions,
  makeCore: (ports: CorePorts) => Core = createCore,
): App {
  const { env, crypto, log } = options
  let http: HttpServer | null = null
  let devices: DeviceStore | null = null
  let launch: LaunchConnect | null = null
  let stopping = false
  const cleanups: (() => void)[] = []

  const core = makeCore({
    dataDir: env.dataDir,
    logsDir: logsDirOf(env.dataDir),
    prepareCrypto: () => ({ crypto, keystorePlainText: false }),
    emit: (channel, payload) => {
      http?.broadcast(channel, payload)
      if (channel === IPC_EVENTS.connection.channel) launch?.statusChanged()
    },
    go2rtcBinary: () => env.go2rtc,
    // The video proxy reads the port and the credential per connection.
    onStreamRuntime: () => undefined,
    // Each device has its own last View, so there is nothing to store at start.
    storeDefaultViews: false,
  })

  async function start(): Promise<number | null> {
    try {
      await mkdir(env.dataDir, { recursive: true, mode: 0o700 })
    } catch (err) {
      throw new StartupError(
        `The data folder ${env.dataDir} cannot be used (error ${errorCode(err) ?? 'unknown'}).`,
      )
    }
    // Before anything that could write over a file this key does not open.
    await assertKeyOpens(crypto, [
      join(env.dataDir, SECRETS_FILE_NAME),
      ...encryptedTlsFiles(env.dataDir),
    ])
    await assertConfigNotNewer(env.dataDir)
    const files = await loadStaticFiles(env.webDir)
    const certificates = await openCertificates({
      dataDir: env.dataDir,
      hosts: env.hosts,
      crypto,
      log,
    })
    log.info(
      '[tls] certificate for devices to trust: /ca.crt, SHA-256 fingerprint ' +
        certificates.authority().fingerprint256,
    )
    const store = await openDeviceStore({ dataDir: env.dataDir, log })
    devices = store
    const pairing = createPairing({ dataDir: env.dataDir, log })

    await core.start()
    if (stopping) return null

    const server = createHttpServer({
      core,
      calls: createCalls({ core, devices: store, appVersion: options.appVersion, log }),
      devices: store,
      pairing,
      certificates,
      files,
      hosts: env.hosts,
      publicUrl: hostUrl(env.hosts[0], env.publicPort),
      log,
    })
    http = server
    let port: number
    try {
      port = await server.listen(env.port)
    } catch (err) {
      const code = errorCode(err)
      throw new StartupError(
        code === 'EADDRINUSE'
          ? `Port ${String(env.port)} is already in use. Set OVERWATCH_PORT to another one.`
          : `Port ${String(env.port)} cannot be opened (error ${code ?? 'unknown'}).`,
      )
    }
    // `stop()` ran while the port was being opened, and has closed it or is about to.
    if (stopping as boolean) return null

    const monitor = createSleepMonitor()
    const stopRenewal = startRenewal({
      certificates,
      use: (pair) => {
        server.setCertificate(pair)
      },
      monitor,
      log,
    })
    const power = createPower({
      blocker: NO_DISPLAY,
      monitor,
      // A container sees its own network, not the host's, so there is nothing to poll.
      networkPollMs: 0,
      recover: (reason) => {
        core.recover(reason)
      },
      log: (line) => {
        log.info(`[power] ${line}`)
      },
    })
    const connecting = createLaunchConnect({
      manager: () => core.connection(),
      wanted: () => {
        const config = core.services()?.current
        return config?.mode === 'protect' && config.console.connectOnLaunch
      },
    })
    launch = connecting
    cleanups.push(() => {
      connecting.stop()
      stopRenewal()
      power.dispose()
      monitor.stop()
    })

    if (core.services()?.current.mode !== 'rtsp') void core.connection()?.connectOnLaunch()

    log.info(
      `[app] ready at ${env.hosts.map((host) => hostUrl(host, env.publicPort)).join(', ')} (listening on ${String(port)})`,
    )
    if (!store.hasEditor()) {
      const { code } = pairing.createCode('editor')
      options.print(setupCodeText(code, env))
    }
    return port
  }

  async function stop(): Promise<void> {
    stopping = true
    // Power first, so that no recover starts anything while the rest goes down.
    for (const cleanup of cleanups.splice(0)) cleanup()
    const sidecar = core.go2rtc()
    const pid = sidecar?.pid() ?? null
    core.shutdown()
    await Promise.all([
      within(HTTP_STOP_MS, http?.close()).then(() => within(DEVICES_STOP_MS, devices?.close())),
      within(GO2RTC_STOP_MS, sidecar?.stop()).then((stopped) => {
        if (stopped || pid === null) return
        log.warn('[app] go2rtc did not stop in time and was ended')
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // It has just exited.
        }
      }),
    ])
  }

  return { core, start, stop }
}

export function setupCodeText(code: string, env: Pick<ServerEnv, 'hosts' | 'publicPort'>): string {
  return (
    `\nTo pair the first device, open ${hostUrl(env.hosts[0], env.publicPort)} on it and enter this setup code:\n\n` +
    `    ${code}\n\n` +
    'It works once, for 10 minutes, and makes that device an Editor.\n' +
    'For a new code: docker compose exec overwatch node /app/server/index.js setup-code\n\n'
  )
}

/** Whether `work` ended, well or badly, before the time was up. */
async function within(ms: number, work: Promise<unknown> | undefined): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(resolve, ms, false)
  })
  const done = Promise.resolve(work).then(
    () => true,
    () => true,
  )
  const ended = await Promise.race([done, timeout])
  clearTimeout(timer)
  return ended
}
