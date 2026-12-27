// F2.0.0-2, DEV-1/2: the device list and the pairing codes, on a real folder.
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizePairingCode, PairInputSchema } from '@shared/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LAST_SEEN_EVERY_MS, openDeviceStore, type DeviceStore } from '../../src/server/devices'
import {
  ATTEMPT_WINDOW_MS,
  CODE_LIFETIME_MS,
  createPairing,
  MAX_FAILED_ATTEMPTS,
  SETUP_CODE_FILE_NAME,
  writeSetupCode,
} from '../../src/server/pairing'
import { testLog } from './serverHarness'

let dataDir: string
let at: number
let log: ReturnType<typeof testLog>
const now = (): number => at
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'ow-devices-'))
  at = Date.now()
  log = testLog()
})
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true })
})

const open = (): Promise<DeviceStore> => openDeviceStore({ dataDir, log, now })
const path = (): string => join(dataDir, 'devices.json')
const gone = (): void => undefined

describe('the device store', () => {
  it('keeps devices over a restart and never writes a token', async () => {
    const store = await open()
    const { device, token } = await store.add({ name: 'Kitchen iPad', role: 'editor' })
    expect(token).toMatch(/^[\w-]{43}$/)
    await store.setLastView(device.id, 'protect', 'view-1')
    const text = await readFile(path(), 'utf8')
    expect(text).not.toContain(token)
    if (process.platform !== 'win32') expect((await stat(path())).mode & 0o77).toBe(0)

    const again = await open()
    expect(again.findByToken(token)).toMatchObject({
      id: device.id,
      name: 'Kitchen iPad',
      role: 'editor',
      lastViews: { protect: 'view-1' },
    })
    expect(again.findByToken(`${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`)).toBeNull()
    expect(again.findByToken(device.tokenHash)).toBeNull()
  })

  it('keeps every one of many changes made at once', async () => {
    const store = await open()
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => store.add({ name: `d${String(i)}`, role: 'editor' })),
    )
    await Promise.all(store.list().map((d, i) => store.rename(d.id, `n${String(i)}`)))
    expect((await open()).list().map((d) => d.name)).toEqual(
      Array.from({ length: 20 }, (_, i) => `n${String(i)}`),
    )
  })

  it('never loses its last Editor, even to two requests at once', async () => {
    const store = await open()
    const a = (await store.add({ name: 'a', role: 'editor' })).device.id
    await store.add({ name: 'v', role: 'viewer' })
    await expect(store.revoke(a, gone)).rejects.toThrow(/only Editor/)
    await expect(store.setRole(a, 'viewer')).rejects.toThrow(/only Editor/)
    await store.setRole(a, 'editor')

    const b = (await store.add({ name: 'b', role: 'editor' })).device.id
    const results = await Promise.allSettled([store.revoke(a, gone), store.setRole(b, 'viewer')])
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
    expect(store.hasEditor()).toBe(true)
  })

  it('forgets a revoked device even when that cannot be saved', async () => {
    const store = await open()
    await store.add({ name: 'e', role: 'editor' })
    const { device, token } = await store.add({ name: 'lost', role: 'viewer' })
    await rm(dataDir, { recursive: true })
    await writeFile(dataDir, 'in the way')
    let told = false
    await expect(
      store.revoke(device.id, () => {
        told = true
      }),
    ).rejects.toThrow()
    expect(told).toBe(true)
    expect(store.findByToken(token)).toBeNull()
  })

  it('saves lastSeenAt at most every 5 minutes', async () => {
    const store = await open()
    const { device } = await store.add({ name: 'e', role: 'editor' })
    at += LAST_SEEN_EVERY_MS - 1
    store.touch(device.id)
    await store.settled()
    expect(store.find(device.id)?.lastSeenAt).toBe(device.lastSeenAt)
    at += 1
    store.touch(device.id)
    store.touch(device.id)
    await store.settled()
    expect((await open()).find(device.id)?.lastSeenAt).toBe(at)
  })

  it.each(['{"version":1,"devices":[{"id":1}]}', 'not json', ''])(
    'moves a damaged file aside (%j)',
    async (text) => {
      await writeFile(path(), text)
      expect((await open()).list()).toEqual([])
      const aside = (await readdir(dataDir)).find((name) => name.includes('corrupt'))
      expect(await readFile(join(dataDir, aside ?? ''), 'utf8')).toBe(text)
      expect(log.lines.join()).toMatch(/damaged/)
    },
  )

  it('does not start over a file it cannot read or that is newer', async () => {
    await writeFile(path(), '{"version":2,"devices":[]}')
    await expect(open()).rejects.toThrow(/newer/)
    expect(await readFile(path(), 'utf8')).toBe('{"version":2,"devices":[]}')
    await rm(path())
    await mkdir(path())
    await expect(open()).rejects.toThrow(/could not be read/)
  })
})

describe('pairing codes', () => {
  const make = () => createPairing({ dataDir, log, now })
  const WRONG = '22222222'

  it('open the role they were made for, once', async () => {
    const pairing = make()
    const made = pairing.createCode('viewer')
    expect(PairInputSchema.safeParse({ code: made.code, name: 'x' }).success).toBe(true)
    const code = normalizePairingCode(made.code)
    expect(await pairing.redeem(code)).toEqual({ ok: true, role: 'viewer' })
    expect(await pairing.redeem(code)).toEqual({ ok: false, locked: false })
  })

  it('expire', async () => {
    const pairing = make()
    const code = normalizePairingCode(pairing.createCode('viewer').code)
    at += CODE_LIFETIME_MS
    expect((await pairing.redeem(code)).ok).toBe(false)
  })

  it('close after ten wrong ones, for a right one too, until the window has passed', async () => {
    const pairing = make()
    // At once: a burst must not get more tries than one after the other.
    const burst = await Promise.all(Array.from({ length: 50 }, () => pairing.redeem(WRONG)))
    expect(burst.filter((r) => !r.ok && !r.locked)).toHaveLength(MAX_FAILED_ATTEMPTS)
    const code = normalizePairingCode(pairing.createCode('viewer').code)
    expect(await pairing.redeem(code)).toEqual({ ok: false, locked: true })
    at += ATTEMPT_WINDOW_MS
    const later = normalizePairingCode(pairing.createCode('viewer').code)
    expect((await pairing.redeem(later)).ok).toBe(true)
  })

  it('that are right do not count as attempts', async () => {
    const pairing = make()
    for (let i = 0; i < MAX_FAILED_ATTEMPTS + 5; i += 1) {
      const code = normalizePairingCode(pairing.createCode('viewer').code)
      expect((await pairing.redeem(code)).ok).toBe(true)
    }
  })

  it('from the setup-code command make one Editor, once, for 10 minutes', async () => {
    const pairing = make()
    const file = join(dataDir, SETUP_CODE_FILE_NAME)
    const made = await writeSetupCode(dataDir, at)
    const code = normalizePairingCode(made.code)
    expect(await readFile(file, 'utf8')).not.toContain(code)
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o77).toBe(0)
    expect((await pairing.redeem(WRONG)).ok).toBe(false)
    const both = await Promise.all([pairing.redeem(code), pairing.redeem(code)])
    expect(both.filter((r) => r.ok)).toEqual([{ ok: true, role: 'editor' }])

    const expired = normalizePairingCode((await writeSetupCode(dataDir, at)).code)
    at += CODE_LIFETIME_MS
    expect((await pairing.redeem(expired)).ok).toBe(false)
    // Not one that claims to last longer either.
    const planted = normalizePairingCode((await writeSetupCode(dataDir, at + 60_000)).code)
    expect((await pairing.redeem(planted)).ok).toBe(false)
  })
})
