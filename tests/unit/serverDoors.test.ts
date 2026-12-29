// F2.0.0-5 (DEV-5): doors for several devices, over real HTTPS and WebSockets. A door call counts only
// from a page that is connected, and one confirmed action is one request to Access, whatever the
// network does.
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { IPC, ipcOk, type IpcResult, type UnlockResult } from '@shared/ipc'
import { API_PATHS, DEVICE_CALLS, HELLO_CHANNEL } from '@shared/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAccessMock } from '../../scripts/mock-access/app.ts'
import { SEED_DOORS } from '../../scripts/mock-access/doors.ts'
import { createMockServer } from '../../scripts/mock-access/http.ts'
import type { ConnectionManager } from '../../src/core/connection'
import { openCertificates } from '../../src/server/certificates'
import { createKeyCrypto } from '../../src/server/keyCrypto'
import type { CallName } from '../../src/server/policy'
import {
  startHarness,
  TEST_KEY,
  testLog,
  type Harness,
  type Paired,
  type Reply,
} from './serverHarness'

const UNLOCK = { cameraRef: 'cam1' }
const PAYLOADS = {
  watchDoors: { watching: true },
  watchDoorsScreen: { open: true },
  unlockDoor: UNLOCK,
  doorAction: { doorId: 'd', action: 'unlock' },
  setDoorEmergency: { lockdown: true, evacuation: false },
} as const
type DoorCall = keyof typeof PAYLOADS
const doorCalls = Object.keys(PAYLOADS) as DoorCall[]

let h: Harness
let editor: Paired
let viewer: Paired
beforeEach(async () => {
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined)
  }
  h = await startHarness()
  editor = await h.pair('editor', 'Office PC')
  viewer = await h.pair('viewer', 'Hall iPad')
})
afterEach(async () => {
  await h.stop()
  vi.restoreAllMocks()
})

const call = (
  who: Paired,
  name: CallName,
  payload: unknown,
  extra: { connection?: string; once?: string } = {},
): Promise<Reply> =>
  h.post(API_PATHS.call, { channel: IPC[name].channel, payload, ...extra }, who.cookie)

const errorOf = (reply: Reply): { kind: string; message: string } => {
  if (reply.json.ok) throw new Error('expected a failure')
  return reply.json.error
}

/** An open page and the id the server gave its connection. */
async function openPage(who: Paired) {
  const page = h.open(API_PATHS.events, who.cookie)
  const connection = await vi.waitFor(() => {
    const messages = page.received.map((text) => JSON.parse(text) as Hello)
    const hello = messages.find(({ channel }) => channel === HELLO_CHANNEL)
    if (hello === undefined) throw new Error('no hello yet')
    return hello.payload.connection
  })
  return { ...page, connection }
}
interface Hello {
  readonly channel: string
  readonly payload: { readonly connection: string }
}

function manager(): ConnectionManager {
  const connection = h.core.connection()
  if (connection === null) throw new Error('no connection manager')
  return connection
}

/** The manager's door methods, answering without a console. */
function fakeDoors() {
  const m = manager()
  const refused = { ok: false, error: { kind: 'internal', message: 'fake' } } as never
  return {
    watchDoors: vi.spyOn(m, 'watchDoors').mockReturnValue(ipcOk({})),
    watchDoorsScreen: vi.spyOn(m, 'watchDoorsScreen').mockReturnValue(refused),
    unlockDoor: vi.spyOn(m, 'unlockDoor').mockResolvedValue(refused),
    doorAction: vi.spyOn(m, 'doorAction').mockResolvedValue(refused),
    setDoorEmergency: vi.spyOn(m, 'setDoorEmergency').mockResolvedValue(refused),
  }
}

describe('who may use the doors', () => {
  it('every paired device, named to the backend by its record', async () => {
    const doors = fakeDoors()
    for (const who of [editor, viewer]) {
      const { connection } = await openPage(who)
      const caller = { watcher: connection, device: { id: who.device.id, name: who.device.name } }
      for (const name of doorCalls) {
        await call(who, name, PAYLOADS[name], { connection, once: randomUUID() })
        expect(doors[name]).toHaveBeenLastCalledWith(expect.anything(), caller)
      }
    }
  })

  it('nobody without a page of their own that is connected', async () => {
    const doors = fakeDoors()
    const others = await openPage(editor)
    const closed = await openPage(viewer)
    closed.socket.terminate()
    await vi.waitFor(async () => {
      const list = await h.post(DEVICE_CALLS.list.path, {}, editor.cookie)
      expect(list.text).toContain('"online":false')
    })
    for (const connection of [undefined, randomUUID(), others.connection, closed.connection]) {
      for (const name of doorCalls) {
        const reply = await call(viewer, name, PAYLOADS[name], {
          ...(connection === undefined ? {} : { connection }),
          once: randomUUID(),
        })
        expect(errorOf(reply)).toMatchObject({
          kind: 'network',
          message: expect.stringContaining('nothing was sent') as string,
        })
      }
    }
    for (const spy of Object.values(doors)) expect(spy).not.toHaveBeenCalled()
    // One line per refused change (three calls, four times), and none for a watch.
    const lines = h.log.lines.filter((line) => line.startsWith('[doors]'))
    expect(lines).toHaveLength(12)
    expect(lines[0]).toContain(viewer.device.id)
  })

  it('not a revoked device, nor a page that is being closed for a new role', async () => {
    const doors = fakeDoors()
    const page = await openPage(viewer)
    const { id } = viewer.device
    const ask = (): Promise<Reply> =>
      call(viewer, 'unlockDoor', UNLOCK, { connection: page.connection, once: randomUUID() })
    await h.post(DEVICE_CALLS.setRole.path, { id, role: 'editor' }, editor.cookie)
    expect(errorOf(await ask()).kind).toBe('network')
    await h.post(DEVICE_CALLS.revoke.path, { id }, editor.cookie)
    expect((await ask()).status).toBe(401)
    expect(doors.unlockDoor).not.toHaveBeenCalled()
  })
})

describe('one confirmed action is one request (DOOR-3)', () => {
  it('a request that arrives twice reaches the backend once, with the same answer', async () => {
    const doors = fakeDoors()
    const { connection } = await openPage(viewer)
    let finish: (result: IpcResult<UnlockResult>) => void = () => undefined
    doors.unlockDoor.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    const once = randomUUID()
    const ask = (): Promise<Reply> => call(viewer, 'unlockDoor', UNLOCK, { connection, once })
    const both = [ask(), ask()]
    await vi.waitFor(() => {
      expect(doors.unlockDoor).toHaveBeenCalled()
    })
    const answer = ipcOk<UnlockResult>({
      doorId: 'd',
      cameraName: 'Porch',
      outcome: 'unlocked',
      reason: null,
    })
    finish(answer)
    const replies = [...(await Promise.all(both)), await ask()]
    expect(replies.map((reply) => reply.json)).toEqual([answer, answer, answer])
    expect(doors.unlockDoor).toHaveBeenCalledTimes(1)
    // A new action is a new request.
    await call(viewer, 'unlockDoor', UNLOCK, { connection, once: randomUUID() })
    expect(doors.unlockDoor).toHaveBeenCalledTimes(2)
  })

  it('a repeat that arrives after the page is gone still gets the real answer', async () => {
    const doors = fakeDoors()
    const page = await openPage(viewer)
    const body = { connection: page.connection, once: randomUUID() }
    const first = await call(viewer, 'unlockDoor', UNLOCK, body)
    const gone = vi.spyOn(manager(), 'doorWatcherGone')
    page.socket.terminate()
    await vi.waitFor(() => {
      expect(gone).toHaveBeenCalled()
    })
    expect((await call(viewer, 'unlockDoor', UNLOCK, body)).json).toEqual(first.json)
    // Only for the device that asked.
    expect(errorOf(await call(editor, 'unlockDoor', UNLOCK, body)).kind).toBe('network')
    expect(doors.unlockDoor).toHaveBeenCalledTimes(1)
  })

  it('a change without an id of its own is refused; a watch needs none', async () => {
    const doors = fakeDoors()
    const { connection } = await openPage(viewer)
    expect(errorOf(await call(viewer, 'unlockDoor', UNLOCK, { connection })).kind).toBe(
      'invalid-request',
    )
    expect(doors.unlockDoor).not.toHaveBeenCalled()
    expect((await call(viewer, 'watchDoors', { watching: true }, { connection })).json.ok).toBe(
      true,
    )
  })
})

it('a watch ends with the page that asked, and only that one', async () => {
  const gone = vi.spyOn(manager(), 'doorWatcherGone')
  const tabs = [await openPage(viewer), await openPage(viewer)] as const
  expect(tabs[0].connection).not.toBe(tabs[1].connection)
  tabs[0].socket.close()
  await vi.waitFor(() => {
    expect(gone.mock.calls).toEqual([[tabs[0].connection]])
  })
  const { id } = viewer.device
  await h.post(DEVICE_CALLS.revoke.path, { id }, editor.cookie)
  // At once, not when the browser has closed its end.
  expect(gone.mock.calls).toEqual([[tabs[0].connection], [tabs[1].connection]])
  await tabs[1].closed
  expect(gone).toHaveBeenCalledTimes(2)
})

it('a View-only device unlocks the linked door once, and the log names it', async () => {
  const front = SEED_DOORS.find((door) => door.name === 'Front Door')
  if (front === undefined) throw new Error('seed doors changed')
  const token = 'vp-test-access-token-NEVER-LOG-THIS'
  const requests: string[] = []
  const certificates = await openCertificates({
    dataDir: join(h.dir, 'access'),
    hosts: ['127.0.0.1'],
    crypto: createKeyCrypto(TEST_KEY),
    log: testLog(),
  })
  const access = createMockServer({
    mock: createAccessMock({ token }),
    ...certificates.server(),
    log: (line) => requests.push(line),
  })
  await new Promise<void>((resolve) => {
    access.server.listen(0, '127.0.0.1', resolve)
  })
  const port = String((access.server.address() as AddressInfo).port)
  const setUp = async (name: CallName, payload: unknown): Promise<unknown> => {
    const { json } = await call(editor, name, payload)
    if (!json.ok) throw new Error(`${name}: ${json.error.message}`)
    return json.value
  }
  try {
    await setUp('setConsole', {
      host: '127.0.0.1',
      accessEnabled: true,
      accessBaseUrl: `https://127.0.0.1:${port}/api/v1/developer`,
    })
    await setUp('setSecret', { key: 'accessToken', value: token })
    const seen = (await setUp('checkCertificate', { endpoint: 'access' })) as {
      cert: { fingerprint256: string }
    }
    await setUp('acceptCertificate', {
      endpoint: 'access',
      fingerprint256: seen.cert.fingerprint256,
    })
    const { revisions } = (await setUp('getState', undefined)) as {
      revisions: { doorLinks: string }
    }
    await setUp('setDoorLinks', { links: { cam1: front.id }, base: revisions.doorLinks })

    const { connection } = await openPage(viewer)
    const reply = await call(viewer, 'unlockDoor', UNLOCK, { connection, once: randomUUID() })
    expect(reply.json).toMatchObject({ ok: true, value: { doorId: front.id, outcome: 'unlocked' } })
    expect(requests.filter((line) => line.includes('/unlock'))).toHaveLength(1)
    const text = await vi.waitFor(async () => {
      const lines = await readFile(join(h.dataDir, 'logs', 'unlock.log'), 'utf8')
      expect(lines).toMatch(/\n$/)
      return lines
    })
    expect(JSON.parse(text)).toMatchObject({
      action: 'unlock',
      doorId: front.id,
      result: 'success',
      deviceId: viewer.device.id,
      deviceName: 'Hall iPad',
    })
    expect(text).not.toContain(token)
  } finally {
    await access.close()
  }
})
