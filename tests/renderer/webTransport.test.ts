// The web client's transport, server API, full screen, reload guard and pairing form (src/web).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBridge } from '@shared/bridge'
import { IPC, IPC_EVENTS, ipcFail, ipcOk } from '@shared/ipc'
import {
  API_PATHS,
  HEARTBEAT_CHANNEL,
  HELLO_CHANNEL,
  SESSION_ENDED_CLOSE,
  type SessionInfo,
} from '@shared/server'
import { wireStringify } from '@shared/wire'
import type { SocketLike } from '../../src/web/eventSocket'
import { createFullScreen } from '../../src/web/fullScreen'
import {
  createPost,
  type Post,
  ServerUnreachableError,
  SessionEndedError,
  UNREACHABLE_TEXT,
} from '../../src/web/http'
import { pairingFieldErrors } from '../../src/web/pairingForm'
import { claimReload, clearReload, RELOAD_GUARD_MS } from '../../src/web/reloadGuard'
import { createServerApi } from '../../src/web/serverApi'
import { createWebTransport, type PairedSession } from '../../src/web/transport'

const OWN = '3f1c6a52-8a0e-4c1b-9d55-0c5b8f4a1e01'
const session: PairedSession = { paired: true, deviceId: OWN, name: 'Desk', role: 'editor' }

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
}

function setup(options: { now?: SessionInfo; call?: () => unknown } = {}) {
  const sockets: SocketLike[] = []
  const post = vi.fn<Post>((path) =>
    Promise.resolve().then((): unknown => {
      if (path === API_PATHS.session) return ipcOk(options.now ?? session)
      return options.call ? options.call() : ipcFail('internal', 'nothing here')
    }),
  )
  const onSessionChanged = vi.fn()
  let fullScreen = false
  const fullScreenListeners: (() => void)[] = []
  const transport = createWebTransport({
    session,
    keepAwake: { set: (on) => Promise.resolve(on) },
    post,
    openSocket: () => {
      const socket: SocketLike = {
        onopen: null,
        onclose: null,
        onmessage: null,
        close: () => undefined,
      }
      sockets.push(socket)
      return socket
    },
    setTimer: () => 1,
    clearTimer: () => undefined,
    now: () => 0,
    newId: () => '3f1c6a52-8a0e-4c1b-9d55-0c5b8f4a1e09',
    onSteady: () => undefined,
    fullScreen: {
      state: () => ({ fullScreen }),
      set: (on) => {
        fullScreen = on
        for (const listener of fullScreenListeners) listener()
        return Promise.resolve(ipcOk(null))
      },
      onChange: (listener) => fullScreenListeners.push(listener),
    },
    onSessionChanged,
  })
  return { transport, post, sockets, onSessionChanged }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('createPost', () => {
  const answer = (status: number, text: string): typeof fetch =>
    vi.fn(() => Promise.resolve(new Response(text, { status })))

  it('carries bytes both ways and returns a failure envelope whatever its status', async () => {
    const bytes = new Uint8Array([1, 2, 255])
    const fetchFn = vi.fn((_path: unknown, init?: RequestInit) =>
      Promise.resolve(new Response(init?.body as string)),
    )
    expect(await createPost(fetchFn as typeof fetch)('/x', { bytes })).toEqual({ bytes })
    const refusal = ipcFail('disabled', 'no')
    expect(await createPost(answer(403, wireStringify(refusal)))('/x', {})).toEqual(refusal)
  })

  it('tells an ended session from a server that did not answer', async () => {
    await expect(createPost(answer(401, '{}'))('/x', {})).rejects.toThrow(SessionEndedError)
    await expect(createPost(answer(502, '<html>'))('/x', {})).rejects.toThrow(
      ServerUnreachableError,
    )
    const offline = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')))
    await expect(createPost(offline)('/x', {})).rejects.toThrow(UNREACHABLE_TEXT)
  })
})

describe('createWebTransport', () => {
  it('sends a call as channel and payload', async () => {
    const t = setup({ call: () => ipcOk([]) })
    const api = createBridge(t.transport, '1.0.0')
    expect(await api.listCameras()).toEqual(ipcOk([]))
    expect(t.post.mock.calls[0]?.slice(0, 2)).toEqual([
      API_PATHS.call,
      { channel: IPC.listCameras.channel, payload: undefined },
    ])
  })

  it('answers an unreachable server with a plain sentence, no channel name', async () => {
    const t = setup({
      call: () => {
        throw new ServerUnreachableError()
      },
    })
    const result = await createBridge(t.transport, '1.0.0').listCameras()
    expect(result).toEqual(ipcFail('network', UNREACHABLE_TEXT, { retryable: true }))
    expect(t.onSessionChanged).not.toHaveBeenCalled()
  })

  it('answers the window calls itself and gives the window state on subscribing', async () => {
    const t = setup()
    const api = createBridge(t.transport, '1.0.0')
    const seen: boolean[] = []
    api.onWindowState((state) => seen.push(state.fullScreen))
    await flush()
    expect(seen).toEqual([false])
    expect(await api.setFullScreen({ fullScreen: true })).toEqual(ipcOk(null))
    expect(seen).toEqual([false, true])
    expect(await api.setViewVisible({ visible: true })).toEqual(
      ipcOk({ preventingDisplaySleep: true }),
    )
    expect(await api.setViewVisible({ visible: false })).toEqual(
      ipcOk({ preventingDisplaySleep: false }),
    )
    expect(t.post).not.toHaveBeenCalled()
  })

  it('passes pushes on, drops what is not one, and stops after unsubscribing', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const t = setup()
    const listener = vi.fn()
    const off = t.transport.subscribe('vp:event/x', listener)
    t.transport.start()
    const push = (data: unknown): void => t.sockets[0]?.onmessage?.({ data })
    push(wireStringify({ channel: 'vp:event/x', payload: 1 }))
    push('not json')
    push('{"payload":2}')
    expect(listener.mock.calls).toEqual([[1]])
    off()
    push(wireStringify({ channel: 'vp:event/x', payload: 3 }))
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('names the connection of the hello in door calls, and keeps the hello to itself', async () => {
    const t = setup()
    const hello = vi.fn()
    t.transport.subscribe(HELLO_CHANNEL, hello)
    const api = createBridge(t.transport, '1.0.0')
    t.transport.start()
    t.sockets[0]?.onopen?.()
    expect((await api.unlockDoor({ cameraRef: 'cam1' })).ok).toBe(false)
    expect(t.post).not.toHaveBeenCalled()
    t.sockets[0]?.onmessage?.({
      data: wireStringify({ channel: HELLO_CHANNEL, payload: { connection: OWN } }),
    })
    await api.unlockDoor({ cameraRef: 'cam1' })
    expect(t.post.mock.calls[0]?.[1]).toMatchObject({ connection: OWN })
    t.post.mockClear()
    t.transport.wake(true)
    await api.unlockDoor({ cameraRef: 'cam1' })
    expect(t.post).not.toHaveBeenCalled()
    expect(hello).not.toHaveBeenCalled()
  })

  it('emits recover after a reopen only', async () => {
    const t = setup()
    const recover = vi.fn()
    t.transport.subscribe(IPC_EVENTS.recover.channel, recover)
    t.transport.start()
    t.sockets[0]?.onopen?.()
    expect(recover).not.toHaveBeenCalled()
    t.transport.wake(true)
    t.sockets[1]?.onopen?.()
    expect(recover).toHaveBeenCalledExactlyOnceWith({ reason: 'network' })
    await flush()
    expect(t.onSessionChanged).not.toHaveBeenCalled()
  })

  it('asks for the state again after every open, and keeps the heartbeat to itself', () => {
    const t = setup()
    const changed = vi.fn()
    const heartbeat = vi.fn()
    t.transport.subscribe(IPC_EVENTS.stateChanged.channel, changed)
    t.transport.subscribe(HEARTBEAT_CHANNEL, heartbeat)
    t.transport.start()
    t.sockets[0]?.onopen?.()
    expect(changed).toHaveBeenCalledTimes(1)
    t.transport.wake(true)
    t.sockets[1]?.onopen?.()
    expect(changed).toHaveBeenCalledTimes(2)
    t.sockets[1]?.onmessage?.({
      data: wireStringify({ channel: HEARTBEAT_CHANNEL, payload: null }),
    })
    expect(heartbeat).not.toHaveBeenCalled()
    t.sockets[1]?.onmessage?.({
      data: wireStringify({ channel: IPC_EVENTS.stateChanged.channel, payload: null }),
    })
    expect(changed).toHaveBeenCalledTimes(3)
  })

  it('ends the page once on a 401, and sends nothing more', async () => {
    const t = setup({
      call: () => {
        throw new SessionEndedError()
      },
    })
    const api = createBridge(t.transport, '1.0.0')
    await Promise.all([api.listCameras(), api.getState()])
    expect(t.onSessionChanged).toHaveBeenCalledTimes(1)
    t.post.mockClear()
    expect((await api.listCameras()).ok).toBe(false)
    expect(t.post).not.toHaveBeenCalled()
  })

  it('ends the page on the close code', () => {
    const t = setup()
    t.transport.start()
    t.sockets[0]?.onclose?.({ code: SESSION_ENDED_CLOSE })
    expect(t.onSessionChanged).toHaveBeenCalledTimes(1)
  })

  it.each<[string, SessionInfo]>([
    ['is not paired any more', { paired: false }],
    ['has another role', { ...session, role: 'viewer' }],
  ])('asks after a refused socket, and ends the page when it %s', async (_name, now) => {
    const t = setup({ now })
    t.transport.start()
    t.sockets[0]?.onclose?.({ code: 1006 })
    await flush()
    expect(t.onSessionChanged).toHaveBeenCalledTimes(1)
  })
})

describe('createServerApi', () => {
  it('ends the page when this device gives up its own role, not for another device', async () => {
    const changed = vi.fn()
    const api = createServerApi(session, () => Promise.resolve(ipcOk([])), changed)
    await api.setDeviceRole({ id: '3f1c6a52-8a0e-4c1b-9d55-0c5b8f4a1e02', role: 'viewer' })
    expect(changed).not.toHaveBeenCalled()
    await api.setDeviceRole({ id: OWN, role: 'viewer' })
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('ends the page when this device deletes itself, not another one', async () => {
    const changed = vi.fn()
    const api = createServerApi(session, () => Promise.resolve(ipcOk([])), changed)
    await api.deleteDevice({ id: '3f1c6a52-8a0e-4c1b-9d55-0c5b8f4a1e02' })
    expect(changed).not.toHaveBeenCalled()
    await api.deleteDevice({ id: OWN })
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('never rejects', async () => {
    const api = createServerApi(
      session,
      () => Promise.reject(new ServerUnreachableError()),
      vi.fn(),
    )
    expect(await api.listDevices()).toEqual(
      ipcFail('network', UNREACHABLE_TEXT, { retryable: true }),
    )
  })
})

describe('createFullScreen', () => {
  it('uses the webkit names where they are all there is', async () => {
    const request = vi.fn()
    const page = {
      documentElement: { webkitRequestFullscreen: request },
      webkitFullscreenElement: null,
      addEventListener: vi.fn(),
    }
    expect(await createFullScreen(page).set(true)).toEqual(ipcOk(null))
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('fails cleanly where there is no full screen or the browser refuses', async () => {
    const none = createFullScreen({ documentElement: {}, addEventListener: vi.fn() })
    expect(await none.set(true)).toMatchObject({ ok: false, error: { kind: 'disabled' } })
    const refused = createFullScreen({
      documentElement: { requestFullscreen: () => Promise.reject(new TypeError('gesture')) },
      addEventListener: vi.fn(),
    })
    expect(await refused.set(true)).toMatchObject({ ok: false })
  })
})

describe('claimReload', () => {
  const store = () => {
    const values = new Map<string, string>()
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    }
  }

  it('allows one reload, and another only after a while', () => {
    const storage = store()
    expect(claimReload(storage, 1_000_000)).toBe(true)
    expect(claimReload(storage, 1_000_000 + RELOAD_GUARD_MS - 1)).toBe(false)
    expect(claimReload(storage, 1_000_000 + RELOAD_GUARD_MS)).toBe(true)
  })

  it('allows the next one at once when the page has worked in between', () => {
    const storage = store()
    expect(claimReload(storage, 1_000_000)).toBe(true)
    clearReload(storage)
    expect(claimReload(storage, 1_000_001)).toBe(true)
  })

  it('never reloads by itself without storage', () => {
    expect(claimReload(null, 1)).toBe(false)
    const broken = {
      getItem: () => null,
      setItem: () => {
        throw new Error('blocked')
      },
    }
    expect(claimReload(broken, 1)).toBe(false)
  })
})

describe('pairingFieldErrors', () => {
  it('accepts any case, dashes and spaces', () => {
    expect(pairingFieldErrors({ code: ' abcd efgh', name: 'Desk' })).toEqual({})
    expect(pairingFieldErrors({ code: 'AB-CD-EF-GH', name: 'Desk' })).toEqual({})
  })

  it('names each field that is wrong', () => {
    expect(pairingFieldErrors({ code: '', name: ' ' })).toEqual({
      code: 'Enter the pairing code.',
      name: 'Enter a name for this device.',
    })
    expect(pairingFieldErrors({ code: 'ABC', name: 'Desk' }).code).toContain('ABCD-EFGH')
  })
})
