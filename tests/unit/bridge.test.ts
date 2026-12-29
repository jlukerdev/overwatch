// F2.0.0-2: `createBridge` (src/shared/bridge.ts), the API behind `window.viewProtect` on the desktop
// and in the browser. A fake transport stands in for Electron's IPC or the server connection.
import { createBridge, type BridgeTransport } from '@shared/bridge'
import {
  IPC,
  IPC_EVENTS,
  ipcFail,
  ipcOk,
  type IpcResult,
  type Unsubscribe,
  type ViewProtectApi,
} from '@shared/ipc'
import { defaultAccessPolling } from '@shared/models'
import { streamHandle } from '@shared/streams'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const CAM = '66f1a2b3c4d5e6f708192a3b'

function setup(answer: (channel: string, payload: unknown) => unknown = () => ipcOk(null)) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  const invoke = vi.fn((channel: string, payload: unknown) =>
    Promise.resolve(answer(channel, payload)),
  )
  const transport: BridgeTransport = {
    invoke,
    subscribe: (channel, listener) => {
      const set = listeners.get(channel) ?? new Set()
      listeners.set(channel, set.add(listener))
      return () => {
        set.delete(listener)
      }
    },
  }
  const push = (channel: string, payload: unknown): void => {
    for (const listener of listeners.get(channel) ?? []) listener(payload)
  }
  return { api: createBridge(transport, '2.0.0'), invoke, listeners, push }
}

const consoleError = vi.spyOn(console, 'error')
beforeEach(() => {
  consoleError.mockReset()
})
afterEach(() => {
  vi.clearAllMocks()
})

/** One valid input per call. Exhaustive by type: a new channel does not compile without a line. */
const INPUTS: Record<keyof typeof IPC, unknown> = {
  getState: undefined,
  setConsole: { host: 'udm.local', accessEnabled: false, accessBaseUrl: null },
  setSecret: { key: 'protectApiKey', value: 'k' },
  clearSecret: { key: 'accessToken' },
  checkCertificate: { endpoint: 'protect' },
  acceptCertificate: { endpoint: 'protect', fingerprint256: 'AA:BB' },
  repinCertificate: { endpoint: 'access', fingerprint256: 'AA:BB' },
  testConnection: undefined,
  connect: undefined,
  listCameras: undefined,
  snapshot: { cameraId: CAM },
  ensureStream: { cameraId: CAM, quality: 'low' },
  changeViews: { mode: 'protect', change: { kind: 'delete', id: 'v1' } },
  setLastView: { viewId: null, mode: 'protect' },
  setDefaultView: { defaultViewId: null, mode: 'protect' },
  setLaunchFullScreen: { launchFullScreen: true },
  setMode: { mode: 'rtsp' },
  saveRtspStream: { name: 'Garden', urls: { high: 'rtsp://192.0.2.20/high' } },
  deleteRtspStream: { id: 'rtsp-00000000-0000-4000-8000-000000000001' },
  setStreams: { defaultGridQuality: 'low', defaultFillQuality: 'high' },
  cameraStreamQualities: { cameraId: CAM },
  setDoorLinks: { links: {} },
  unlockDoor: { cameraRef: CAM },
  watchDoors: { watching: true },
  watchDoorsScreen: { open: true },
  doorAction: { doorId: 'door-1', action: 'unlock' },
  setDoorEmergency: { lockdown: true, evacuation: false },
  setAccessPolling: defaultAccessPolling(),
  setViewVisible: { visible: true },
  setFullScreen: { fullScreen: true },
}
const CALLS = Object.keys(IPC) as (keyof typeof IPC)[]
const EVENTS = Object.keys(IPC_EVENTS) as (keyof typeof IPC_EVENTS)[]

type AnyCall = (input: unknown) => Promise<IpcResult<unknown>>
type AnyEvent = (listener: (payload: unknown) => void) => Unsubscribe
const method = (api: ViewProtectApi, name: string): unknown => Reflect.get(api, name)
const eventMethod = (name: string): string => `on${name.charAt(0).toUpperCase()}${name.slice(1)}`

describe('the API', () => {
  it('is one method per channel, one `on…` per event, the version, and frozen', () => {
    const { api } = setup()
    expect(Object.keys(api).sort()).toEqual(
      ['version', ...CALLS, ...EVENTS.map(eventMethod)].sort(),
    )
    expect(api.version).toBe('2.0.0')
    expect(Object.isFrozen(api)).toBe(true)
  })

  it.each(CALLS)('%s sends its own channel once and checks the reply', async (name) => {
    const { api, invoke } = setup(() => ipcOk('not what any channel answers'))
    const result = await (method(api, name) as AnyCall)(INPUTS[name])
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith(IPC[name].channel, IPC[name].request.parse(INPUTS[name]))
    expect(result).toEqual(
      ipcFail('invalid-response', `${IPC[name].channel} replied with an unexpected shape`),
    )
  })

  it.each(EVENTS)('%s events are subscribed on their own channel, and released', (name) => {
    const { api, listeners, push } = setup()
    const listener = vi.fn()
    const off = (method(api, eventMethod(name)) as AnyEvent)(listener)
    const { channel } = IPC_EVENTS[name]
    expect([...listeners.keys()]).toEqual([channel])

    push(channel, 'not what any event carries')
    expect(listener).not.toHaveBeenCalled()
    expect(consoleError).toHaveBeenCalledTimes(1)
    expect(String(consoleError.mock.calls[0]?.[0])).toContain(`[bridge] ${channel}: unexpected`)

    off()
    expect(listeners.get(channel)?.size).toBe(0)
  })
})

describe('a call', () => {
  it('fails on a malformed request without reaching the transport', async () => {
    const { api, invoke } = setup()
    const result = await api.ensureStream({ cameraId: '', quality: 'low' })
    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'invalid-request', retryable: false },
    })
    expect(!result.ok && result.error.message).toMatch(/^vp:streams\/ensure: cameraId: /)
    expect(invoke).not.toHaveBeenCalled()
  })

  it('sends what the schema made of the input, not the input', async () => {
    const { api, invoke } = setup()
    await api.setSecret({ key: 'protectApiKey', value: '  key  ' })
    expect(invoke).toHaveBeenCalledWith(IPC.setSecret.channel, {
      key: 'protectApiKey',
      value: 'key',
    })
  })

  it('returns a valid value, and a failure as it came', async () => {
    const handle = streamHandle({ cameraId: CAM, quality: 'low', port: 4000, epoch: 1 })
    const good = setup(() => ipcOk(handle))
    expect(await good.api.ensureStream({ cameraId: CAM, quality: 'low' })).toEqual(ipcOk(handle))

    const failure = ipcFail('gateway-down', 'Video is restarting.', { retryable: true })
    const bad = setup(() => failure)
    expect(await bad.api.ensureStream({ cameraId: CAM, quality: 'low' })).toEqual(failure)
  })

  it.each([undefined, null, 'text', {}, { ok: true }, { ok: false }])(
    'refuses a reply that is no envelope: %j',
    async (raw) => {
      const { api } = setup(() => raw)
      expect(await api.listCameras()).toMatchObject({
        ok: false,
        error: { kind: 'invalid-response' },
      })
    },
  )

  it('turns a transport that rejects or throws into a retryable failure', async () => {
    const failed = ipcFail('internal', 'vp:app/state failed: no handler', { retryable: true })
    const subscribe = (): Unsubscribe => () => undefined
    const rejecting = createBridge(
      { invoke: () => Promise.reject(new Error('no handler')), subscribe },
      '',
    )
    const throwing = createBridge(
      {
        invoke: () => {
          throw new Error('no handler')
        },
        subscribe,
      },
      '',
    )
    expect(await rejecting.getState()).toEqual(failed)
    expect(await throwing.getState()).toEqual(failed)
  })
})

describe('an event', () => {
  it('reaches the listener as parsed: payload only, unknown fields dropped', () => {
    const { api, push } = setup()
    const listener = vi.fn()
    api.onRecover(listener)
    push(IPC_EVENTS.recover.channel, { reason: 'network', extra: 1 })
    expect(listener.mock.calls).toEqual([[{ reason: 'network' }]])
  })

  it('that is malformed is dropped, and the next good one still arrives', () => {
    const { api, push } = setup()
    const listener = vi.fn()
    api.onStreamRuntime(listener)
    push(IPC_EVENTS.streamRuntime.channel, { state: 'up', port: 0, epoch: 1 })
    push(IPC_EVENTS.streamRuntime.channel, { state: 'down' })
    expect(listener.mock.calls).toEqual([[{ state: 'down' }]])
    expect(consoleError).toHaveBeenCalledTimes(1)
  })

  it('is not delivered after unsubscribing, while another listener keeps its own', () => {
    const { api, push } = setup()
    const first = vi.fn()
    const second = vi.fn()
    const off = api.onWindowState(first)
    api.onWindowState(second)
    off()
    push(IPC_EVENTS.windowState.channel, { fullScreen: true })
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledWith({ fullScreen: true })
  })
})
