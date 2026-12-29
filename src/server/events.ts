// `/api/events`: what Electron's `webContents.send` is on the desktop. One WebSocket per open page,
// server to browser only. A page asks for the state when it connects, so an event is never kept for
// one that is not there.
import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import {
  HEARTBEAT_CHANNEL,
  HEARTBEAT_MS,
  HELLO_CHANNEL,
  SESSION_ENDED_CLOSE,
  type EventMessage,
} from '@shared/server'
import { wireStringify } from '@shared/wire'
import { WebSocketServer, type WebSocket } from 'ws'
import type { Connections } from './connections'
import type { ServerLog } from './log'
import { isEventSent } from './policy'

/** Also how long a page that vanished (an iPad that left the Wi-Fi) can look online: twice this. */
export const PING_EVERY_MS = 20_000
/** Events are small, so a page this far behind is not reading at all. */
export const MAX_BACKLOG_BYTES = 4 * 1024 * 1024
/** How long a page gets to answer a close before its socket is cut. */
const CLOSE_GRACE_MS = 1000

const POLICY_VIOLATION = 1008
const GOING_AWAY = 1001
const RESTART = 1012

export interface EventsHub {
  /** The caller has checked the origin and the session. */
  accept(deviceId: string, req: IncomingMessage, socket: Duplex, head: Buffer): void
  /**
   * Sends to every page, or to those of one device, unless the channel is not for browsers
   * (./policy.ts).
   */
  broadcast(channel: string, payload: unknown, deviceId?: string): void
  isOnline(deviceId: string): boolean
  /** Whether this connection (HELLO_CHANNEL) is open now and belongs to this device. */
  isLive(connection: string, deviceId: string): boolean
  /** Makes the device's pages connect again, which is when they check who they are. */
  reconnect(deviceId: string): void
  close(): void
}

export interface EventsHubOptions {
  readonly connections: Connections
  /** What a page is told first, after a heartbeat. */
  readonly greeting: () => readonly EventMessage[]
  /** The device answered a ping or opened or closed a page. */
  readonly onAlive: (deviceId: string) => void
  /** A connection ended or is being ended. Once, before anything else can happen on it. */
  readonly onGone: (connection: string) => void
  readonly log: ServerLog
  readonly pingEveryMs?: number
  readonly heartbeatMs?: number
  readonly maxBacklogBytes?: number
}

interface Page {
  readonly deviceId: string
  readonly connection: string
  answered: boolean
}

export function createEventsHub(options: EventsHubOptions): EventsHub {
  const { connections, onAlive, onGone, log } = options
  const maxBacklog = options.maxBacklogBytes ?? MAX_BACKLOG_BYTES
  const server = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    maxPayload: 1024,
    perMessageDeflate: false,
  })
  const pages = new Map<WebSocket, Page>()
  /** Connection → device. One that is closing is in `pages` a little longer, but no longer here. */
  const live = new Map<string, string>()

  function leave({ connection }: Page): void {
    if (live.delete(connection)) onGone(connection)
  }

  function cut(page: WebSocket, state: Page): void {
    leave(state)
    page.terminate()
  }

  function send(page: WebSocket, state: Page, text: string): void {
    if (page.readyState !== page.OPEN) return
    if (page.bufferedAmount > maxBacklog) {
      log.warn('[events] a page stopped reading and was disconnected')
      cut(page, state)
      return
    }
    page.send(text)
  }

  function close(page: WebSocket, state: Page, code: number): void {
    leave(state)
    page.close(code)
    setTimeout(() => {
      page.terminate()
    }, CLOSE_GRACE_MS).unref()
  }

  const pinger = setInterval(() => {
    for (const [page, state] of pages) {
      if (!state.answered) {
        cut(page, state)
        continue
      }
      state.answered = false
      page.ping()
    }
  }, options.pingEveryMs ?? PING_EVERY_MS)
  pinger.unref()

  const heartbeat = wireStringify({
    channel: HEARTBEAT_CHANNEL,
    payload: null,
  } satisfies EventMessage)
  const heart = setInterval(() => {
    for (const [page, state] of pages) send(page, state, heartbeat)
  }, options.heartbeatMs ?? HEARTBEAT_MS)
  heart.unref()

  return {
    accept(deviceId, req, socket, head) {
      server.handleUpgrade(req, socket, head, (page) => {
        const connection = randomUUID()
        const state: Page = { deviceId, connection, answered: true }
        pages.set(page, state)
        live.set(connection, deviceId)
        const forget = connections.add(deviceId, () => {
          // Out of the map at once, so nothing more is sent while the close is under way.
          pages.delete(page)
          close(page, state, SESSION_ENDED_CLOSE)
        })
        page.on('pong', () => {
          state.answered = true
          onAlive(deviceId)
        })
        page.on('message', () => {
          close(page, state, POLICY_VIOLATION)
        })
        page.on('error', () => {
          cut(page, state)
        })
        page.on('close', () => {
          pages.delete(page)
          leave(state)
          forget()
          onAlive(deviceId)
        })
        onAlive(deviceId)
        send(page, state, heartbeat)
        const hello: EventMessage = { channel: HELLO_CHANNEL, payload: { connection } }
        for (const message of [hello, ...options.greeting()]) {
          send(page, state, wireStringify(message))
        }
      })
    },
    broadcast(channel, payload, deviceId) {
      if (pages.size === 0 || !isEventSent(channel)) return
      const message: EventMessage = { channel, payload }
      const text = wireStringify(message)
      for (const [page, state] of pages) {
        if (deviceId === undefined || state.deviceId === deviceId) send(page, state, text)
      }
    },
    isOnline: (deviceId) => [...pages.values()].some((state) => state.deviceId === deviceId),
    isLive: (connection, deviceId) => live.get(connection) === deviceId,
    reconnect(deviceId) {
      for (const [page, state] of pages) {
        if (state.deviceId === deviceId) close(page, state, RESTART)
      }
    },
    close() {
      clearInterval(pinger)
      clearInterval(heart)
      for (const [page, state] of pages) close(page, state, GOING_AWAY)
    },
  }
}
