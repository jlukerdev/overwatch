// F2.0.0-2: the server's HTTPS side, from outside: who gets in, what each role may do, what is served.
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { IPC, type AppState } from '@shared/ipc'
import { API_PATHS, DEVICE_CALLS, type Device, type PairingCode } from '@shared/server'
import { ViewSchema, type View } from '@shared/models'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSecretsStore } from '../../src/core/secrets/secrets'
import { MAX_BODY_BYTES, SESSION_COOKIE } from '../../src/server/httpServer'
import { createKeyCrypto } from '../../src/server/keyCrypto'
import { CALL_POLICY, type CallName } from '../../src/server/policy'
import { startHarness, TEST_KEY, type Harness, type Paired, type Reply } from './serverHarness'

for (const method of ['log', 'warn', 'error'] as const) {
  beforeEach(() => void vi.spyOn(console, method).mockImplementation(() => undefined))
}
afterEach(() => {
  vi.restoreAllMocks()
})

const errorOf = (reply: Reply): { kind: string; message: string } => {
  if (reply.json.ok) throw new Error('expected a failure')
  return reply.json.error
}
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- names the answer's type.
const valueOf = <T>(reply: Reply): T => {
  if (!reply.json.ok) throw new Error(`refused: ${reply.json.error.message}`)
  return reply.json.value as T
}
const callNames = Object.keys(IPC) as CallName[]

describe('with one server', () => {
  let h: Harness
  let editor: Paired
  let viewer: Paired
  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    h = await startHarness()
    editor = await h.pair('editor')
    viewer = await h.pair('viewer')
  })
  afterAll(() => h.stop())

  const call = (name: CallName, payload?: unknown, cookie?: string): Promise<Reply> =>
    h.post(API_PATHS.call, { channel: IPC[name].channel, payload }, cookie)

  describe('without a session', () => {
    it('every call and path is 401', async () => {
      const paths = [
        ...Object.values(DEVICE_CALLS).map((c) => c.path),
        '/api/nothing',
        '/anything',
        '/stream/cam1_low',
        API_PATHS.events,
      ]
      const replies = await Promise.all([
        ...callNames.map((name) => call(name)),
        ...paths.map((path) => h.post(path, {})),
        h.post(API_PATHS.call, { channel: 'x' }, `${SESSION_COOKIE}=${'A'.repeat(43)}`),
        h.post(API_PATHS.call, { channel: 'x' }, `${SESSION_COOKIE}=`),
      ])
      expect(new Set(replies.map((r) => r.status))).toEqual(new Set([401]))
      expect(new Set(replies.map((r) => errorOf(r).kind))).toEqual(new Set(['auth']))
    })

    it('gets the page, the certificate, health and "not paired", and no data with them', async () => {
      const page = await h.get('/')
      expect(page.status).toBe(200)
      expect(page.headers['content-type']).toBe('text/html; charset=utf-8')
      const ca = await h.get('/ca.crt')
      expect(ca.headers['content-type']).toBe('application/x-x509-ca-cert')
      const health = await h.get('/healthz')
      expect([health.status, health.text]).toEqual([200, 'ok'])
      const session = await h.post(API_PATHS.session, {})
      expect(session.json).toEqual({ ok: true, value: { paired: false } })
      expect(session.headers['set-cookie']).toBeUndefined()
    })

    it('GET reads nothing from the API', async () => {
      expect((await h.get(API_PATHS.call)).status).toBe(404)
      expect((await h.send('PUT', API_PATHS.call, {})).status).toBe(405)
      expect((await h.send('OPTIONS', API_PATHS.call, {})).headers).not.toHaveProperty(
        'access-control-allow-origin',
      )
    })
  })

  it.each<[string, Record<string, string | undefined>]>([
    ['no Origin', { Origin: undefined }],
    ['another site', { Origin: 'https://evil.example' }],
    ['a sandboxed page', { Origin: 'null' }],
    ['plain http', { Origin: 'http://overwatch.test' }],
    ['DNS rebinding', { Origin: 'https://evil.example', Host: 'evil.example' }],
  ])('refuses %s even with a session', async (_what, headers) => {
    for (const path of [API_PATHS.session, API_PATHS.pair, API_PATHS.call]) {
      const reply = await h.post(path, {}, editor.cookie, headers)
      expect(reply.status).toBe(403)
      expect(errorOf(reply).message).toContain('https://overwatch.test')
      expect(reply.headers['set-cookie']).toBeUndefined()
    }
  })

  describe('roles', () => {
    const of = (policy: string): CallName[] =>
      callNames.filter((name) => CALL_POLICY[name] === policy)

    it('a View-only device is refused every Editor call', async () => {
      const names = [...of('editor'), ...of('editorOnly')]
      expect(names).toHaveLength(17)
      for (const name of names) {
        expect(errorOf(await call(name, {}, viewer.cookie))).toMatchObject({
          kind: 'disabled',
          message: 'Only an Editor device can change this.',
        })
      }
      for (const { path } of Object.values(DEVICE_CALLS)) {
        const reply = await h.post(path, { role: 'editor' }, viewer.cookie)
        expect([reply.status, errorOf(reply).kind]).toEqual([403, 'disabled'])
      }
    })

    it('doors are refused for everyone, before anything reads the request', async () => {
      const connection = h.core.connection()
      if (connection === null) throw new Error('no connection manager')
      const spies = (['unlockDoor', 'doorAction', 'setDoorEmergency', 'watchDoors'] as const).map(
        (method) => vi.spyOn(connection, method),
      )
      expect(of('doors')).toHaveLength(5)
      for (const { cookie } of [editor, viewer]) {
        for (const name of of('doors')) {
          const payload = { cameraRef: 'c', doorId: 'd', action: 'unlock', watching: true }
          expect(errorOf(await call(name, payload, cookie))).toMatchObject({
            kind: 'disabled',
            message: 'Doors are not available on the server yet.',
          })
        }
      }
      for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    })

    it('the calls for everyone reach the backend', async () => {
      for (const { cookie } of [editor, viewer]) {
        expect(valueOf<AppState>(await call('getState', undefined, cookie)).version).toBe(
          '0.0.0-test',
        )
        const input = { cameraId: 'none', quality: 'low' }
        expect(errorOf(await call('ensureStream', input, cookie)).kind).not.toBe('disabled')
      }
    })

    it('an unknown channel is refused', async () => {
      const reply = await h.post(API_PATHS.call, { channel: 'vp:event/recover' }, editor.cookie)
      expect(reply.status).toBe(400)
    })
  })

  describe('requests', () => {
    it('takes JSON only, and says so for a form', async () => {
      const type = { 'Content-Type': 'text/plain' }
      expect((await h.post(API_PATHS.call, {}, editor.cookie, type)).status).toBe(415)
      const bad = { Origin: h.origin, 'Content-Type': 'application/json', Cookie: editor.cookie }
      for (const body of ['{', '', '{"$bytes":"%%%"}']) {
        expect((await h.send('POST', API_PATHS.call, bad, body)).status).toBe(400)
      }
    })

    it('refuses a body over 2 MB, announced or not', async () => {
      const headers = {
        Origin: h.origin,
        'Content-Type': 'application/json',
        Cookie: editor.cookie,
      }
      const body = Buffer.alloc(MAX_BODY_BYTES + 1, 0x20)
      expect((await h.send('POST', API_PATHS.call, headers, body)).status).toBe(413)
      const chunked = { ...headers, 'Transfer-Encoding': 'chunked' }
      expect((await h.send('POST', API_PATHS.call, chunked, body)).status).toBe(413)
    })

    it('answers an unexpected failure without its details', async () => {
      vi.spyOn(h.devices, 'list').mockImplementation(() => {
        throw new Error('ENOENT /data/private/path')
      })
      const reply = await h.post(DEVICE_CALLS.list.path, {}, editor.cookie)
      expect(reply.status).toBe(500)
      expect(reply.text).not.toMatch(/ENOENT|private/)
      expect(h.log.lines.join()).toMatch(/ENOENT/)
    })

    it('carries the security headers, and no HSTS', async () => {
      for (const reply of [await h.get('/'), await h.post(API_PATHS.session, {})]) {
        const csp = String(reply.headers['content-security-policy'])
        expect(csp).toContain("frame-ancestors 'none'")
        expect(csp).not.toContain('127.0.0.1')
        expect(reply.headers['x-content-type-options']).toBe('nosniff')
        expect(reply.headers['referrer-policy']).toBe('no-referrer')
        expect(reply.headers['strict-transport-security']).toBeUndefined()
      }
      expect((await h.post(API_PATHS.session, {})).headers['cache-control']).toBe('no-store')
    })
  })

  describe('files', () => {
    it('keeps hashed assets for ever and asks again for the page', async () => {
      const asset = await h.get('/assets/app-abc123.js')
      expect(asset.headers['content-type']).toBe('text/javascript; charset=utf-8')
      expect(asset.headers['cache-control']).toContain('immutable')
      const page = await h.get('/index.html?x=1')
      expect(page.headers['cache-control']).toBe('no-cache')
      const again = await h.get('/', { 'If-None-Match': String(page.headers.etag) })
      expect([again.status, again.text]).toEqual([304, ''])
    })

    it.each([
      '/../outside.txt',
      '/assets/../../outside.txt',
      '/%2e%2e/outside.txt',
      '/..%2foutside.txt',
      '/..\\outside.txt',
      '//etc/passwd',
      '/assets',
      '/data/devices.json',
    ])('has nothing at %s', async (path) => {
      const reply = await h.get(path)
      expect(reply.status).toBe(404)
      expect(reply.text).toBe('Not found')
    })
  })
})

describe('with its own server', () => {
  let h: Harness
  beforeEach(async () => {
    h = await startHarness()
  })
  afterEach(() => h.stop())

  const pairWith = (code: string, name = 'iPad', cookie?: string): Promise<Reply> =>
    h.post(API_PATHS.pair, { code, name }, cookie)

  it('pairs with a code, sets the cookie once, and knows the device from then on', async () => {
    const { code } = h.pairing.createCode('viewer')
    const reply = await pairWith(code.toLowerCase().replace('-', ' '), '  Kitchen  ')
    expect(valueOf(reply)).toMatchObject({ paired: true, name: 'Kitchen', role: 'viewer' })
    const cookie = String(reply.headers['set-cookie']?.[0])
    expect(cookie).toMatch(
      /^__Host-overwatch_session=[\w-]{43}; Path=\/; Max-Age=34560000; HttpOnly; Secure; SameSite=Strict$/,
    )
    const token = cookie.split(';')[0] ?? ''
    expect(reply.text).not.toContain(token.split('=')[1])

    const session = await h.post(API_PATHS.session, {}, `other=1; ${token}`)
    expect(session.json).toEqual(reply.json)
    expect(session.headers['set-cookie']).toEqual([cookie])
    // Paired already: the code of the next device is not spent.
    const next = h.pairing.createCode('viewer').code
    expect((await pairWith(next, 'iPad', token)).status).toBe(400)
    expect((await pairWith(next)).status).toBe(200)
    expect(h.log.lines.join()).not.toContain(code)
  })

  it('refuses a used, wrong or expired code, then every code once there were ten', async () => {
    const { code } = h.pairing.createCode('editor')
    expect((await pairWith(code)).status).toBe(200)
    expect((await pairWith(code)).status).toBe(400)
    const old = h.pairing.createCode('editor').code
    h.clock.offset += 10 * 60 * 1000
    expect((await pairWith(old)).status).toBe(400)
    for (let i = 0; i < 9; i += 1) expect((await pairWith('2222-2222')).status).toBe(400)
    const good = h.pairing.createCode('editor').code
    const locked = await pairWith(good)
    expect([locked.status, errorOf(locked).kind]).toEqual([429, 'rate-limit'])
    expect(locked.headers['set-cookie']).toBeUndefined()
    expect(h.devices.list()).toHaveLength(1)
  })

  it('lets an Editor manage the devices, and never shows a token or its hash', async () => {
    const editor = await h.pair('editor')
    const viewer = await h.pair('viewer')
    const device = (path: string, body: unknown): Promise<Reply> =>
      h.post(path, body, editor.cookie)

    const made = valueOf<PairingCode>(
      await device(DEVICE_CALLS.createCode.path, { role: 'viewer' }),
    )
    expect(valueOf(await pairWith(made.code, 'Third'))).toMatchObject({ role: 'viewer' })

    const id = viewer.device.id
    await device(DEVICE_CALLS.rename.path, { id, name: 'Hall' })
    const list = await device(DEVICE_CALLS.setRole.path, { id, role: 'editor' })
    expect(valueOf<Device[]>(list).map((d) => [d.name, d.role, d.online])).toEqual([
      ['editor', 'editor', false],
      ['Hall', 'editor', false],
      ['Third', 'viewer', false],
    ])
    expect(list.text).not.toMatch(/token|hash|[0-9a-f]{64}/i)
    // The new role counts from the next call.
    expect((await h.post(DEVICE_CALLS.list.path, {}, viewer.cookie)).status).toBe(200)
    await device(DEVICE_CALLS.setRole.path, { id, role: 'viewer' })
    expect((await h.post(DEVICE_CALLS.list.path, {}, viewer.cookie)).status).toBe(403)

    expect(valueOf<Device[]>(await device(DEVICE_CALLS.revoke.path, { id }))).toHaveLength(2)
    expect((await h.post(DEVICE_CALLS.list.path, {}, viewer.cookie)).status).toBe(401)
    // Pressed twice, or by two Editors: it is gone either way.
    expect(valueOf<Device[]>(await device(DEVICE_CALLS.revoke.path, { id }))).toHaveLength(2)
    const unknown = { id: '00000000-0000-4000-8000-000000000001' }
    expect(errorOf(await device(DEVICE_CALLS.revoke.path, unknown)).kind).toBe('not-found')

    const last = await device(DEVICE_CALLS.revoke.path, { id: editor.device.id })
    expect(errorOf(last).message).toMatch(/only Editor/)
    const demoted = { id: editor.device.id, role: 'viewer' }
    expect(errorOf(await device(DEVICE_CALLS.setRole.path, demoted)).message).toMatch(/only Editor/)
  })

  it('says that a device is removed but not saved, and does not forget it', async () => {
    const editor = await h.pair('editor')
    const viewer = await h.pair('viewer')
    const revoke = (): Promise<Reply> =>
      h.post(DEVICE_CALLS.revoke.path, { id: viewer.device.id }, editor.cookie)
    const file = join(h.dataDir, 'devices.json')
    await rm(file)
    await mkdir(join(file, 'in the way'), { recursive: true })
    for (let i = 0; i < 2; i += 1) {
      const reply = await revoke()
      expect(reply.status).toBe(500)
      expect(errorOf(reply).message).toMatch(/is removed.*could not be saved yet/)
    }
    expect((await h.post(DEVICE_CALLS.list.path, {}, viewer.cookie)).status).toBe(401)
    await rm(file, { recursive: true })
    expect(valueOf<Device[]>(await revoke())).toHaveLength(1)
  })

  describe('a save made from an old list', () => {
    const view = (id: string): View =>
      ViewSchema.parse({ id, name: id, cols: 1, rows: 1, cells: [{ col: 0, row: 0 }] })
    let editors: [Paired, Paired]
    beforeEach(async () => {
      editors = [await h.pair('editor', 'one'), await h.pair('editor', 'two')]
    })
    const call = (name: CallName, payload: unknown, who = editors[0]): Promise<Reply> =>
      h.post(API_PATHS.call, { channel: IPC[name].channel, payload }, who.cookie)
    const state = async (): Promise<AppState> =>
      valueOf<AppState>(await call('getState', undefined))
    const setViews = (id: string, base?: string, who = editors[0]): Promise<Reply> =>
      call('setViews', { views: [view(id)], lastViewId: id, mode: 'protect', base }, who)

    it('is refused for the Views, also without a base and from two devices at once', async () => {
      const { revisions } = await state()
      expect(errorOf(await setViews('x'))).toMatchObject({
        kind: 'bad-request',
        message: 'The Views were changed on another device, so this was not saved. Try again.',
      })
      const both = await Promise.all([
        setViews('a', revisions?.views, editors[0]),
        setViews('b', revisions?.views, editors[1]),
      ])
      expect(both.filter((reply) => reply.json.ok)).toHaveLength(1)
      const winner = both.find((reply) => reply.json.ok)
      if (winner === undefined) throw new Error('nobody won')
      const now = await state()
      expect(now.settings.views).toEqual(valueOf<AppState>(winner).settings.views)
      expect(now.revisions).toEqual(valueOf<AppState>(winner).revisions)
      expect(now.revisions?.views).not.toBe(revisions?.views)
      expect(now.revisions?.doorLinks).toBe(revisions?.doorLinks)
      // Which View is open is each device's own, and no change of the list.
      await call('setLastView', { viewId: now.settings.views[0]?.id, mode: 'protect' }, editors[1])
      expect((await setViews('c', now.revisions?.views)).json.ok).toBe(true)
    })

    it('is refused for the door links', async () => {
      const { revisions } = await state()
      const save = (door: string, base?: string): Promise<Reply> =>
        call('setDoorLinks', { links: { cam1: door }, base })
      const both = await Promise.all([
        save('d1', revisions?.doorLinks),
        save('d2', revisions?.doorLinks),
        save('d3'),
      ])
      expect(both.map((reply) => reply.json.ok)).toEqual([true, false, false])
      expect(errorOf(both[1]).message).toBe(
        'The door links were changed on another device, so this was not saved. Try again.',
      )
      expect((await state()).settings.doorLinks).toEqual({ cam1: 'd1' })
    })

    it('follows the mode: each has its own Views', async () => {
      const before = await state()
      const saved = valueOf<AppState>(await setViews('a', before.revisions?.views))
      const rtsp = valueOf<AppState>(await call('setMode', { mode: 'rtsp' }))
      expect(rtsp.revisions?.views).toBe(before.revisions?.views)
      expect(errorOf(await setViews('b', rtsp.revisions?.views)).message).toMatch(/mode/)
      const back = valueOf<AppState>(await call('setMode', { mode: 'protect' }))
      expect(back.revisions).toEqual(saved.revisions)
    })
  })

  it("keeps each device's last View to itself and out of the shared config", async () => {
    const editor = await h.pair('editor')
    const viewer = await h.pair('viewer')
    const call = async (name: CallName, payload: unknown, who: Paired): Promise<AppState> =>
      valueOf<AppState>(
        await h.post(API_PATHS.call, { channel: IPC[name].channel, payload }, who.cookie),
      )
    const seen = async (who: Paired): Promise<string | null> =>
      (await call('getState', undefined, who)).settings.lastViewId
    const shared = (): string | null | undefined => h.core.services()?.current.lastViewId
    const view = (id: string): View =>
      ViewSchema.parse({ id, name: id, cols: 1, rows: 1, cells: [{ col: 0, row: 0 }] })

    const views = ['a', 'b', 'c'].map(view)
    const base = (await call('getState', undefined, editor)).revisions?.views
    const saved = await call('setViews', { views, lastViewId: 'c', mode: 'protect', base }, editor)
    expect(saved.settings.lastViewId).toBe('c')
    expect([await seen(editor), await seen(viewer), shared()]).toEqual(['c', 'a', 'a'])

    const switched = await call('setLastView', { viewId: 'b', mode: 'protect' }, viewer)
    expect(switched.settings.lastViewId).toBe('b')
    expect([await seen(editor), await seen(viewer), shared()]).toEqual(['c', 'b', 'a'])

    // Its View is deleted: back to the shared one.
    const rest = { views: views.slice(0, 1), lastViewId: 'a', mode: 'protect' }
    await call('setViews', { ...rest, base: saved.revisions?.views }, editor)
    expect(await seen(viewer)).toBe('a')

    const refuse = (payload: unknown): Promise<Reply> =>
      h.post(API_PATHS.call, { channel: IPC.setLastView.channel, payload }, viewer.cookie)
    expect(errorOf(await refuse({ viewId: 'gone', mode: 'protect' })).kind).toBe('not-found')
    expect(errorOf(await refuse({ viewId: 'a', mode: 'rtsp' })).kind).toBe('bad-request')
    expect(errorOf(await refuse({ viewId: 5 })).kind).toBe('invalid-request')
  })

  it('stores a secret under the key file, and never gives it back', async () => {
    const editor = await h.pair('editor')
    const payload = { key: 'protectApiKey', value: 'NEVER-SHOW-THIS' }
    const reply = await h.post(
      API_PATHS.call,
      { channel: IPC.setSecret.channel, payload },
      editor.cookie,
    )
    expect(valueOf<AppState>(reply).secretsStored.protectApiKey).toBe(true)
    expect(reply.text).not.toContain('NEVER-SHOW-THIS')
    const stored = createSecretsStore({ dir: h.dataDir, crypto: createKeyCrypto(TEST_KEY) })
    expect(await stored.get('protectApiKey')).toBe('NEVER-SHOW-THIS')
  })
})
