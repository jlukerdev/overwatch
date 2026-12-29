// F2.0.0-2: the server's WebSockets, with real ones on both sides: events, the video proxy to a
// stand-in for go2rtc, and that a revoked device loses both at once.
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import { Socket, type AddressInfo } from 'node:net'
import { IPC, IPC_EVENTS } from '@shared/ipc'
import {
  API_PATHS,
  DEVICE_CALLS,
  HEARTBEAT_CHANNEL,
  HEARTBEAT_MS,
  HELLO_CHANNEL,
  SESSION_ENDED_CLOSE,
} from '@shared/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { createConnections } from '../../src/server/connections'
import { createEventsHub } from '../../src/server/events'
import { proxyStream } from '../../src/server/streamProxy'
import { startHarness, testLog, type Gateway, type Harness, type Paired } from './serverHarness'

const AUTH = `Basic ${Buffer.from('vp_user:vp_password').toString('base64')}`
const NAME = 'cam1_low'

// The player's own check. By path, because the renderer belongs to the other TypeScript project.
const PLAYER = '../../src/renderer/src/player/mseBuffer'
const { isCodecMismatchError } = await vi.importActual<{
  isCodecMismatchError: (value: unknown) => boolean
}>(PLAYER)

/** go2rtc's WebSocket as far as the proxy sees it, with its credential check. */
async function startUpstream() {
  const requests: IncomingMessage[] = []
  const sockets: WebSocket[] = []
  const raw = new Set<Socket>()
  const wss = new WebSocketServer({ noServer: true })
  const server = createServer((_req, res) => res.writeHead(404).end())
  const state = { mode: 'accept' as 'accept' | 'refuse' | 'silent', up: true }
  server.on('connection', (socket) => {
    raw.add(socket)
    socket.on('close', () => raw.delete(socket))
    socket.on('error', () => undefined)
  })
  server.on('upgrade', (req, socket, head) => {
    requests.push(req)
    if (state.mode === 'silent') {
      // Read on, or this side would not notice that the other one left.
      socket.on('end', () => socket.end()).resume()
      return
    }
    if (state.mode === 'refuse' || req.headers.authorization !== AUTH) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n')
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.push(ws)
      ws.on('error', () => undefined)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    requests,
    sockets,
    raw,
    port,
    state,
    gateway: (): Gateway =>
      ({
        streams: () => ({ [NAME]: 'rtspx://x' }),
        runtime: () => (state.up ? { port, epoch: 1 } : null),
        authHeader: () => (state.up ? AUTH : null),
      }) as unknown as Gateway,
    stop() {
      for (const socket of raw) socket.destroy()
      server.close()
    },
  }
}

let upstream: Awaited<ReturnType<typeof startUpstream>>
let h: Harness
let editor: Paired
let viewer: Paired
beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  upstream = await startUpstream()
  h = await startHarness({ gateway: upstream.gateway })
  editor = await h.pair('editor')
  viewer = await h.pair('viewer')
})
afterEach(async () => {
  await h.stop()
  upstream.stop()
  vi.restoreAllMocks()
})

/** go2rtc's end of the nth video connection. */
async function joined(count: number): Promise<WebSocket> {
  return vi.waitFor(() => {
    const socket = upstream.sockets[count - 1]
    if (socket === undefined) throw new Error('not joined yet')
    return socket
  })
}

describe('who may open one', () => {
  it.each([API_PATHS.events, `/stream/${NAME}`])(
    '%s needs a session and our Origin',
    async (path) => {
      expect(await h.open(path).refused).toBe(401)
      expect(await h.open(path, `${viewer.cookie}x`).refused).toBe(401)
      const evil = { Origin: 'https://evil.example' }
      expect(await h.open(path, viewer.cookie, evil).refused).toBe(403)
      const rebound = { ...evil, Host: 'evil.example' }
      expect(await h.open(path, viewer.cookie, rebound).refused).toBe(403)
      expect(upstream.requests).toHaveLength(0)
    },
  )

  it.each(['/stream/cam2_low', '/stream/', '/stream/cam1_low%00', '/stream/toString', '/other'])(
    'there is nothing at %s',
    async (path) => {
      expect(await h.open(path, viewer.cookie).refused).toBe(404)
      expect(upstream.requests).toHaveLength(0)
    },
  )
})

describe('the video proxy', () => {
  it('gives go2rtc its credential, and nothing of the browser', async () => {
    const page = h.open(`/stream/${NAME}`, viewer.cookie, { 'X-Extra': 'secret' })
    await page.opened
    expect(page.socket.extensions).toBe('')
    const seen = upstream.requests[0]
    expect(seen?.url).toBe(`/api/ws?src=${NAME}`)
    const { 'sec-websocket-key': key, ...headers } = seen?.headers ?? {}
    expect(key).toBeDefined()
    expect(headers).toEqual({
      host: `127.0.0.1:${String(upstream.port)}`,
      origin: `http://127.0.0.1:${String(upstream.port)}`,
      authorization: AUTH,
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',
    })
  })

  it('passes video as it is, and of the texts only what the player needs', async () => {
    const page = h.open(`/stream/${NAME}`, viewer.cookie)
    const binary: Buffer[] = []
    page.socket.on('message', (data: Buffer, isBinary) => {
      if (isBinary) binary.push(data)
    })
    await page.opened
    const go2rtc = await joined(1)
    const asked = new Promise<string>((resolve) => {
      go2rtc.on('message', (data: Buffer) => {
        resolve(data.toString('utf8'))
      })
    })
    page.socket.send(JSON.stringify({ type: 'mse', value: 'avc1.640029', extra: 1 }))
    expect(await asked).toBe('{"type":"mse","value":"avc1.640029"}')

    const mse = { type: 'mse', value: 'video/mp4; codecs="avc1.640029,mp4a.40.2"' }
    const url = 'rtsps://192.0.2.1:7441/SECRETALIAS?enableSrtp'
    const video = [randomBytes(3 * 1024 * 1024), Buffer.from(`{"type":"error"}`), Buffer.alloc(0)]
    for (const text of [
      mse,
      { type: 'error', value: `mse: streams: dial ${url}: refused` },
      { type: 'error', value: `mse: streams: codecs not matched: video:H265 ${url}` },
      { type: 'error', value: { nested: url } },
      { type: 'mse', value: url },
      { type: 'mse', value: [url] },
      { type: 'webrtc/candidate', value: url },
      url,
      [url],
    ]) {
      go2rtc.send(JSON.stringify(text))
    }
    go2rtc.send(url)
    for (const bytes of video) go2rtc.send(bytes)
    await vi.waitFor(() => {
      expect(binary).toHaveLength(video.length)
    })
    expect(binary.every((bytes, i) => bytes.equals(video[i] ?? Buffer.of(1)))).toBe(true)

    const texts = page.received.filter((text) => text.startsWith('{"type":"') && text.length > 20)
    expect(JSON.parse(texts[0] ?? '')).toEqual(mse)
    const errors = texts.slice(1).map((text) => (JSON.parse(text) as { value: string }).value)
    expect(errors.map((value) => isCodecMismatchError(value))).toEqual([false, true, false])
    expect(errors.every((value) => value.startsWith('mse'))).toBe(true)
    expect(page.received.join()).not.toMatch(/rtsps|SECRETALIAS|192\.0\.2/)
    expect(h.log.lines.join()).not.toMatch(/rtsps|SECRETALIAS/)
  })

  it.each<[string, string | Buffer, number]>([
    ['another type', '{"type":"webrtc/offer","value":"x"}', 1008],
    ['a value that is no text', '{"type":"mse","value":{}}', 1008],
    ['no JSON', 'mse', 1008],
    ['binary', Buffer.from('{"type":"mse","value":"x"}'), 1008],
    ['too much', JSON.stringify({ type: 'mse', value: 'x'.repeat(5000) }), 1009],
  ])('closes on a browser that sends %s', async (_what, message, code) => {
    const page = h.open(`/stream/${NAME}`, viewer.cookie)
    await page.opened
    const go2rtc = await joined(1)
    const got = vi.fn()
    go2rtc.on('message', got)
    page.socket.send(message)
    expect(await page.closed).toBe(code)
    await vi.waitFor(() => {
      expect(upstream.raw.size).toBe(0)
    })
    expect(got).not.toHaveBeenCalled()
  })

  it('holds go2rtc back for a slow browser, loses nothing, and drops one that is stuck', async () => {
    // Straight at the proxy, for a shorter wait than the server's.
    const proxies = createServer()
    proxies.on('upgrade', (req, socket, head) => {
      if (!(socket instanceof Socket)) return
      const gateway = { port: upstream.port, authHeader: AUTH }
      proxyStream({ req, socket, head, name: NAME, gateway, stuckAfterMs: 1000 })
    })
    await new Promise<void>((resolve) => proxies.listen(0, '127.0.0.1', resolve))
    const url = `ws://127.0.0.1:${String((proxies.address() as AddressInfo).port)}`
    const page = new WebSocket(url)
    let bytes = 0
    page.on('message', (data: Buffer) => {
      bytes += data.length
    })
    await new Promise((resolve) => page.on('open', resolve))
    const go2rtc = await joined(1)
    const chunk = Buffer.alloc(1024 * 1024)
    const sendVideo = (): void => {
      for (let i = 0; i < 40; i += 1) go2rtc.send(chunk)
    }

    page.pause()
    sendVideo()
    await new Promise((resolve) => setTimeout(resolve, 300))
    // Most of it still waits on go2rtc's side, not in the server.
    expect(go2rtc.bufferedAmount).toBeGreaterThan(20 * chunk.length)
    page.resume()
    await vi.waitFor(
      () => {
        expect(bytes).toBe(40 * chunk.length)
      },
      { timeout: 5000 },
    )

    page.pause()
    sendVideo()
    await vi.waitFor(
      () => {
        expect(upstream.raw.size).toBe(0)
      },
      { timeout: 4000 },
    )
    page.terminate()
    proxies.close()
  })

  it('ends the other side when either goes', async () => {
    const first = h.open(`/stream/${NAME}`, viewer.cookie)
    await first.opened
    first.socket.terminate()
    await vi.waitFor(() => {
      expect(upstream.raw.size).toBe(0)
    })

    const second = h.open(`/stream/${NAME}`, viewer.cookie)
    await second.opened
    const go2rtc = await joined(2)
    go2rtc.terminate()
    await second.closed
  })

  it('answers 502 or 503 when go2rtc refuses, is down or is gone', async () => {
    upstream.state.mode = 'refuse'
    expect(await h.open(`/stream/${NAME}`, viewer.cookie).refused).toBe(502)
    upstream.state.up = false
    expect(await h.open(`/stream/${NAME}`, viewer.cookie).refused).toBe(503)
    upstream.state.up = true
    upstream.stop()
    expect(await h.open(`/stream/${NAME}`, viewer.cookie).refused).toBe(502)
  })

  it('gives up on go2rtc when the browser leaves during the handshake', async () => {
    upstream.state.mode = 'silent'
    const page = h.open(`/stream/${NAME}`, viewer.cookie)
    await vi.waitFor(() => {
      expect(upstream.requests).toHaveLength(1)
    })
    page.socket.terminate()
    await vi.waitFor(() => {
      expect(upstream.raw.size).toBe(0)
    })
  })
})

describe('events', () => {
  it('starts with the state, then sends what the core emits, doors included', async () => {
    const page = h.open(API_PATHS.events, viewer.cookie)
    await vi.waitFor(() => {
      expect(page.received).toHaveLength(5)
    })
    const channels = page.received.map((text) => (JSON.parse(text) as { channel: string }).channel)
    expect(channels).toEqual([
      HEARTBEAT_CHANNEL,
      HELLO_CHANNEL,
      IPC_EVENTS.connection.channel,
      IPC_EVENTS.cameras.channel,
      IPC_EVENTS.streamRuntime.channel,
    ])
    h.server.broadcast('vp:event/unknown', {})
    h.server.broadcast(IPC_EVENTS.windowState.channel, {})
    const sent = [
      IPC_EVENTS.recover.channel,
      IPC_EVENTS.doorStates.channel,
      IPC_EVENTS.doorsScreen.channel,
    ].map((channel) => ({ channel, payload: { some: 'thing' } }))
    for (const { channel, payload } of sent) h.server.broadcast(channel, payload)
    await vi.waitFor(() => {
      expect(page.received).toHaveLength(8)
    })
    expect(page.received.slice(5).map((text) => JSON.parse(text) as unknown)).toEqual(sent)
  })

  it("tells every page about an Editor's change, and of nothing else", async () => {
    const page = h.open(API_PATHS.events, viewer.cookie)
    await vi.waitFor(() => {
      expect(page.received).toHaveLength(5)
    })
    const call = (name: keyof typeof IPC, payload: unknown, who = editor) =>
      h.post(API_PATHS.call, { channel: IPC[name].channel, payload }, who.cookie)
    const told = (): number =>
      page.received.filter((text) => text.includes(IPC_EVENTS.stateChanged.channel)).length
    const secret = { key: 'protectApiKey', value: 'NEVER-SHOW-THIS' }

    await call('getState', undefined)
    await call('testConnection', undefined)
    await call('setLastView', { viewId: null, mode: 'protect' }, viewer)
    expect((await call('setSecret', secret, viewer)).json.ok).toBe(false)
    expect((await call('setLaunchFullScreen', { value: 'x' })).json.ok).toBe(false)
    expect((await call('setSecret', secret)).json.ok).toBe(true)
    await vi.waitFor(() => {
      expect(told()).toBe(1)
    })
    expect(page.received.join()).toContain(
      JSON.stringify({ channel: IPC_EVENTS.stateChanged.channel, payload: null }),
    )
    expect(page.received.join()).not.toContain('NEVER-SHOW-THIS')
    expect((await call('setMode', { mode: 'rtsp' })).json.ok).toBe(true)
    await vi.waitFor(() => {
      expect(told()).toBe(2)
    })
  })

  it('takes nothing from the browser', async () => {
    const page = h.open(API_PATHS.events, viewer.cookie)
    await page.opened
    page.socket.send('hi')
    expect(await page.closed).toBe(1008)
  })

  it('tells who is online, and a page whose role changed connects again', async () => {
    const online = async (): Promise<boolean[]> => {
      const reply = await h.post(DEVICE_CALLS.list.path, {}, editor.cookie)
      return reply.json.ok ? (reply.json.value as { online: boolean }[]).map((d) => d.online) : []
    }
    const page = h.open(API_PATHS.events, viewer.cookie)
    await page.opened
    expect(await online()).toEqual([false, true])
    const { id } = viewer.device
    await h.post(DEVICE_CALLS.setRole.path, { id, role: 'editor' }, editor.cookie)
    expect(await page.closed).toBe(1012)
    expect(await online()).toEqual([false, false])
  })

  it('drops a page that does not answer pings or stops reading', async () => {
    const onGone = vi.fn()
    const hub = createEventsHub({
      connections: createConnections(),
      onGone,
      log: testLog(),
      greeting: () => [],
      onAlive: () => undefined,
      pingEveryMs: 100,
      heartbeatMs: 50,
      maxBacklogBytes: 64 * 1024,
    })
    const server = createServer()
    server.on('upgrade', (req, socket, head) => {
      hub.accept(req.url ?? '', req, socket, head)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `ws://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    const alive = new WebSocket(`${url}/alive`)
    const dead = new WebSocket(`${url}/dead`, { autoPong: false })
    await Promise.all(
      [alive, dead].map((client) => new Promise((resolve) => client.on('open', resolve))),
    )
    await vi.waitFor(() => {
      expect(hub.isOnline('/dead')).toBe(false)
    })
    expect(hub.isOnline('/alive')).toBe(true)
    expect(HEARTBEAT_MS).toBe(10_000)
    const beats: string[] = []
    alive.on('message', (data: Buffer) => beats.push(data.toString('utf8')))
    await vi.waitFor(() => {
      expect(beats.length).toBeGreaterThan(1)
    })
    expect(new Set(beats)).toEqual(new Set([`{"channel":"${HEARTBEAT_CHANNEL}","payload":null}`]))

    alive.pause()
    const payload = 'x'.repeat(8 * 1024 * 1024)
    hub.broadcast(IPC_EVENTS.recover.channel, payload)
    hub.broadcast(IPC_EVENTS.recover.channel, payload)
    await vi.waitFor(() => {
      expect(hub.isOnline('/alive')).toBe(false)
    })
    for (const client of [alive, dead]) client.terminate()
    hub.close()
    server.close()
    // Once each, whichever way it went.
    expect(onGone).toHaveBeenCalledTimes(2)
    expect(new Set(onGone.mock.calls.flat()).size).toBe(2)
  })
})

it('revoking a device ends its sockets at once, and only its own', async () => {
  const events = h.open(API_PATHS.events, viewer.cookie)
  const video = h.open(`/stream/${NAME}`, viewer.cookie)
  const others = [h.open(API_PATHS.events, editor.cookie), h.open(`/stream/${NAME}`, editor.cookie)]
  await Promise.all([events, video, ...others].map((page) => page.opened))
  upstream.state.mode = 'silent'
  const pending = h.open(`/stream/${NAME}`, viewer.cookie)
  await vi.waitFor(() => {
    expect(upstream.requests).toHaveLength(3)
  })

  const { id } = viewer.device
  expect((await h.post(DEVICE_CALLS.revoke.path, { id }, editor.cookie)).status).toBe(200)
  expect(await events.closed).toBe(SESSION_ENDED_CLOSE)
  await Promise.all([video.closed, pending.closed])
  await vi.waitFor(() => {
    expect(upstream.raw.size).toBe(1)
  })
  expect(others.map((page) => page.socket.readyState)).toEqual([1, 1])
  expect(await h.open(API_PATHS.events, viewer.cookie).refused).toBe(401)
  expect(await h.open(`/stream/${NAME}`, viewer.cookie).refused).toBe(401)
})
