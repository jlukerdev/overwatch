// F2.0.0-2, DEV-1/2: the device list and the pairing codes, on a real folder.
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizePairingCode, PairInputSchema } from '@shared/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
/** How far the monotonic clock is; `pass` moves both, setting `at` alone is a changed wall clock. */
let run: number
const elapsed = (): number => run
const pass = (ms: number): void => {
  at += ms
  run += ms
}
let log: ReturnType<typeof testLog>
const now = (): number => at
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'ow-devices-'))
  at = Date.now()
  run = 1000
  log = testLog()
})
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true })
})

const open = (): Promise<DeviceStore> =>
  openDeviceStore({ dataDir, log, now, elapsed, firstRetryMs: 20 })
const path = (): string => join(dataDir, 'devices.json')
const gone = (): void => undefined

describe('the device store', () => {
  it('keeps devices over a restart and never writes a token', async () => {
    const store = await open()
    const { device, token } = await store.add({ name: 'Kitchen iPad', role: 'editor' })
    expect(token).toMatch(/^[\w-]{43}$/)
    await store.changeOwn(device.id, () => ({ lastViews: { protect: 'view-1' } }))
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
    expect(again.findByToken(device.tokenHash ?? '')).toBeNull()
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
    await expect(store.revoke(a, gone)).rejects.toThrow(/only paired Editor/)
    await expect(store.setRole(a, 'viewer')).rejects.toThrow(/only paired Editor/)
    await store.setRole(a, 'editor')

    const b = (await store.add({ name: 'b', role: 'editor' })).device.id
    const results = await Promise.allSettled([store.revoke(a, gone), store.setRole(b, 'viewer')])
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
    expect(store.hasEditor()).toBe(true)
  })

  it.each(['revoke', 'remove'] as const)(
    '%s counts at once, and is saved when it can be',
    async (end) => {
      const store = await open()
      const editor = (await store.add({ name: 'e', role: 'editor' })).device.id
      const { device, token } = await store.add({ name: 'lost', role: 'viewer' })
      await rm(dataDir, { recursive: true })
      await writeFile(dataDir, 'in the way')
      const told = vi.fn()
      expect(await store[end](device.id, told)).toBe(false)
      expect(told).toHaveBeenCalledTimes(1)
      expect(store.findByToken(token)).toBeNull()
      // Again: not "no such device", because it is not finished.
      expect(await store[end](device.id, told)).toBe(false)
      expect(told).toHaveBeenCalledTimes(1)

      await rm(dataDir)
      await vi.waitFor(async () => {
        const saved = (await open()).list().filter((d) => d.tokenHash !== null)
        expect(saved.map((d) => d.id)).toEqual([editor])
      })
      expect((await open()).list()).toHaveLength(end === 'revoke' ? 2 : 1)
      expect(await store[end](device.id, told)).toBe(true)
      await expect(store[end]('00000000-0000-4000-8000-000000000001', told)).rejects.toThrow(
        /no longer exists/,
      )
    },
  )

  it('tries once more to save a delete before the server ends', async () => {
    const store = await openDeviceStore({ dataDir, log, now, elapsed, firstRetryMs: 60_000 })
    await store.add({ name: 'e', role: 'editor' })
    const { device } = await store.add({ name: 'lost', role: 'viewer' })
    await rm(dataDir, { recursive: true })
    await writeFile(dataDir, 'in the way')
    expect(await store.remove(device.id, gone)).toBe(false)
    await rm(dataDir)
    await store.close()
    expect((await open()).list().map((d) => d.name)).toEqual(['e'])
  })

  it('loads a file from before personal Views, and refuses a stranger to it', async () => {
    const store = await open()
    const { device, token } = await store.add({ name: 'old', role: 'editor' })
    const { id, name, role, tokenHash, pairedAt, lastSeenAt } = device
    const old = { id, name, role, tokenHash, pairedAt, lastSeenAt, lastViews: { rtsp: 'v' } }
    await writeFile(path(), JSON.stringify({ version: 1, devices: [old] }))
    expect((await open()).findByToken(token)).toEqual({
      ...old,
      defaultViews: {},
      personalViews: {},
      launchInFocus: false,
    })
  })

  it('unpaired keeps the record, and pairing again gives it back with a new token', async () => {
    const store = await open()
    const { device, token } = await store.add({ name: 'e', role: 'editor' })
    const other = await store.add({ name: 'iPad', role: 'editor' })
    const { id } = other.device
    await store.changeOwn(id, () => ({ launchInFocus: true, defaultViews: { protect: 'v' } }))
    await store.revoke(id, gone)
    // Only paired Editors count, and an unpaired one can still be given another role.
    await expect(store.revoke(device.id, gone)).rejects.toThrow(/only paired Editor/)
    await expect(store.remove(device.id, gone)).rejects.toThrow(/only paired Editor/)
    await expect(store.setRole(device.id, 'viewer')).rejects.toThrow(/only paired Editor/)
    await expect(store.changeOwn(id, () => ({}))).rejects.toThrow(/no longer paired/)
    store.touch(id)
    await store.setRole(id, 'viewer')
    await store.setRole(id, 'editor')
    expect((await open()).findByToken(other.token)).toBeNull()

    const swapped = vi.fn(() => {
      expect(store.findByToken(other.token)).toBeNull()
    })
    const again = await store.pairAgain(id, 'New name', swapped)
    expect(swapped).toHaveBeenCalledTimes(1)
    expect(again.token).not.toBe(other.token)
    expect((await open()).findByToken(again.token)).toMatchObject({
      id,
      name: 'New name',
      role: 'editor',
      launchInFocus: true,
      defaultViews: { protect: 'v' },
    })
    // Also while it is still paired: the old session ends.
    const third = await store.pairAgain(id, 'New name', swapped)
    expect(store.findByToken(again.token)).toBeNull()
    expect(store.findByToken(third.token)?.id).toBe(id)
    // Paired again, it is a second Editor.
    expect(await store.remove(device.id, gone)).toBe(true)
    expect(store.findByToken(token)).toBeNull()
    await expect(store.pairAgain(device.id, 'x', swapped)).rejects.toThrow(/no longer exists/)
  })

  it('deletes an unpaired Editor without asking for another', async () => {
    const store = await open()
    await store.add({ name: 'e', role: 'editor' })
    const { id } = (await store.add({ name: 'f', role: 'editor' })).device
    await store.revoke(id, gone)
    expect(await store.remove(id, gone)).toBe(true)
    expect(store.list().map((d) => d.name)).toEqual(['e'])
  })

  it('saves lastSeenAt at most every 5 minutes', async () => {
    const store = await open()
    const { device } = await store.add({ name: 'e', role: 'editor' })
    pass(LAST_SEEN_EVERY_MS - 1)
    store.touch(device.id)
    await store.settled()
    expect(store.find(device.id)?.lastSeenAt).toBe(device.lastSeenAt)
    at += 24 * 60 * 60 * 1000 // The clock was set, which is not time passing.
    store.touch(device.id)
    await store.settled()
    expect(store.find(device.id)?.lastSeenAt).toBe(device.lastSeenAt)
    pass(1)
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
    await writeFile(path(), '{"version":3,"devices":[]}')
    await expect(open()).rejects.toThrow(/newer/)
    expect(await readFile(path(), 'utf8')).toBe('{"version":3,"devices":[]}')
    await rm(path())
    await mkdir(path())
    await expect(open()).rejects.toThrow(/could not be read/)
  })
})

describe('pairing codes', () => {
  const make = () => createPairing({ dataDir, log, now, elapsed })
  const WRONG = '22222222'

  it('open the role they were made for, once', async () => {
    const pairing = make()
    const made = pairing.createCode('viewer')
    expect(PairInputSchema.safeParse({ code: made.code, name: 'x' }).success).toBe(true)
    const code = normalizePairingCode(made.code)
    expect(await pairing.redeem(code)).toEqual({ ok: true, for: { role: 'viewer' } })
    expect(await pairing.redeem(code)).toEqual({ ok: false, locked: false })
  })

  it('for a known device stop working when it is deleted, and no others do', async () => {
    const pairing = make()
    const codes = [
      pairing.createCode('viewer', 'a'),
      pairing.createCode('viewer', 'b'),
      pairing.createCode('viewer'),
    ].map((made) => normalizePairingCode(made.code))
    pairing.cancelFor('a')
    const redeemed = []
    for (const code of codes) redeemed.push(await pairing.redeem(code))
    expect(redeemed).toEqual([
      { ok: false, locked: false },
      { ok: true, for: { deviceId: 'b' } },
      { ok: true, for: { role: 'viewer' } },
    ])
  })

  it('expire', async () => {
    const pairing = make()
    const made = pairing.createCode('viewer')
    expect(made.expiresInMs).toBe(CODE_LIFETIME_MS)
    pass(CODE_LIFETIME_MS)
    expect((await pairing.redeem(normalizePairingCode(made.code))).ok).toBe(false)
  })

  it('live and lock by time passing, whatever the wall clock is set to', async () => {
    const pairing = make()
    const day = 24 * 60 * 60 * 1000
    for (const step of [365 * day, -700 * day]) {
      const code = normalizePairingCode(pairing.createCode('viewer').code)
      at += step
      expect((await pairing.redeem(code)).ok).toBe(true)
    }
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) await pairing.redeem(WRONG)
    at += day
    expect(await pairing.redeem(WRONG)).toEqual({ ok: false, locked: true })
  })

  it('close after ten wrong ones, for a right one too, until the window has passed', async () => {
    const pairing = make()
    // At once: a burst must not get more tries than one after the other.
    const burst = await Promise.all(Array.from({ length: 50 }, () => pairing.redeem(WRONG)))
    expect(burst.filter((r) => !r.ok && !r.locked)).toHaveLength(MAX_FAILED_ATTEMPTS)
    const code = normalizePairingCode(pairing.createCode('viewer').code)
    expect(await pairing.redeem(code)).toEqual({ ok: false, locked: true })
    pass(ATTEMPT_WINDOW_MS)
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
    expect(both.filter((r) => r.ok)).toEqual([{ ok: true, for: { role: 'editor' } }])

    const expired = normalizePairingCode((await writeSetupCode(dataDir, at)).code)
    at += CODE_LIFETIME_MS
    expect((await pairing.redeem(expired)).ok).toBe(false)
    // Not one that claims to last longer either.
    const planted = normalizePairingCode((await writeSetupCode(dataDir, at + 60_000)).code)
    expect((await pairing.redeem(planted)).ok).toBe(false)
  })
})
