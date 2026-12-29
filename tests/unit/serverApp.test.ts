// F2.0.0-2: the server as a whole (src/server/app.ts), started and stopped on a temp folder, plus the
// wake detection and the health check.
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ipcFail, type ConnectionPhase, type IpcErrorKind } from '@shared/ipc'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCore } from '../../src/core/core'
import { CONFIG_SCHEMA_VERSION, ConfigSchema } from '../../src/core/config/schema'
import { createSecretsStore } from '../../src/core/secrets/secrets'
import { createApp, type App } from '../../src/server/app'
import type { ServerEnv } from '../../src/server/env'
import { isHealthy } from '../../src/server/healthcheck'
import { createKeyCrypto } from '../../src/server/keyCrypto'
import { FIRST_RETRY_MS, createLaunchConnect, MAX_RETRY_MS } from '../../src/server/launchConnect'
import { DAY_MS, SETTLED_MS, startRenewal } from '../../src/server/renewal'
import { createSleepMonitor, JUMP_MS, TICK_MS } from '../../src/server/sleepMonitor'
import { TEST_KEY, testLog } from './serverHarness'

let dir: string
let env: ServerEnv
let apps: App[]
beforeEach(async () => {
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined)
  }
  dir = await mkdtemp(join(tmpdir(), 'ow-app-'))
  await mkdir(join(dir, 'web'))
  await writeFile(join(dir, 'web/index.html'), 'page')
  env = {
    dataDir: join(dir, 'data'),
    keyFile: '',
    hosts: ['overwatch.test'],
    port: 0,
    publicPort: 8444,
    webDir: join(dir, 'web'),
    go2rtc: '/nonexistent/go2rtc',
  }
  apps = []
})
afterEach(async () => {
  await Promise.all(apps.map((app) => app.stop()))
  vi.useRealTimers()
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

function make(overrides: { env?: Partial<ServerEnv>; key?: string } = {}) {
  const log = testLog()
  const printed: string[] = []
  const app = createApp({
    env: { ...env, ...overrides.env },
    crypto: createKeyCrypto(overrides.key ?? TEST_KEY),
    appVersion: '0.0.0-test',
    log,
    print: (text) => printed.push(text),
  })
  apps.push(app)
  return { app, log, printed }
}

/** Every file under the data folder with its bytes. */
async function snapshot(): Promise<Record<string, string>> {
  const files: Record<string, string> = {}
  for (const entry of await readdir(env.dataDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    files[path] = (await readFile(path)).toString('base64')
  }
  return files
}

describe('start', () => {
  it('serves, says where, and prints a setup code that is not in the log', async () => {
    const { app, log, printed } = make()
    const port = (await app.start()) ?? 0
    expect(await isHealthy({ ...env, port })).toBe(true)
    const code = /[2-9A-Z]{4}-[2-9A-Z]{4}/.exec(printed.join())?.[0]
    expect(code).toBeDefined()
    expect(printed.join()).toContain('https://overwatch.test:8444 ')
    expect(log.lines.join('\n')).toMatch(/SHA-256 fingerprint ([0-9A-F]{2}:){31}/)
    expect(log.lines.join('\n')).not.toContain(code)

    const started = Date.now()
    await app.stop()
    expect(Date.now() - started).toBeLessThan(5000)
    expect(await isHealthy({ ...env, port })).toBe(false)
  })

  it('prints no setup code once there is an Editor', async () => {
    const device = {
      id: '00000000-0000-4000-8000-000000000001',
      name: 'e',
      role: 'editor',
      tokenHash: 'a'.repeat(64),
      pairedAt: 1,
      lastSeenAt: 1,
      lastViews: {},
    }
    await mkdir(env.dataDir)
    await writeFile(
      join(env.dataDir, 'devices.json'),
      JSON.stringify({ version: 1, devices: [device] }),
    )
    const { app, printed } = make()
    await app.start()
    expect(printed).toEqual([])
  })

  it('refuses the wrong key and changes nothing', async () => {
    const first = make()
    await first.app.start()
    await first.app.stop()
    const store = createSecretsStore({ dir: env.dataDir, crypto: createKeyCrypto(TEST_KEY) })
    await store.set('protectApiKey', 'the-key')
    const before = await snapshot()
    const wrong = make({ key: 'z'.repeat(40) })
    await expect(wrong.app.start()).rejects.toThrow(/secrets\.bin cannot be opened/)
    expect(await snapshot()).toEqual(before)
    expect(wrong.app.core.services()).toBeNull()

    // Also with nothing but the certificates to tell by.
    await rm(join(env.dataDir, 'secrets.bin'))
    await expect(make({ key: 'z'.repeat(40) }).app.start()).rejects.toThrow(/ca\.key\.enc/)
  })

  it('refuses settings from a newer version and changes nothing', async () => {
    const newer = JSON.stringify({ schemaVersion: CONFIG_SCHEMA_VERSION + 1, views: ['kept'] })
    await mkdir(env.dataDir)
    await writeFile(join(env.dataDir, 'config.json'), newer)
    const before = await snapshot()
    const { app } = make()
    await expect(app.start()).rejects.toThrow(/config\.json was written by a newer/)
    expect(await snapshot()).toEqual(before)
    expect(app.core.services()).toBeNull()
  })

  it('still starts with damaged settings, and keeps the file', async () => {
    await mkdir(env.dataDir)
    await writeFile(join(env.dataDir, 'config.json'), 'not json')
    expect(await make().app.start()).toBeGreaterThan(0)
    const aside = (await readdir(env.dataDir)).find((name) => name.startsWith('config.corrupt'))
    expect(await readFile(join(env.dataDir, aside ?? ''), 'utf8')).toBe('not json')
  })

  it('says plainly what is wrong with the port, the web files and the data folder', async () => {
    const taken = createServer()
    await new Promise<void>((resolve) => taken.listen(0, resolve))
    const { port } = taken.address() as AddressInfo
    await expect(make({ env: { port } }).app.start()).rejects.toThrow(/already in use/)
    taken.close()
    const noWeb = make({ env: { webDir: join(dir, 'nothing') } })
    await expect(noWeb.app.start()).rejects.toThrow(/OVERWATCH_WEB_DIR/)
    const noData = make({ env: { dataDir: join(dir, 'web/index.html/data') } })
    await expect(noData.app.start()).rejects.toThrow(/data folder/)
  })

  it('does not listen when it was stopped meanwhile', async () => {
    const log = testLog()
    const app: App = createApp(
      { env, crypto: createKeyCrypto(TEST_KEY), appVersion: '0', log, print: () => undefined },
      (ports) => {
        const core = createCore(ports)
        return {
          ...core,
          start: async () => {
            await Promise.all([core.start(), app.stop()])
          },
        }
      },
    )
    expect(await app.start()).toBeNull()
    expect(log.lines.join()).not.toMatch(/ready at/)
  })
})

it('a wall clock that jumps is a wake, and only then', () => {
  vi.useFakeTimers()
  let slept = 0
  const monitor = createSleepMonitor(() => Date.now() + slept)
  const resumed = vi.fn()
  const suspended = vi.fn()
  monitor.on('resume', resumed)
  monitor.on('suspend', suspended)
  vi.advanceTimersByTime(10 * TICK_MS)
  slept = JUMP_MS - TICK_MS - 1
  vi.advanceTimersByTime(TICK_MS)
  slept -= 60_000 // The clock was set back.
  vi.advanceTimersByTime(TICK_MS)
  expect(resumed).not.toHaveBeenCalled()
  slept += 60 * 60 * 1000
  vi.advanceTimersByTime(3 * TICK_MS)
  expect(resumed).toHaveBeenCalledTimes(1)
  monitor.removeListener('resume', resumed)
  slept += 60 * 60 * 1000
  vi.advanceTimersByTime(TICK_MS)
  expect(resumed).toHaveBeenCalledTimes(1)
  expect(suspended).not.toHaveBeenCalled()
  monitor.stop()
})

it('a clock that is set, forward or back, is a jump, and time passing is not', () => {
  vi.useFakeTimers()
  let set = 0
  const monitor = createSleepMonitor(() => Date.now() + set)
  const jumped = vi.fn()
  const forget = monitor.onClockJump(jumped)
  vi.advanceTimersByTime(10 * TICK_MS)
  expect(jumped).not.toHaveBeenCalled()
  set = -JUMP_MS
  vi.advanceTimersByTime(3 * TICK_MS)
  expect(jumped).toHaveBeenCalledTimes(1)
  set += JUMP_MS
  vi.advanceTimersByTime(3 * TICK_MS)
  expect(jumped).toHaveBeenCalledTimes(2)
  forget()
  set += 10 * JUMP_MS
  vi.advanceTimersByTime(TICK_MS)
  expect(jumped).toHaveBeenCalledTimes(2)
  monitor.stop()
})

it('checks the certificates at a clock jump, when it has settled, and daily', async () => {
  vi.useFakeTimers()
  let jump = (): void => undefined
  const renew = vi.fn(() => Promise.resolve(true))
  const use = vi.fn()
  const log = testLog()
  const pair = { key: 'k', cert: 'c' }
  const stop = startRenewal({
    certificates: { renew, server: () => pair },
    use,
    log,
    monitor: {
      onClockJump: (listener) => {
        jump = listener
        return () => undefined
      },
    },
  })
  await vi.advanceTimersByTimeAsync(SETTLED_MS - 1)
  expect(renew).not.toHaveBeenCalled()
  jump()
  await vi.advanceTimersByTimeAsync(SETTLED_MS - 1)
  expect(renew.mock.calls).toEqual([['jumped']])
  expect(use).toHaveBeenCalledWith(pair)
  renew.mockRejectedValueOnce(new Error('EACCES'))
  await vi.advanceTimersByTimeAsync(1)
  expect(renew.mock.calls).toEqual([['jumped'], ['settled']])
  expect(log.lines.join()).toMatch(/could not be renewed/)
  await vi.advanceTimersByTimeAsync(DAY_MS)
  expect(renew).toHaveBeenCalledTimes(3)
  stop()
  await vi.advanceTimersByTimeAsync(2 * DAY_MS)
  expect(renew).toHaveBeenCalledTimes(3)
})

describe('the launch connect', () => {
  function rig() {
    vi.useFakeTimers()
    let phase: ConnectionPhase = 'idle'
    let error: ReturnType<typeof failure> | null = null
    const state = { wanted: true }
    const connectOnLaunch = vi.fn(() => Promise.resolve())
    const launch = createLaunchConnect({
      manager: () => ({
        connectOnLaunch,
        status: () => ({ protect: { phase, error } }) as never,
      }),
      wanted: () => state.wanted,
    })
    const set = (
      next: ConnectionPhase,
      kind: IpcErrorKind | null = null,
      retryable = true,
    ): void => {
      phase = next
      error = kind === null ? null : failure(kind, retryable)
      launch.statusChanged()
    }
    return { launch, connectOnLaunch, state, set }
  }
  const failure = (kind: IpcErrorKind, retryable: boolean) => {
    const result = ipcFail(kind, 'x', { retryable })
    if (result.ok) throw new Error('not a failure')
    return result.error
  }

  it('is repeated, ever slower up to a minute, until it works', () => {
    const { set, connectOnLaunch } = rig()
    let expected = 0
    for (const wait of [FIRST_RETRY_MS, 10_000, 20_000, 40_000, MAX_RETRY_MS, MAX_RETRY_MS]) {
      set('connecting')
      set('error', 'network')
      vi.advanceTimersByTime(wait - 1)
      expect(connectOnLaunch).toHaveBeenCalledTimes(expected)
      vi.advanceTimersByTime(1)
      expected += 1
      expect(connectOnLaunch).toHaveBeenCalledTimes(expected)
    }
    set('connecting')
    set('connected')
    vi.advanceTimersByTime(10 * MAX_RETRY_MS)
    expect(connectOnLaunch).toHaveBeenCalledTimes(expected)
  })

  it('is not repeated once something else connected, changed the setup or stopped the server', () => {
    const { set, connectOnLaunch, state, launch } = rig()
    set('error', 'network')
    set('connecting')
    set('connected')
    vi.advanceTimersByTime(MAX_RETRY_MS)
    set('error', 'timeout')
    set('idle')
    vi.advanceTimersByTime(MAX_RETRY_MS)
    set('error', 'network')
    state.wanted = false // Another mode, console address or key.
    vi.advanceTimersByTime(MAX_RETRY_MS)
    state.wanted = true
    set('error', 'network')
    launch.stop()
    set('error', 'network')
    vi.advanceTimersByTime(MAX_RETRY_MS)
    expect(connectOnLaunch).not.toHaveBeenCalled()
  })

  it.each<IpcErrorKind>(['auth', 'pin-mismatch', 'pin-required', 'not-configured'])(
    'is not repeated after %s',
    (kind) => {
      const { set, connectOnLaunch } = rig()
      set('error', kind, false)
      vi.advanceTimersByTime(MAX_RETRY_MS)
      expect(connectOnLaunch).not.toHaveBeenCalled()
    },
  )

  it('is repeated by the server itself, against a console that is not up yet', async () => {
    const notUp = createServer((socket) => socket.destroy())
    await new Promise<void>((resolve) => notUp.listen(0, '127.0.0.1', resolve))
    const { port } = notUp.address() as AddressInfo
    await mkdir(env.dataDir)
    const store = createSecretsStore({ dir: env.dataDir, crypto: createKeyCrypto(TEST_KEY) })
    await store.set('protectApiKey', 'the-key')
    const fingerprint = Array.from({ length: 32 }, () => 'AB').join(':')
    await writeFile(
      join(env.dataDir, 'config.json'),
      JSON.stringify(
        ConfigSchema.parse({
          schemaVersion: CONFIG_SCHEMA_VERSION,
          console: {
            host: `127.0.0.1:${String(port)}`,
            certFingerprint: fingerprint,
            connectOnLaunch: true,
          },
        }),
      ),
    )
    const realSetTimeout = globalThis.setTimeout
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((run, ms) =>
      realSetTimeout(run, ms === FIRST_RETRY_MS ? 20 : ms),
    )
    const { app } = make()
    try {
      await app.start()
      const manager = app.core.connection()
      if (manager === null) throw new Error('no manager')
      const retried = vi.spyOn(manager, 'connectOnLaunch')
      await vi.waitFor(
        () => {
          expect(retried).toHaveBeenCalled()
          expect(manager.status().protect.error?.kind).toBe('network')
        },
        { timeout: 4000 },
      )
    } finally {
      await app.stop()
      notUp.close()
    }
  })
})
