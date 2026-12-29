// The one `/api/events` WebSocket and its reconnect rules (NFR-7). The socket and the timers are
// injected, so the rules are tested in Node (tests/renderer/webEventSocket.test.ts).
//
//  - A lost socket is retried after 1 s, doubling to 15 s; an open one resets that.
//  - `wake()` retries at once: the network came back, or the page became visible again.
//  - An attempt that never opened is reported (`onFailed`), because a refused upgrade looks the same
//    as a dead network here: the caller asks the server whether this device is still paired.
//  - The server says something at least every HEARTBEAT_MS, so a socket silent for longer than
//    SILENCE_LIMIT_MS died without closing (an iPad that changed networks) and is replaced.
//  - SESSION_ENDED_CLOSE ends it for good.
import { HEARTBEAT_MS, SESSION_ENDED_CLOSE } from '@shared/server'

export const RECONNECT_MIN_MS = 1000
export const RECONNECT_MAX_MS = 15_000
/** A handshake still unanswered after this is a failed attempt. */
export const CONNECT_TIMEOUT_MS = 10_000

export const SILENCE_LIMIT_MS = 2.5 * HEARTBEAT_MS
/** Open for this long, a connection counts as working (`onSteady`). */
export const STEADY_MS = 10_000

export function reconnectDelayMs(failures: number): number {
  return Math.min(RECONNECT_MIN_MS * 2 ** failures, RECONNECT_MAX_MS)
}

/** The part of `WebSocket` used here. */
export interface SocketLike {
  onopen: (() => void) | null
  onclose: ((event: { readonly code: number }) => void) | null
  onmessage: ((event: { readonly data: unknown }) => void) | null
  close(): void
}

export interface EventSocketDeps {
  readonly open: () => SocketLike
  readonly setTimer: (run: () => void, ms: number) => unknown
  readonly clearTimer: (timer: unknown) => void
  /** A clock that never jumps, in ms. */
  readonly now: () => number
  readonly onMessage: (data: unknown) => void
  /** `reopened` is false only for the page's first connection. */
  readonly onOpen: (reopened: boolean) => void
  /** A connection has stayed open for STEADY_MS. Once per page. */
  readonly onSteady: () => void
  readonly onFailed: () => void
  /** An open connection is gone, however it ended. */
  readonly onLost: () => void
  readonly onSessionEnded: () => void
}

export interface EventSocket {
  start(): void
  /** Connect now if not connected, or silent too long. `replace` drops a good socket as well. */
  wake(replace: boolean): void
  stop(): void
  /** Open, and heard from lately. */
  isLive(): boolean
}

export function createEventSocket(deps: EventSocketDeps): EventSocket {
  let socket: SocketLike | null = null
  let isOpen = false
  let everOpened = false
  let steady = false
  let heardAt = 0
  let failures = 0
  let timer: unknown = null
  let stopped = false

  const clearTimer = (): void => {
    if (timer !== null) deps.clearTimer(timer)
    timer = null
  }

  const schedule = (run: () => void, ms: number): void => {
    clearTimer()
    timer = deps.setTimer(() => {
      timer = null
      run()
    }, ms)
  }

  /** Lets go of the socket; its late events are nobody's. */
  const drop = (): void => {
    clearTimer()
    const old = socket
    const wasOpen = isOpen
    socket = null
    isOpen = false
    if (old === null) return
    old.onopen = null
    old.onclose = null
    old.onmessage = null
    old.close()
    if (wasOpen) deps.onLost()
  }

  const lost = (): void => {
    const wasOpen = isOpen
    drop()
    schedule(connect, reconnectDelayMs(failures))
    failures += 1
    if (!wasOpen) deps.onFailed()
  }

  const silentTooLong = (): boolean => isOpen && deps.now() - heardAt >= SILENCE_LIMIT_MS

  const reconnect = (): void => {
    drop()
    failures = 0
    connect()
  }

  const watch = (ms: number): void => {
    schedule(() => {
      if (!steady) {
        steady = true
        deps.onSteady()
      }
      if (silentTooLong()) reconnect()
      else watch(SILENCE_LIMIT_MS - (deps.now() - heardAt))
    }, ms)
  }

  function connect(): void {
    if (stopped || socket !== null) return
    const next = deps.open()
    socket = next
    schedule(lost, CONNECT_TIMEOUT_MS)
    next.onopen = () => {
      isOpen = true
      heardAt = deps.now()
      watch(STEADY_MS)
      failures = 0
      const reopened = everOpened
      everOpened = true
      deps.onOpen(reopened)
    }
    next.onmessage = (event) => {
      heardAt = deps.now()
      deps.onMessage(event.data)
    }
    next.onclose = (event) => {
      if (event.code === SESSION_ENDED_CLOSE) {
        stop()
        deps.onSessionEnded()
        return
      }
      lost()
    }
  }

  function stop(): void {
    stopped = true
    drop()
  }

  return {
    start: connect,
    wake: (replace) => {
      if (stopped || (socket !== null && !replace && !silentTooLong())) return
      reconnect()
    },
    stop,
    isLive: () => isOpen && !silentTooLong(),
  }
}
