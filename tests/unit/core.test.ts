// F2.0.0-1: `createCore` (src/core/core.ts), the Electron-free backend assembled from its parts.
//
// The parts have their own tests; this one covers what the assembly promises a host: nothing happens
// before `start()`, no startup problem is fatal, stored secrets are loaded but never printed, and
// `recover` / `shutdown` are safe at any moment. The real modules run on a temp folder with a fake
// keystore. Only process spawning and `undici`'s fetch are replaced, so that no test can start
// go2rtc or reach a network, and so that "nothing was spawned or sent" can be asserted.
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { format } from 'node:util'
import { IPC_EVENTS } from '@shared/ipc'
import { STREAM_RUNTIME_DOWN } from '@shared/streams'
import { fetch as undiciFetch } from 'undici'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CONFIG_FILE_NAME } from '../../src/core/config/store'
import { ConfigSchema, CONFIG_SCHEMA_VERSION, defaultConfig } from '../../src/core/config/schema'
import { createCore, type Core, type CorePorts } from '../../src/core/core'
import {
  createSecretsStore,
  SECRETS_FILE_NAME,
  type CryptoPort,
} from '../../src/core/secrets/secrets'

vi.mock('node:child_process', () => ({ spawn: vi.fn(), execFile: vi.fn() }))
vi.mock('undici', async (importOriginal) => ({
  ...(await importOriginal<typeof import('undici')>()),
  fetch: vi.fn(() => Promise.reject(new Error('no network in this test'))),
}))

/** Runs before every write of config.json; reject to fail the write. */
const beforeConfigWrite = vi.hoisted(() => vi.fn(() => Promise.resolve()))
vi.mock('../../src/core/fs/atomic', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/core/fs/atomic')>()
  return {
    ...original,
    writeFileAtomic: async (...args: Parameters<typeof original.writeFileAtomic>) => {
      if (args[0].endsWith('config.json')) await beforeConfigWrite()
      await original.writeFileAtomic(...args)
    },
  }
})

const API_KEY = 'vp-test-api-key-NEVER-LOG-THIS'
const ACCESS_TOKEN = 'vp-test-access-token-NEVER-LOG-THIS'
const STREAM_ID = 'rtsp-00000000-0000-4000-8000-000000000001'
const RTSP_HIGH = 'rtsp://viewer:NEVER-LOG-THIS@192.0.2.20:554/high'
const RTSP_LOW = 'rtsps://192.0.2.20:7441/NEVER-LOG-THIS-low'
/** In every secret above, so one search finds any of them, whole or in part. */
const SECRET_MARK = 'NEVER-LOG-THIS'

/** Reversible, not readable: the bytes on disk are not the plaintext. */
function fakeCrypto(overrides: Partial<CryptoPort> = {}): CryptoPort {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plainText) => Buffer.from(plainText, 'utf8').reverse(),
    decryptString: (encrypted) => Buffer.from(encrypted).reverse().toString('utf8'),
    ...overrides,
  }
}

let root: string
let dataDir: string
let logsDir: string
/** Every console line, whatever the method, formatted as Node would print it. */
let lines: { method: string; text: string }[]
let cores: Core[]

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'vp-core-'))
  dataDir = root
  logsDir = join(root, 'logs')
  lines = []
  cores = []
  vi.mocked(spawn).mockClear()
  beforeConfigWrite.mockClear()
  vi.mocked(execFile).mockClear()
  vi.mocked(undiciFetch).mockClear()
  for (const method of ['debug', 'log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push({ method, text: format(...args) })
    })
  }
})

afterEach(async () => {
  for (const core of cores) core.shutdown()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
  // CON-2/NFR-9, whatever the test did: no secret reached the console and nothing left the process.
  expect(lines.filter((line) => line.text.includes(SECRET_MARK))).toEqual([])
  expect(spawn).not.toHaveBeenCalled()
  expect(execFile).not.toHaveBeenCalled()
  expect(undiciFetch).not.toHaveBeenCalled()
})

function setup(overrides: Partial<CorePorts> = {}) {
  const emit = vi.fn<CorePorts['emit']>(overrides.emit)
  const ports = {
    dataDir,
    logsDir,
    prepareCrypto: vi.fn<CorePorts['prepareCrypto']>(() => ({
      crypto: fakeCrypto(),
      keystorePlainText: false,
    })),
    go2rtcBinary: vi.fn<CorePorts['go2rtcBinary']>(() => '/nonexistent/go2rtc'),
    onStreamRuntime: vi.fn<CorePorts['onStreamRuntime']>(),
    storeDefaultViews: true,
    ...overrides,
    emit,
  }
  const core = createCore(ports)
  cores.push(core)
  return { core, ports }
}

function errors(): string {
  return lines
    .filter((line) => line.method === 'error')
    .map((line) => line.text)
    .join('\n')
}

const configPath = (): string => join(dataDir, CONFIG_FILE_NAME)

async function writeConfig(settings: Record<string, unknown>): Promise<string> {
  const config = ConfigSchema.parse({ schemaVersion: CONFIG_SCHEMA_VERSION, ...settings })
  const text = `${JSON.stringify(config, null, 2)}\n`
  await writeFile(configPath(), text)
  return text
}

async function storeSecrets(): Promise<void> {
  const store = createSecretsStore({ dir: dataDir, crypto: fakeCrypto() })
  await store.set('protectApiKey', API_KEY)
  await store.set('accessToken', ACCESS_TOKEN)
  await store.setRtspUrls(STREAM_ID, { high: RTSP_HIGH, low: RTSP_LOW })
}

function expectNothingBuilt(core: Core): void {
  expect(core.connection()).toBeNull()
  expect(core.streams()).toBeNull()
  expect(core.go2rtc()).toBeNull()
  expect(core.streamRuntime()).toEqual(STREAM_RUNTIME_DOWN)
}

describe('before start()', () => {
  it('has no side effects: no port is called, nothing is written and nothing is logged', async () => {
    const { ports } = setup({ dataDir: join(root, 'data') })
    // Lets anything the constructor might have left running show itself.
    await new Promise((done) => setTimeout(done, 10))

    expect(ports.prepareCrypto).not.toHaveBeenCalled()
    expect(ports.emit).not.toHaveBeenCalled()
    expect(ports.go2rtcBinary).not.toHaveBeenCalled()
    expect(ports.onStreamRuntime).not.toHaveBeenCalled()
    expect(await readdir(root)).toEqual([])
    expect(lines).toEqual([])
  })

  it('answers every getter: null, no log secrets, and a stream runtime that is down', () => {
    const { core } = setup()
    expect(core.services()).toBeNull()
    expectNothingBuilt(core)
    expect(core.logSecrets()).toEqual([])
  })
})

describe('start() on an empty folder', () => {
  it('builds every part, with defaults, and leaves go2rtc and the folder alone', async () => {
    const { core, ports } = setup({ dataDir: join(root, 'data') })
    await core.start()

    expect(core.services()?.current).toEqual(defaultConfig())
    expect(core.services()?.credentials).toEqual({})
    expect(core.connection()?.status()).toBeDefined()
    expect(core.streams()).not.toBeNull()
    expect(core.go2rtc()?.state()).toBe('stopped')
    expect(core.go2rtc()?.pid()).toBeNull()
    expect(core.streamRuntime()).toEqual(STREAM_RUNTIME_DOWN)
    expect(core.logSecrets()).toEqual([])

    expect(ports.prepareCrypto).toHaveBeenCalledTimes(1)
    expect(ports.go2rtcBinary).not.toHaveBeenCalled()
    expect(ports.onStreamRuntime).not.toHaveBeenCalled()
    expect(await readdir(root)).toEqual([])
    expect(errors()).toBe('')
  })

  it.each([true, false])('passes keystorePlainText %s through', async (keystorePlainText) => {
    const { core } = setup({ prepareCrypto: () => ({ crypto: fakeCrypto(), keystorePlainText }) })
    await core.start()
    expect(core.services()?.keystorePlainText).toBe(keystorePlainText)
  })
})

describe('a startup problem is logged, never fatal', () => {
  it('starts without a keystore, reading no secret', async () => {
    await storeSecrets()
    const decryptString = vi.fn(() => '{}')
    const crypto = fakeCrypto({ isEncryptionAvailable: () => false, decryptString })
    const { core } = setup({ prepareCrypto: () => ({ crypto, keystorePlainText: false }) })
    await core.start()

    expect(core.services()?.credentials).toEqual({})
    expect(core.connection()).not.toBeNull()
    expect(core.streams()).not.toBeNull()
    expect(core.go2rtc()).not.toBeNull()
    expect(decryptString).not.toHaveBeenCalled()
    expect(errors()).toContain('[secrets] The OS keystore is unavailable')
  })

  it('resolves with nothing built when prepareCrypto throws, and stays safe to use', async () => {
    const { core, ports } = setup({
      prepareCrypto: () => {
        throw new Error('no crypto here')
      },
    })
    await expect(core.start()).resolves.toBeUndefined()

    expect(core.services()).toBeNull()
    expectNothingBuilt(core)
    expect(core.logSecrets()).toEqual([])
    expect(errors()).toContain('[services] Failed to start:')
    expect(errors()).toContain('no crypto here')

    expect(() => {
      core.recover('resume')
    }).not.toThrow()
    expect(ports.emit).toHaveBeenCalledWith(IPC_EVENTS.recover.channel, { reason: 'resume' })
    expect(() => {
      core.shutdown()
    }).not.toThrow()
  })

  it('replaces a corrupt config.json with defaults and keeps the bad file', async () => {
    await writeFile(configPath(), '{ not json')
    const { core } = setup()
    await core.start()

    expect(core.services()?.current).toEqual(defaultConfig())
    expect(core.connection()).not.toBeNull()
    expect(errors()).toContain('[config] config.json is not valid JSON')
    const files = await readdir(dataDir)
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(/^config\.corrupt-.*\.json$/)
    expect(await readFile(join(dataDir, files[0] ?? ''), 'utf8')).toBe('{ not json')
  })
})

/** A config from schemaVersion 1, which `load()` upgrades and `start()` writes back. */
async function writeOldConfig(): Promise<string> {
  const text = JSON.stringify({ schemaVersion: 1, console: { host: '192.0.2.10' }, views: [] })
  await writeFile(configPath(), text)
  return text
}

describe('an upgraded config', () => {
  it('is written back once', async () => {
    await writeOldConfig()
    const { core } = setup()
    await core.start()
    const stored = ConfigSchema.parse(JSON.parse(await readFile(configPath(), 'utf8')))
    expect(stored.schemaVersion).toBe(CONFIG_SCHEMA_VERSION)
    expect(errors()).toBe('')
  })

  it('that cannot be written back is logged, and the secrets are still loaded', async () => {
    await storeSecrets()
    const before = await writeOldConfig()
    beforeConfigWrite.mockRejectedValueOnce(new Error('ENOSPC: no space left'))
    const { core } = setup()
    await core.start()

    expect(errors()).toMatch(/\[config\] Could not save the upgraded config:.*ENOSPC/)
    expect(errors()).not.toContain('[services]')
    expect(await readFile(configPath(), 'utf8')).toBe(before)
    expect(core.services()?.current.schemaVersion).toBe(CONFIG_SCHEMA_VERSION)
    expect(core.services()?.current.console.host).toBe('192.0.2.10')
    expect(core.services()?.credentials.protectApiKey).toBe(API_KEY)
    expect(core.connection()).not.toBeNull()
    expect(core.streams()).not.toBeNull()
  })
})

describe('stored secrets (CON-2, NFR-9)', () => {
  it('are loaded into the credentials and listed for the log redactor', async () => {
    await storeSecrets()
    await writeConfig({
      console: { host: '192.0.2.10', accessEnabled: true },
      rtsp: { streams: [{ id: STREAM_ID, name: 'Garage' }] },
    })
    const { core } = setup()
    await core.start()

    expect(core.services()?.credentials).toEqual({
      protectApiKey: API_KEY,
      accessToken: ACCESS_TOKEN,
      rtspUrls: { [STREAM_ID]: { high: RTSP_HIGH, low: RTSP_LOW } },
    })
    expect(core.logSecrets().sort()).toEqual([API_KEY, ACCESS_TOKEN, RTSP_HIGH, RTSP_LOW].sort())
    // The lines that talk about the credentials were printed, and `afterEach` finds no value there.
    const printed = lines.map((line) => line.text).join('\n')
    expect(printed).toMatch(/\[protect\] .*API key stored/)
    expect(printed).toMatch(/\[access\] .*token stored/)
  })

  it('follow a key saved or cleared after the start', async () => {
    const { core } = setup()
    await core.start()
    const credentials = core.services()?.credentials
    if (credentials === undefined) throw new Error('no services')
    credentials.protectApiKey = API_KEY
    expect(core.logSecrets()).toEqual([API_KEY])
    delete credentials.protectApiKey
    expect(core.logSecrets()).toEqual([])
  })

  it.each<[string, Partial<CryptoPort>]>([
    [
      'a keystore error that quotes the plaintext',
      {
        decryptString: () => {
          throw new Error(`bad blob: ${API_KEY}`)
        },
      },
    ],
    ['a decrypted text that is not JSON', { decryptString: () => `garbage ${API_KEY}` }],
  ])('are not printed by %s', async (_name, overrides) => {
    await storeSecrets()
    const { core } = setup({
      prepareCrypto: () => ({ crypto: fakeCrypto(overrides), keystorePlainText: false }),
    })
    await core.start()
    expect(errors()).toContain(`[secrets] ${SECRETS_FILE_NAME}`)
    expect(core.services()?.credentials).toEqual({})
    expect(core.connection()).not.toBeNull()
  })
})

describe('the default View at launch (VIEW-9)', () => {
  const view = (id: string) => ({ id, name: id, cols: 1, rows: 1, cells: [{ col: 0, row: 0 }] })
  const settings = {
    views: [view('p1'), view('p2')],
    lastViewId: 'p1',
    defaultViewId: 'p2',
    rtsp: { views: [view('r1'), view('r2')], lastViewId: 'r1', defaultViewId: 'r2' },
  }

  it('is stored as each mode`s last View when storeDefaultViews is true', async () => {
    await writeConfig(settings)
    const { core } = setup({ storeDefaultViews: true })
    await core.start()

    expect(core.services()?.current.lastViewId).toBe('p2')
    expect(core.services()?.current.rtsp.lastViewId).toBe('r2')
    const stored = ConfigSchema.parse(JSON.parse(await readFile(configPath(), 'utf8')))
    expect(stored).toEqual(core.services()?.current)
  })

  it('is applied in memory only when storeDefaultViews is false', async () => {
    const before = await writeConfig(settings)
    const { core } = setup({ storeDefaultViews: false })
    await core.start()

    expect(core.services()?.current.lastViewId).toBe('p2')
    expect(core.services()?.current.rtsp.lastViewId).toBe('r2')
    expect(await readFile(configPath(), 'utf8')).toBe(before)
    expect(await readdir(dataDir)).toEqual([CONFIG_FILE_NAME])
  })
})

describe('recover() (NFR-7)', () => {
  it('tells the renderer even when nothing was started', () => {
    const { core, ports } = setup()
    core.recover('network')
    expect(ports.emit.mock.calls).toEqual([[IPC_EVENTS.recover.channel, { reason: 'network' }]])
  })

  it('does not let a throwing emit escape', () => {
    const { core } = setup({
      emit: () => {
        throw new Error('window gone')
      },
    })
    expect(() => {
      core.recover('resume')
    }).not.toThrow()
    expect(errors()).toContain('could not tell the renderer to recover: window gone')
  })

  it('still tells the renderer when the connection`s step throws', async () => {
    const { core, ports } = setup()
    await core.start()
    const connection = core.connection()
    if (connection === null) throw new Error('no connection')
    vi.spyOn(connection, 'recover').mockImplementation(() => {
      throw new Error('feed trouble')
    })
    ports.emit.mockClear()

    expect(() => {
      core.recover('network')
    }).not.toThrow()
    expect(errors()).toContain('[connection] recover after network failed: feed trouble')
    expect(ports.emit).toHaveBeenCalledWith(IPC_EVENTS.recover.channel, { reason: 'network' })
  })
})

describe('shutdown()', () => {
  it('is safe before start()', () => {
    const { core } = setup()
    expect(() => {
      core.shutdown()
    }).not.toThrow()
    expectNothingBuilt(core)
  })

  /** Nothing built, no services, and no secret kept, however far `start()` had come. */
  function expectNeverStarted(core: Core): void {
    expectNothingBuilt(core)
    expect(core.services()).toBeNull()
    expect(core.logSecrets()).toEqual([])
    expect(errors()).toBe('')
  }

  it('right after start() was called leaves nothing built', async () => {
    await storeSecrets()
    const before = await writeOldConfig()
    const { core } = setup()
    const starting = core.start()
    core.shutdown()
    await starting

    expectNeverStarted(core)
    // Nor is anything written once it was told to stop.
    expect(await readFile(configPath(), 'utf8')).toBe(before)
  })

  it('while start() writes the upgraded config leaves nothing built', async () => {
    await storeSecrets()
    await writeOldConfig()
    const { core } = setup()
    beforeConfigWrite.mockImplementationOnce(() => {
      // Published by now: this is the later half of `startServices`.
      expect(core.services()).not.toBeNull()
      core.shutdown()
      return Promise.resolve()
    })
    await core.start()
    expect(beforeConfigWrite).toHaveBeenCalledTimes(1)
    expectNeverStarted(core)
  })

  it('while start() reads the secrets leaves nothing built', async () => {
    await storeSecrets()
    const decrypt = fakeCrypto()
    const { core } = setup({
      prepareCrypto: () => ({
        crypto: fakeCrypto({
          decryptString: (encrypted) => {
            core.shutdown()
            return decrypt.decryptString(encrypted)
          },
        }),
        keystorePlainText: false,
      }),
    })
    await core.start()
    expectNeverStarted(core)
  })

  it('is for good: a later start() does nothing', async () => {
    const { core, ports } = setup()
    core.shutdown()
    await core.start()
    expectNeverStarted(core)
    expect(ports.prepareCrypto).not.toHaveBeenCalled()
  })

  it('stops the parts once, drops them at once, and is safe a second time', async () => {
    await storeSecrets()
    const { core } = setup()
    await core.start()
    const connection = core.connection()
    const go2rtc = core.go2rtc()
    if (connection === null || go2rtc === null) throw new Error('not built')
    const closed = vi.spyOn(connection, 'shutdown')
    const stopped = vi.spyOn(go2rtc, 'stop')

    core.shutdown()
    expectNothingBuilt(core)
    expect(() => {
      core.shutdown()
    }).not.toThrow()
    expect(closed).toHaveBeenCalledTimes(1)
    expect(stopped).toHaveBeenCalledTimes(1)
    // The log outlives the shutdown, so the values it must redact are still known.
    expect(core.logSecrets()).toContain(API_KEY)
  })

  it('logs a part that fails to stop', async () => {
    const { core } = setup()
    await core.start()
    const connection = core.connection()
    const go2rtc = core.go2rtc()
    if (connection === null || go2rtc === null) throw new Error('not built')
    vi.spyOn(connection, 'shutdown').mockRejectedValue(new Error('socket stuck'))
    vi.spyOn(go2rtc, 'stop').mockRejectedValue(new Error('child stuck'))

    core.shutdown()
    await vi.waitFor(() => {
      expect(errors()).toMatch(/\[connection\] Shutdown failed:.*socket stuck/)
      expect(errors()).toMatch(/\[go2rtc\] Shutdown failed:.*child stuck/)
    })
  })
})

describe('no Electron in src/core', () => {
  /** A static, side-effect, dynamic or `require` import of `electron` or `electron/…`. */
  const ELECTRON_IMPORT = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"`]electron(?:\/[^'"`]*)?['"`]/

  it('finds every form of the import', () => {
    for (const source of [
      "import { app } from 'electron'",
      "import type { App } from 'electron/main'",
      "import 'electron'",
      "await import('electron')",
      "require('electron')",
    ]) {
      expect(source).toMatch(ELECTRON_IMPORT)
    }
  })

  it('has none in any source file', async () => {
    const dir = resolve(import.meta.dirname, '../../src/core')
    const files = (await readdir(dir, { recursive: true })).filter((file) => file.endsWith('.ts'))
    expect(files).toContain('core.ts')
    expect(existsSync(join(dir, 'streams', 'go2rtcManager.ts'))).toBe(true)
    expect(files.length).toBeGreaterThan(10)

    const offenders: string[] = []
    for (const file of files) {
      if (ELECTRON_IMPORT.test(await readFile(join(dir, file), 'utf8'))) offenders.push(file)
    }
    expect(offenders).toEqual([])
  })
})
