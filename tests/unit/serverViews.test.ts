// F2.0.0-3, DEV-3: global and personal Views, pairing again, and the import, through a real server.
import { IPC, IPC_EVENTS, type AppState } from '@shared/ipc'
import { ViewSchema, type View } from '@shared/models'
import {
  API_PATHS,
  DEVICE_CALLS,
  IMPORT_CALL,
  SESSION_ENDED_CLOSE,
  type Device,
  type PairingCode,
} from '@shared/server'
import { VIEW_CHANGED_REASON, VIEW_GONE_REASON } from '@shared/viewChanges'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_PERSONAL_VIEWS } from '../../src/server/calls'
import type { CallName } from '../../src/server/policy'
import { startHarness, type Harness, type Paired, type Reply } from './serverHarness'

let h: Harness
let editor: Paired
let viewer: Paired
beforeEach(async () => {
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined)
  }
  h = await startHarness()
  editor = await h.pair('editor')
  viewer = await h.pair('viewer')
})
afterEach(async () => {
  await h.stop()
  vi.restoreAllMocks()
})

const errorOf = (reply: Reply | undefined): { kind: string; message: string } => {
  if (reply === undefined || reply.json.ok) throw new Error('expected a failure')
  return reply.json.error
}
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- names the answer's type.
const valueOf = <T>(reply: Reply): T => {
  if (!reply.json.ok) throw new Error(`refused: ${reply.json.error.message}`)
  return reply.json.value as T
}
const call = (who: Paired, name: CallName, payload?: unknown): Promise<Reply> =>
  h.post(API_PATHS.call, { channel: IPC[name].channel, payload }, who.cookie)
const state = async (who: Paired): Promise<AppState> =>
  valueOf<AppState>(await call(who, 'getState'))
const change = (who: Paired, what: object, lastViewId?: string | null): Promise<Reply> =>
  call(who, 'changeViews', { mode: 'protect', change: what, lastViewId })
const view = (id: string, name = id): View =>
  ViewSchema.parse({ id, name, cols: 1, rows: 1, cells: [{ col: 0, row: 0 }] })
const add = (scope: 'global' | 'personal', id: string, after: string | null = null) => ({
  kind: 'add',
  scope,
  view: view(id),
  after,
})
const update = (id: string, name: string, from = id) => ({
  kind: 'update',
  base: view(id, from),
  view: view(id, name),
})
const seen = async (who: Paired): Promise<unknown[]> => {
  const { settings, personalViewIds } = await state(who)
  return [settings.views.map((v) => v.id), personalViewIds, settings.lastViewId]
}

describe('Views', () => {
  it('are the global ones, then the device`s own, which nobody else sees', async () => {
    await change(editor, add('personal', 'mine'))
    await change(viewer, add('personal', 'v1'))
    await change(viewer, add('personal', 'v0', null))
    await change(viewer, { kind: 'move', id: 'v0', before: 'v1' })
    await change(editor, add('global', 'g1'))
    expect(await seen(editor)).toEqual([['g1', 'mine'], ['mine'], 'g1'])
    expect(await seen(viewer)).toEqual([['g1', 'v0', 'v1'], ['v0', 'v1'], 'g1'])
    const config = JSON.stringify(h.core.services()?.current)
    expect(config).toContain('"g1"')
    expect(config).not.toMatch(/"(mine|v0|v1)"/)

    expect((await change(viewer, update('v1', 'Renamed'))).json.ok).toBe(true)
    expect(errorOf(await change(viewer, update('v1', 'Late'))).message).toBe(VIEW_CHANGED_REASON)
    expect((await change(viewer, { kind: 'delete', id: 'v0' })).json.ok).toBe(true)
    const { settings } = await state(viewer)
    expect(settings.views.map((v) => v.name)).toEqual(['g1', 'Renamed'])
  })

  it('that are global are for Editors to change', async () => {
    await change(editor, add('global', 'g1'))
    for (const what of [
      add('global', 'g2'),
      update('g1', 'New'),
      { kind: 'delete', id: 'g1' },
      { kind: 'move', id: 'g1', before: null },
    ]) {
      expect(errorOf(await change(viewer, what))).toMatchObject({
        kind: 'disabled',
        message: 'Only an Editor device can change this.',
      })
    }
    expect(h.core.services()?.current.views).toEqual([view('g1')])
  })

  it('of another device are as unknown as ones that never were', async () => {
    await change(viewer, add('personal', 'theirs'))
    const answers = async (id: string): Promise<string[]> => {
      const replies = await Promise.all([
        change(editor, { kind: 'delete', id }),
        change(editor, update(id, 'New')),
        change(editor, { kind: 'move', id, before: null }),
        change(editor, add('personal', 'x'), id),
        call(editor, 'setLastView', { mode: 'protect', viewId: id }),
        call(editor, 'setDefaultView', { mode: 'protect', defaultViewId: id }),
      ])
      return replies.map((reply) => reply.text)
    }
    const theirs = await answers('theirs')
    expect(theirs).toEqual(await answers('nobodys'))
    expect(theirs.every((text) => text.includes(VIEW_GONE_REASON))).toBe(true)
    // The add was refused as a whole.
    expect(await seen(editor)).toEqual([[], [], null])
    expect(await seen(viewer)).toEqual([['theirs'], ['theirs'], 'theirs'])
  })

  it('changed by two Editors at once keep both changes, or the first of one View', async () => {
    const second = await h.pair('editor', 'second')
    for (const id of ['a', 'b', 'c']) await change(editor, add('global', id))
    const replies = await Promise.all([
      change(editor, update('a', 'A')),
      change(second, update('b', 'B')),
      change(editor, update('c', 'First')),
      change(second, update('c', 'Second')),
    ])
    expect(replies.map((reply) => reply.json.ok)).toEqual([true, true, true, false])
    expect(errorOf(replies[3]).message).toBe(VIEW_CHANGED_REASON)
    expect((await state(viewer)).settings.views.map((v) => v.name)).toEqual(['A', 'B', 'First'])
  })

  it('keep a change that another page of the same device makes meanwhile', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `p${String(i)}`)
    await Promise.all(ids.map((id) => change(viewer, add('personal', id))))
    expect((await state(viewer)).personalViewIds?.toSorted()).toEqual(ids)
  })

  it('come with the device`s own last View, default View and focus mode', async () => {
    await change(editor, add('global', 'g1'))
    await change(editor, add('global', 'g2'), 'g2')
    await change(viewer, add('personal', 'p1'), 'p1')
    await call(viewer, 'setDefaultView', { mode: 'protect', defaultViewId: 'p1' })
    await call(viewer, 'setLaunchFullScreen', { launchFullScreen: true })
    await call(editor, 'setDefaultView', { mode: 'protect', defaultViewId: 'g1' })
    const own = async (who: Paired): Promise<unknown[]> => {
      const { settings } = await state(who)
      return [settings.lastViewId, settings.defaultViewId, settings.ui.launchFullScreen]
    }
    expect(await own(viewer)).toEqual(['p1', 'p1', true])
    expect(await own(editor)).toEqual(['g2', 'g1', false])
    const third = await h.pair('viewer', 'third')
    expect(await own(third)).toEqual(['g1', null, false])
    const config = h.core.services()?.current
    expect([config?.lastViewId, config?.defaultViewId, config?.ui.launchFullScreen]).toEqual([
      null,
      null,
      false,
    ])

    await call(viewer, 'setLastView', { mode: 'protect', viewId: 'g2' })
    await change(viewer, { kind: 'delete', id: 'p1' })
    expect(await own(viewer)).toEqual(['g2', null, true])
    // Its last View is deleted by someone else: ignored, and nothing else of it is touched.
    const before = h.devices.find(viewer.device.id)
    await change(editor, { kind: 'delete', id: 'g2' })
    expect(await own(viewer)).toEqual(['g1', null, true])
    expect(h.devices.find(viewer.device.id)).toBe(before)

    expect(errorOf(await call(viewer, 'setLastView', { mode: 'rtsp', viewId: 'g1' })).kind).toBe(
      'bad-request',
    )
    expect(errorOf(await call(viewer, 'setLastView', { viewId: 5 })).kind).toBe('invalid-request')
    expect(errorOf(await call(viewer, 'setLaunchFullScreen', {})).kind).toBe('invalid-request')
  })

  it('belong to an app mode', async () => {
    await change(editor, add('global', 'g'), 'g')
    await change(viewer, add('personal', 'p'), 'p')
    await call(editor, 'setMode', { mode: 'rtsp' })
    expect(await seen(viewer)).toEqual([[], [], null])
    for (const scope of ['global', 'personal'] as const) {
      expect(errorOf(await change(editor, add(scope, 'late'))).message).toMatch(/mode changed/)
    }
    await call(editor, 'setMode', { mode: 'protect' })
    expect(await seen(viewer)).toEqual([['g', 'p'], ['p'], 'p'])
  })

  it('never share an id that one device can see', async () => {
    await change(editor, add('global', 'g'))
    await change(editor, add('personal', 'p'))
    expect(errorOf(await change(editor, add('personal', 'g'))).kind).toBe('bad-request')
    expect(errorOf(await change(editor, add('global', 'p'))).kind).toBe('bad-request')

    // A global one comes back under an id that another device has used since.
    await change(viewer, add('personal', 'x'), 'x')
    expect((await change(editor, add('global', 'x'))).json.ok).toBe(true)
    expect(await seen(viewer)).toEqual([['g', 'x', 'x-personal'], ['x-personal'], 'x'])
    const edit = { kind: 'update', base: view('x-personal', 'x'), view: view('x-personal', 'Own') }
    expect((await change(viewer, edit)).json.ok).toBe(true)
    await change(editor, { kind: 'delete', id: 'x' })
    const { settings } = await state(viewer)
    expect(settings.views.map((v) => [v.id, v.name])).toEqual([
      ['g', 'g'],
      ['x-personal', 'Own'],
    ])
  })

  it('that are personal have a limit, in number and in size', async () => {
    for (let i = 0; i < MAX_PERSONAL_VIEWS; i += 1) {
      await change(viewer, add('personal', `p${String(i)}`))
    }
    const refused = errorOf(await change(viewer, add('personal', 'more')))
    expect(refused.message).toMatch(/50 personal Views/)
    expect((await change(viewer, update('p0', 'Still fine'))).json.ok).toBe(true)
    const huge = { kind: 'update', base: view('p1'), view: view('p1', 'x'.repeat(100_000)) }
    expect(errorOf(await change(viewer, huge)).message).toMatch(/too large/)
  })
})

it('tells every page of a global change, and only its own of a personal one', async () => {
  const pages = [editor, viewer, viewer].map((who) => h.open(API_PATHS.events, who.cookie))
  await vi.waitFor(() => {
    for (const page of pages) expect(page.received).toHaveLength(4)
  })
  const told = (): number[] =>
    pages.map(
      (page) => page.received.filter((t) => t.includes(IPC_EVENTS.stateChanged.channel)).length,
    )
  await change(viewer, add('personal', 'p'))
  await call(viewer, 'setDefaultView', { mode: 'protect', defaultViewId: 'p' })
  await call(viewer, 'setLastView', { mode: 'protect', viewId: 'p' })
  await change(viewer, add('global', 'refused'))
  await change(editor, add('global', 'g'))
  await vi.waitFor(() => {
    expect(told()).toEqual([1, 3, 3])
  })
})

describe('pairing again', () => {
  const device = (path: string, body: unknown): Promise<Reply> => h.post(path, body, editor.cookie)
  const codeFor = async (id: string): Promise<string> =>
    valueOf<PairingCode>(await device(DEVICE_CALLS.createCode.path, { deviceId: id })).code
  const pairWith = (code: string, name = 'Hall iPad'): Promise<Reply> =>
    h.post(API_PATHS.pair, { code, name })
  const cookieOf = (reply: Reply): string =>
    String(reply.headers['set-cookie']?.[0]).split(';')[0] ?? ''

  it('gives an unpaired device its Views and role back, under the new name', async () => {
    const { id } = viewer.device
    await change(viewer, add('personal', 'p'), 'p')
    const list = valueOf<Device[]>(await device(DEVICE_CALLS.revoke.path, { id }))
    expect(list[1]).toMatchObject({ id, paired: false, personalViews: 1, online: false })
    expect((await call(viewer, 'getState')).status).toBe(401)

    const again = await pairWith(await codeFor(id))
    expect(valueOf(again)).toMatchObject({ deviceId: id, name: 'Hall iPad', role: 'viewer' })
    const now = { device: viewer.device, cookie: cookieOf(again) }
    expect(await seen(now)).toEqual([['p'], ['p'], 'p'])
    expect((await call(viewer, 'getState')).status).toBe(401)
    expect(h.devices.list()).toHaveLength(2)
  })

  it('signs the old session out when the code is used, not before, and only one code works', async () => {
    const { id } = viewer.device
    const page = h.open(API_PATHS.events, viewer.cookie)
    await page.opened
    const codes = [await codeFor(id), await codeFor(id)]
    expect((await call(viewer, 'getState')).status).toBe(200)
    const again = await pairWith(codes[0] ?? '')
    expect(await page.closed).toBe(SESSION_ENDED_CLOSE)
    expect((await call(viewer, 'getState')).status).toBe(401)
    expect(errorOf(await pairWith(codes[1] ?? '')).message).toMatch(/no longer valid/)
    const cookie = cookieOf(again)
    expect((await call({ ...viewer, cookie }, 'getState')).status).toBe(200)
  })

  it('does not work with a code made before the device was unpaired', async () => {
    const { id } = viewer.device
    const code = await codeFor(id)
    await device(DEVICE_CALLS.revoke.path, { id })
    expect(errorOf(await pairWith(code)).message).toMatch(/no longer valid/)
    expect((await pairWith(await codeFor(id))).status).toBe(200)
  })

  it('does not work once the device is deleted, which other codes survive', async () => {
    const { id } = viewer.device
    const page = h.open(API_PATHS.events, viewer.cookie)
    await page.opened
    const code = await codeFor(id)
    const other = await codeFor(editor.device.id)
    await device(DEVICE_CALLS.remove.path, { id })
    expect(await page.closed).toBe(SESSION_ENDED_CLOSE)
    expect(errorOf(await pairWith(code)).message).toMatch(/no longer valid/)
    expect(errorOf(await device(DEVICE_CALLS.createCode.path, { deviceId: id })).kind).toBe(
      'not-found',
    )
    expect((await pairWith(other)).status).toBe(200)
  })

  it('loses against a delete at the same moment', async () => {
    const { id } = viewer.device
    const code = await codeFor(id)
    const [paired] = await Promise.all([pairWith(code), device(DEVICE_CALLS.remove.path, { id })])
    if (paired.status === 200) {
      const cookie = cookieOf(paired)
      expect((await call({ ...viewer, cookie }, 'getState')).status).toBe(401)
    } else expect(errorOf(paired).message).toMatch(/no longer valid/)
    expect(h.devices.find(id)).toBeNull()
  })
})

describe('the import', () => {
  const STREAM = 'rtsp-00000000-0000-4000-8000-000000000001'
  const file = {
    schemaVersion: 2,
    views: [view('i1')],
    doorLinks: { cam1: 'd1' },
    rtsp: { views: [view('r1')], streams: [{ id: STREAM, name: 'Garage' }] },
  }
  const send = (who: Paired, text: string): Promise<Reply> =>
    h.post(IMPORT_CALL.path, { text }, who.cookie)

  it('is for Editors, adds everything in one write and tells every page', async () => {
    expect((await send(viewer, JSON.stringify(file))).status).toBe(403)
    const page = h.open(API_PATHS.events, viewer.cookie)
    await page.opened
    const services = h.core.services()
    if (services === null) throw new Error('not started')
    const update = vi.spyOn(services.config, 'update')
    const done = await send(editor, JSON.stringify(file))
    expect(valueOf(done)).toEqual({ views: 2, streams: 1, doorLinks: 1, skipped: 0 })
    expect(update).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => {
      expect(page.received.join()).toContain(IPC_EVENTS.stateChanged.channel)
    })
    expect(valueOf(await send(editor, JSON.stringify(file)))).toEqual({
      views: 0,
      streams: 0,
      doorLinks: 0,
      skipped: 4,
    })
    expect(await seen(viewer)).toEqual([['i1'], [], 'i1'])
    expect((await state(viewer)).settings.doorLinks).toEqual({ cam1: 'd1' })
    expect(h.log.lines.join()).not.toMatch(/Garage|cam1|i1/)
  })

  it('brings streams that say they need an address, and take one later', async () => {
    await send(editor, JSON.stringify(file))
    const rtsp = valueOf<AppState>(await call(editor, 'setMode', { mode: 'rtsp' }))
    expect(rtsp.cameras.map((c) => c.name)).toEqual(['Garage'])
    expect(rtsp.settings.views.map((v) => v.id)).toEqual(['r1'])
    expect(rtsp.secretsStored.rtspUrls).toEqual({})
    const play = await call(viewer, 'ensureStream', { cameraId: STREAM, quality: 'low' })
    expect(errorOf(play).kind).not.toBe('internal')

    const save = (urls: object): Promise<Reply> =>
      call(editor, 'saveRtspStream', { id: STREAM, name: 'Garage', urls })
    expect(errorOf(await save({})).message).toBe('Add at least one stream address.')
    const saved = valueOf<AppState>(await save({ low: 'rtsp://camera.example/low' }))
    expect(saved.secretsStored.rtspUrls[STREAM]?.low).toBe(true)
  })

  it('refuses a broken, newer, empty or huge file, and changes nothing', async () => {
    const before = structuredClone(h.core.services()?.current)
    const newer = JSON.stringify({ ...file, schemaVersion: 99 })
    expect(errorOf(await send(editor, newer)).message).toMatch(/newer OverWatch/)
    const broken = await send(editor, '{"SECRET-TEXT')
    expect([broken.status, errorOf(broken).kind]).toEqual([400, 'bad-request'])
    for (const text of ['', ' '.repeat(1_000_001)]) {
      expect(errorOf(await send(editor, text)).message).toMatch(/empty or too large/)
    }
    expect(broken.text + h.log.lines.join()).not.toContain('SECRET-TEXT')
    expect(h.core.services()?.current).toEqual(before)
  })

  it('and a door-link save made before it do not undo each other', async () => {
    const base = (await state(editor)).revisions?.doorLinks
    const [, saved] = await Promise.all([
      send(editor, JSON.stringify(file)),
      call(editor, 'setDoorLinks', { links: { cam9: 'd9' }, base }),
    ])
    const { doorLinks } = (await state(editor)).settings
    expect(doorLinks).toEqual(saved.json.ok ? { cam9: 'd9', cam1: 'd1' } : { cam1: 'd1' })
  })
})
