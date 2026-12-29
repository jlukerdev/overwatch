// The one door into the server: HTTPS for the page and the calls, WebSockets for events and video.
//
// Without a session a browser gets the page's files, the certificate to trust, `ok` from /healthz, and
// the two calls that pair it (`session`, `pair`). Everything else is 401. Every POST and every
// WebSocket must come from this server's own page first (./hosts.ts), session or not.
//
// Sessions are looked up per request, never cached, so a revoked device or a changed role counts from
// the next call. Open sockets are ended by ./connections.ts.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:https'
import { Socket, type AddressInfo } from 'node:net'
import { IPC_EVENTS, ipcFail, ipcOk, type IpcErrorKind, type IpcResult } from '@shared/ipc'
import {
  API_PATHS,
  CallInputSchema,
  DEVICE_CALLS,
  IMPORT_CALL,
  PairInputSchema,
  type Device,
  type EventMessage,
  type SessionInfo,
} from '@shared/server'
import { isStreamName, SERVER_STREAM_PATH_PREFIX } from '@shared/streams'
import { wireParse, wireStringify } from '@shared/wire'
import type { z } from 'zod'
import type { Core } from '../core/core'
import type { Calls, Tell } from './calls'
import type { Certificates, KeyAndCert } from './certificates'
import { createConnections } from './connections'
import { DeviceError, type DeviceRecord, type DeviceStore } from './devices'
import { createEventsHub } from './events'
import { isOwnOrigin } from './hosts'
import { errorText, type ServerLog } from './log'
import type { Pairing } from './pairing'
import { editorsOnly } from './policy'
import type { StaticFiles } from './staticFiles'
import { proxyStream, refuseUpgrade } from './streamProxy'

export const MAX_BODY_BYTES = 2 * 1024 * 1024
export const SESSION_COOKIE = '__Host-overwatch_session'
/** 400 days, the most a browser keeps one. `session` sends it again, so a device in use stays. */
const COOKIE_MAX_AGE_S = 400 * 24 * 60 * 60

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  // The desktop page's policy (src/renderer/index.html) without its loopback origins: video and
  // events are on this same origin here.
  'Content-Security-Policy':
    "default-src 'self'; connect-src 'self'; media-src 'self' blob:; img-src 'self' data: blob:; " +
    "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  // No Strict-Transport-Security on purpose: with it a browser no longer lets the user past a
  // certificate it does not trust, and that is how a new device reaches /ca.crt, the first time and
  // again after the authority had to be replaced.
}

export interface HttpServerOptions {
  readonly core: Pick<Core, 'connection' | 'go2rtc' | 'streamRuntime'>
  readonly calls: Calls
  readonly devices: DeviceStore
  readonly pairing: Pairing
  readonly certificates: Certificates
  readonly files: StaticFiles
  readonly hosts: readonly string[]
  /** Where a request from anywhere else is told to go. */
  readonly publicUrl: string
  readonly log: ServerLog
}

export interface HttpServer {
  /** Resolves to the port. Rejects if it cannot be used. */
  listen(port: number): Promise<number>
  broadcast(channel: string, payload: unknown): void
  /** For new connections; open ones keep the old certificate. */
  setCertificate(pair: KeyAndCert): void
  /** Stops listening and ends every connection. */
  close(): Promise<void>
}

interface Answer {
  readonly status: number
  readonly result: IpcResult<unknown>
  /** Sets the session cookie to this token. */
  readonly token?: string
}

const answer = (status: number, result: IpcResult<unknown>, token?: string): Answer =>
  token === undefined ? { status, result } : { status, result, token }
const refuse = (status: number, kind: IpcErrorKind, message: string): Answer =>
  answer(status, ipcFail(kind, message))

const UNPAIRED = refuse(401, 'auth', 'This device is not paired with OverWatch.')
const notSaved = (done: string, undone: string): Answer =>
  refuse(
    500,
    'internal',
    `The device is ${done} and cannot open OverWatch now, but that could not be saved yet. ` +
      `OverWatch keeps trying. If the server restarts before it is saved, the device is ${undone}. ` +
      "Check that the server's disk is not full.",
  )
const WRONG_CODE = refuse(400, 'bad-request', 'That code is not right, or it is no longer valid.')

function sessionToken(req: IncomingMessage): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, value] = part.trim().split('=')
    if (name === SESSION_COOKIE && value !== undefined && /^[\w-]{43}$/.test(value)) return value
  }
  return null
}

const pathOf = (req: IncomingMessage): string => (req.url ?? '/').split('?', 1)[0] ?? '/'

/**
 * `null` when it is over the limit. The rest is still read, and dropped: answering while the browser is
 * sending would cut the connection before it sees the answer. `requestTimeout` bounds how long.
 */
function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) chunks = []
      else chunks.push(chunk)
    })
    req.on('end', () => {
      resolve(size > MAX_BODY_BYTES ? null : Buffer.concat(chunks))
    })
    req.on('error', reject)
    req.on('close', () => {
      reject(new Error('the browser went away'))
    })
  })
}

export function createHttpServer(options: HttpServerOptions): HttpServer {
  const { core, calls, devices, pairing, certificates, files, hosts, log } = options
  const connections = createConnections()

  const hub = createEventsHub({
    connections,
    log,
    onAlive: (deviceId) => {
      devices.touch(deviceId)
    },
    onGone: calls.connectionGone,
    greeting: () => {
      const manager = core.connection()
      const messages: EventMessage[] = []
      if (manager !== null) {
        messages.push(
          { channel: IPC_EVENTS.connection.channel, payload: manager.status() },
          { channel: IPC_EVENTS.cameras.channel, payload: manager.cachedCameras() },
        )
      }
      messages.push({ channel: IPC_EVENTS.streamRuntime.channel, payload: core.streamRuntime() })
      return messages
    },
  })

  const deviceList = (): Device[] =>
    devices.list().map(({ id, name, role, pairedAt, lastSeenAt, tokenHash, personalViews }) => ({
      id,
      name,
      role,
      pairedAt,
      lastSeenAt,
      online: hub.isOnline(id),
      paired: tokenHash !== null,
      personalViews: Object.values(personalViews).reduce((sum, views) => sum + views.length, 0),
    }))

  const deviceOf = (req: IncomingMessage): DeviceRecord | null => {
    const token = sessionToken(req)
    return token === null ? null : devices.findByToken(token)
  }

  const sessionInfo = (device: DeviceRecord): SessionInfo => ({
    paired: true,
    deviceId: device.id,
    name: device.name,
    role: device.role,
  })

  /** Runs `body` with the validated input. */
  async function withInput<T>(
    schema: z.ZodType<T>,
    raw: unknown,
    body: (input: T) => Promise<Answer> | Answer,
  ): Promise<Answer> {
    const input = schema.safeParse(raw)
    if (input.success) return body(input.data)
    return refuse(400, 'invalid-request', input.error.issues[0]?.message ?? 'That is not valid.')
  }

  const pair = (req: IncomingMessage, raw: unknown): Promise<Answer> =>
    withInput(PairInputSchema, raw, async ({ code, name }) => {
      // Its cookie would be replaced, leaving a device in the list that nobody holds.
      if (deviceOf(req) !== null) {
        return refuse(400, 'bad-request', 'This device is already paired. Reload the page.')
      }
      const redeemed = await pairing.redeem(code)
      if (!redeemed.ok) {
        return redeemed.locked
          ? refuse(429, 'rate-limit', 'Too many wrong codes. Wait 10 minutes and try again.')
          : WRONG_CODE
      }
      if ('deviceId' in redeemed.for) return pairAgain(redeemed.for.deviceId, name)
      const { device, token } = await devices.add({ name, role: redeemed.for.role })
      log.info(`[devices] paired ${JSON.stringify(name)} (${device.role}, ${device.id})`)
      return answer(200, ipcOk(sessionInfo(device)), token)
    })

  async function pairAgain(id: string, name: string): Promise<Answer> {
    const paired = await devices
      .pairAgain(id, name, () => {
        connections.endDevice(id)
        // A second code for it would sign this browser out again.
        pairing.cancelFor(id)
      })
      .catch((err: unknown) => {
        // Deleted since the code was used up: to whoever holds it, a code that no longer works.
        if (err instanceof DeviceError) return null
        throw err
      })
    if (paired === null) return WRONG_CODE
    const { device, token } = paired
    log.info(`[devices] paired again: ${JSON.stringify(name)} (${device.role}, ${id})`)
    return answer(200, ipcOk(sessionInfo(device)), token)
  }

  /** Editors only; the caller has checked. `by` is for the log. */
  async function deviceCall(path: string, raw: unknown, by: DeviceRecord): Promise<Answer | null> {
    const changed = (what: string, id: string): Answer => {
      log.info(`[devices] ${by.id} ${what} ${id}`)
      return answer(200, ipcOk(deviceList()))
    }
    switch (path) {
      case DEVICE_CALLS.list.path:
        return withInput(DEVICE_CALLS.list.request, raw, () => answer(200, ipcOk(deviceList())))
      case DEVICE_CALLS.createCode.path:
        return withInput(DEVICE_CALLS.createCode.request, raw, (input) => {
          if ('role' in input) return answer(200, ipcOk(pairing.createCode(input.role)))
          const device = devices.find(input.deviceId)
          return device === null
            ? refuse(400, 'not-found', 'That device no longer exists.')
            : answer(200, ipcOk(pairing.createCode(device.role, device.id)))
        })
      case DEVICE_CALLS.rename.path:
        return withInput(DEVICE_CALLS.rename.request, raw, async ({ id, name }) => {
          await devices.rename(id, name)
          return changed('renamed', id)
        })
      case DEVICE_CALLS.setRole.path:
        return withInput(DEVICE_CALLS.setRole.request, raw, async ({ id, role }) => {
          const before = devices.find(id)?.role
          await devices.setRole(id, role)
          // Its open pages still show the old role.
          if (before !== role) hub.reconnect(id)
          return changed(`made ${role}:`, id)
        })
      case DEVICE_CALLS.revoke.path:
        return withInput(DEVICE_CALLS.revoke.request, raw, async ({ id }) => {
          const saved = await devices.revoke(id, () => {
            connections.endDevice(id)
            // A code made before would let the device straight back in.
            pairing.cancelFor(id)
          })
          const done = changed('unpaired', id)
          return saved ? done : notSaved('unpaired', 'paired again')
        })
      case DEVICE_CALLS.remove.path:
        return withInput(DEVICE_CALLS.remove.request, raw, async ({ id }) => {
          const saved = await devices.remove(id, () => {
            connections.endDevice(id)
            pairing.cancelFor(id)
          })
          const done = changed('deleted', id)
          return saved ? done : notSaved('deleted', 'back')
        })
      default:
        return null
    }
  }

  /** To the caller's pages too: a request does not say which of them it came from. */
  function stateChanged(tell: Tell, by: DeviceRecord): void {
    if (tell === 'nobody') return
    hub.broadcast(IPC_EVENTS.stateChanged.channel, null, tell === 'own' ? by.id : undefined)
  }

  async function post(req: IncomingMessage, path: string): Promise<Answer> {
    if (!isOwnOrigin(req.headers, hosts)) {
      return refuse(403, 'bad-request', `Open OverWatch at ${options.publicUrl} and try again.`)
    }
    const isOpen = path === API_PATHS.session || path === API_PATHS.pair
    // Before the body is read: an unpaired browser cannot make the server do work.
    if (!isOpen && deviceOf(req) === null) return UNPAIRED
    if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
      return refuse(415, 'invalid-request', 'Only JSON is accepted.')
    }
    const body = await readBody(req)
    if (body === null) return refuse(413, 'invalid-request', 'That is too much data.')
    let raw: unknown
    try {
      raw = wireParse(body.toString('utf8'))
    } catch {
      return refuse(400, 'invalid-request', 'That is not valid JSON.')
    }

    if (path === API_PATHS.pair) return pair(req, raw)
    // Looked up after the body has arrived: a slow request must not outlive a revoke.
    const device = deviceOf(req)
    if (device !== null) devices.touch(device.id)
    if (path === API_PATHS.session) {
      const token = sessionToken(req)
      return device === null || token === null
        ? answer(200, ipcOk<SessionInfo>({ paired: false }))
        : answer(200, ipcOk(sessionInfo(device)), token)
    }
    if (device === null) return UNPAIRED
    if (path === API_PATHS.call) {
      return withInput(CallInputSchema, raw, async (input) => {
        const { result, tell } = await calls.call(
          device,
          input,
          input.connection !== undefined && hub.isLive(input.connection, device.id),
        )
        stateChanged(tell, device)
        return answer(200, result)
      })
    }
    if (path === IMPORT_CALL.path) {
      if (device.role !== 'editor') return answer(403, editorsOnly())
      const input = IMPORT_CALL.request.safeParse(raw)
      if (!input.success) {
        return refuse(400, 'invalid-request', 'The file is empty or too large to be a config.json.')
      }
      const { result, tell } = await calls.importConfig(device, input.data.text)
      stateChanged(tell, device)
      return answer(result.ok ? 200 : 400, result)
    }
    if (path.startsWith('/api/devices/')) {
      if (device.role !== 'editor') return answer(403, editorsOnly())
      const done = await deviceCall(path, raw, device)
      if (done !== null) return done
    }
    return refuse(404, 'not-found', 'There is nothing here.')
  }

  function sendAnswer(res: ServerResponse, { status, result, token }: Answer): void {
    if (token !== undefined) {
      res.setHeader(
        'Set-Cookie',
        `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${String(COOKIE_MAX_AGE_S)}; ` +
          'HttpOnly; Secure; SameSite=Strict',
      )
    }
    send(res, status, 'application/json; charset=utf-8', Buffer.from(wireStringify(result)))
  }

  function send(res: ServerResponse, status: number, type: string, body: Buffer): void {
    if (res.destroyed) return
    res.statusCode = status
    res.setHeader('Content-Type', type)
    res.setHeader('Content-Length', body.length)
    if (!res.hasHeader('Cache-Control')) res.setHeader('Cache-Control', 'no-store')
    // Node drops the body itself for a HEAD.
    res.end(body)
  }

  function get(req: IncomingMessage, res: ServerResponse, path: string): void {
    const text = (status: number, body: string): void => {
      send(res, status, 'text/plain; charset=utf-8', Buffer.from(body))
    }
    if (path === '/healthz') {
      text(200, 'ok')
      return
    }
    if (path === '/ca.crt') {
      send(res, 200, 'application/x-x509-ca-cert', certificates.authority().der)
      return
    }
    const file = files.get(path)
    if (file === undefined) {
      text(404, 'Not found')
      return
    }
    res.setHeader('Cache-Control', file.cacheControl)
    res.setHeader('ETag', file.etag)
    if (req.headers['if-none-match'] === file.etag) {
      res.statusCode = 304
      res.end()
      return
    }
    send(res, 200, file.type, file.body)
  }

  function handle(req: IncomingMessage, res: ServerResponse): void {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value)
    const path = pathOf(req)
    if (req.method === 'GET' || req.method === 'HEAD') {
      get(req, res, path)
      return
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, HEAD, POST')
      send(res, 405, 'text/plain; charset=utf-8', Buffer.from('Not allowed'))
      return
    }
    post(req, path)
      .catch((err: unknown) => {
        if (err instanceof DeviceError) return refuse(400, err.kind, err.message)
        // A page that was closed or reloaded in the middle of a request is not worth a line.
        if (!req.destroyed || req.complete) log.error(`[http] ${path} failed: ${errorText(err)}`)
        return refuse(
          500,
          'internal',
          "Something went wrong in OverWatch. Look at the server's log.",
        )
      })
      .then((done) => {
        sendAnswer(res, done)
      })
      .catch((err: unknown) => {
        log.error(`[http] could not answer ${path}: ${errorText(err)}`)
        res.destroy()
      })
  }

  function openStream(req: IncomingMessage, socket: Socket, head: Buffer, id: string): void {
    const name = pathOf(req).slice(SERVER_STREAM_PATH_PREFIX.length)
    const sidecar = core.go2rtc()
    if (sidecar === null || !isStreamName(name) || !Object.hasOwn(sidecar.streams(), name)) {
      refuseUpgrade(socket, '404 Not Found')
      return
    }
    const port = sidecar.runtime()?.port
    const authHeader = sidecar.authHeader()
    if (port === undefined || authHeader === null) {
      refuseUpgrade(socket, '503 Service Unavailable')
      return
    }
    const end = proxyStream({
      req,
      socket,
      head,
      name,
      gateway: { port, authHeader },
    })
    socket.on('close', connections.add(id, end))
  }

  function upgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    if (!isOwnOrigin(req.headers, hosts)) {
      refuseUpgrade(socket, '403 Forbidden')
      return
    }
    const device = deviceOf(req)
    if (device === null) {
      refuseUpgrade(socket, '401 Unauthorized')
      return
    }
    const path = pathOf(req)
    if (path === API_PATHS.events) hub.accept(device.id, req, socket, head)
    else if (path.startsWith(SERVER_STREAM_PATH_PREFIX)) openStream(req, socket, head, device.id)
    else refuseUpgrade(socket, '404 Not Found')
  }

  const server = createServer(
    {
      ...certificates.server(),
      minVersion: 'TLSv1.2',
      handshakeTimeout: 10_000,
      headersTimeout: 10_000,
      requestTimeout: 30_000,
      keepAliveTimeout: 30_000,
      maxHeaderSize: 16 * 1024,
    },
    handle,
  )
  server.on('upgrade', (req, socket, head) => {
    try {
      // Always one over TLS; the type is wider because Node lets a server supply its own.
      if (socket instanceof Socket) upgrade(req, socket, head)
      else socket.destroy()
    } catch (err) {
      log.error(`[http] a connection could not be opened: ${errorText(err)}`)
      socket.destroy()
    }
  })
  // Browsers that do not trust the certificate yet, port scanners: nothing to do and not worth a line.
  server.on('tlsClientError', (_err, socket) => {
    socket.destroy()
  })

  return {
    listen: (port) =>
      new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, () => {
          server.off('error', reject)
          server.on('error', (err) => {
            log.error(`[http] ${errorText(err)}`)
          })
          resolve((server.address() as AddressInfo).port)
        })
      }),
    broadcast: (channel, payload) => {
      hub.broadcast(channel, payload)
    },
    setCertificate: (pair) => {
      server.setSecureContext({ ...pair, minVersion: 'TLSv1.2' })
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve()
        })
        hub.close()
        connections.endAll()
        server.closeAllConnections()
      }),
  }
}
