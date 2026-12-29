// `/stream/<name>`: a browser's WebSocket joined to go2rtc's, which listens on loopback only and wants
// a credential the browser never gets (CON-2, SPEC §5.3).
//
// **The messages are read, not just passed on.** go2rtc's error texts can quote the source's RTSPS URL,
// and in a Protect URL the path *is* the credential. So there is a WebSocket on each side: video goes
// through as it is, of the texts only the two the player needs do, and an error's text is replaced.
// Nothing go2rtc says is logged either.
//
// The browser is let in only once go2rtc has accepted, so nothing it sends has to be kept meanwhile.
import type { IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { go2rtcWsUrl, LOOPBACK_HOST } from '@shared/streams'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { z } from 'zod'

const HANDSHAKE_TIMEOUT_MS = 10_000
/** Video always flows, so a minute without a byte either way means that one side is gone. */
const IDLE_TIMEOUT_MS = 60_000
/** go2rtc is paused while this much waits for the browser, until half of it has gone. */
export const MAX_WAITING_BYTES = 2 * 1024 * 1024
/** A browser that has not caught up by then would only get old pictures: it must connect again. */
export const STUCK_AFTER_MS = 10_000
/** Time for a last message and the goodbye to arrive, before the socket is cut. */
const CLOSE_GRACE_MS = 1000

/** A list of codecs. */
const MAX_BROWSER_MESSAGE_BYTES = 4 * 1024
/** One keyframe of a 4K stream is well under this. */
const MAX_VIDEO_MESSAGE_BYTES = 32 * 1024 * 1024

const NORMAL = 1000
const POLICY_VIOLATION = 1008

const WEBSOCKET_KEY = /^[A-Za-z0-9+/]{22}==$/

const browsers = new WebSocketServer({
  noServer: true,
  clientTracking: false,
  perMessageDeflate: false,
  maxPayload: MAX_BROWSER_MESSAGE_BYTES,
  handleProtocols: () => false,
})

export interface Gateway {
  readonly port: number
  readonly authHeader: string
}

export interface StreamProxyOptions {
  readonly req: IncomingMessage
  /** The browser's socket, right after its upgrade request. */
  readonly socket: Socket
  readonly head: Buffer
  readonly name: string
  readonly gateway: Gateway
  readonly stuckAfterMs?: number
}

/** Answers an upgrade request with a plain HTTP error and closes. */
export function refuseUpgrade(socket: Duplex, status: string): void {
  socket.on('error', () => socket.destroy())
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => {
    socket.destroy()
  })
}

const MseSchema = z.object({ type: z.literal('mse'), value: z.string() })
const GatewayMessageSchema = z.object({ type: z.string(), value: z.unknown() })
/** `video/mp4; codecs="avc1.640029,mp4a.40.2"`. No `:`, `@` or `?`, so never an address. */
const MIME = /^[\w/;= ".,+-]{1,256}$/

/** go2rtc's words for it, which the player looks for: retrying cannot help then (SPEC R7). */
const CODEC_MISMATCH = 'codecs not matched'

function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** What the browser gets for one of go2rtc's text messages, or `null` for nothing. */
export function textForBrowser(text: string): string | null {
  const message = GatewayMessageSchema.safeParse(parse(text))
  if (!message.success) return null
  const { type, value } = message.data
  if (type === 'mse') {
    return typeof value === 'string' && MIME.test(value) ? JSON.stringify({ type, value }) : null
  }
  if (type !== 'error') return null
  const mismatch = typeof value === 'string' && value.toLowerCase().includes(CODEC_MISMATCH)
  // The player takes an error for its own only when it begins with the mode.
  return JSON.stringify({
    type,
    value: mismatch ? `mse: ${CODEC_MISMATCH}` : 'mse: the stream could not be opened',
  })
}

/** What go2rtc gets for a browser's message, or `null` when it is not one the player sends. */
export function textForGateway(text: string): string | null {
  const message = MseSchema.safeParse(parse(text))
  return message.success ? JSON.stringify(message.data) : null
}

/** With ws's default `binaryType` a message is always one Buffer. */
const textOf = (data: RawData): string => (data as Buffer).toString('utf8')

/** Returns the function that cuts both connections at once. It may be called at any time, and twice. */
export function proxyStream(options: StreamProxyOptions): () => void {
  const { req, socket, head, name, gateway } = options
  if (
    req.headers.upgrade?.toLowerCase() !== 'websocket' ||
    req.headers['sec-websocket-version'] !== '13' ||
    !WEBSOCKET_KEY.test(req.headers['sec-websocket-key'] ?? '')
  ) {
    refuseUpgrade(socket, '400 Bad Request')
    return () => socket.destroy()
  }

  // Its own handshake: nothing of the browser's request reaches go2rtc.
  const upstream = new WebSocket(go2rtcWsUrl(gateway.port, name), {
    origin: `http://${LOOPBACK_HOST}:${String(gateway.port)}`,
    headers: { Authorization: gateway.authHeader },
    perMessageDeflate: false,
    maxPayload: MAX_VIDEO_MESSAGE_BYTES,
    handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
  })

  const end = (): void => {
    upstream.terminate()
    socket.destroy()
  }
  const refuse = (): void => {
    if (!socket.destroyed) refuseUpgrade(socket, '502 Bad Gateway')
  }

  socket.on('error', end)
  socket.on('end', end)
  socket.on('close', end)
  // The reason is dropped on purpose (see the top). 'close' always follows.
  upstream.on('error', () => undefined)
  upstream.once('close', refuse)
  upstream.once('open', () => {
    upstream.off('close', refuse)
    if (socket.destroyed) {
      upstream.terminate()
      return
    }
    // From here `ws` handles the half-closed socket itself, so that a goodbye can be answered.
    socket.off('end', end)
    browsers.handleUpgrade(req, socket, head, (browser) => {
      join(browser, upstream, options.stuckAfterMs ?? STUCK_AFTER_MS)
      socket.setTimeout(IDLE_TIMEOUT_MS, end)
    })
  })
  return end
}

function join(browser: WebSocket, upstream: WebSocket, stuckAfterMs: number): void {
  let stuck: NodeJS.Timeout | null = null

  const drained = (): void => {
    if (stuck === null || browser.bufferedAmount > MAX_WAITING_BYTES / 2) return
    clearTimeout(stuck)
    stuck = null
    upstream.resume()
  }
  const toBrowser = (data: RawData | string, binary: boolean): void => {
    if (browser.readyState !== WebSocket.OPEN) return
    browser.send(data, { binary }, drained)
    if (stuck !== null || browser.bufferedAmount <= MAX_WAITING_BYTES) return
    upstream.pause()
    stuck = setTimeout(() => {
      browser.terminate()
    }, stuckAfterMs)
  }
  const closeBrowser = (code: number): void => {
    upstream.terminate()
    browser.close(code)
    setTimeout(() => {
      browser.terminate()
    }, CLOSE_GRACE_MS).unref()
  }

  upstream.on('message', (data, binary) => {
    if (binary) {
      toBrowser(data, true)
      return
    }
    const text = textForBrowser(textOf(data))
    if (text !== null) toBrowser(text, false)
  })
  upstream.on('close', () => {
    closeBrowser(NORMAL)
  })

  browser.on('message', (data, binary) => {
    const text = binary ? null : textForGateway(textOf(data))
    if (text === null) closeBrowser(POLICY_VIOLATION)
    else if (upstream.readyState === WebSocket.OPEN) upstream.send(text)
  })
  // Too large a message, or not WebSocket at all. 'close' always follows.
  browser.on('error', () => undefined)
  browser.on('close', () => {
    if (stuck !== null) clearTimeout(stuck)
    upstream.terminate()
  })
}
