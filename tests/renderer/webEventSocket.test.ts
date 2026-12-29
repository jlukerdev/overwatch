// NFR-7: the web client's event-socket reconnect rules (src/web/eventSocket.ts).
import { describe, expect, it, vi } from 'vitest'
import { SESSION_ENDED_CLOSE } from '@shared/server'
import {
  CONNECT_TIMEOUT_MS,
  createEventSocket,
  reconnectDelayMs,
  SILENCE_LIMIT_MS,
  STEADY_MS,
  type SocketLike,
} from '../../src/web/eventSocket'

function setup() {
  const sockets: (SocketLike & { closed: boolean })[] = []
  let clock = 0
  let timer: { run: () => void; ms: number } | null = null
  const deps = {
    open: () => {
      const socket = {
        onopen: null,
        onclose: null,
        onmessage: null,
        closed: false,
        close() {
          this.closed = true
        },
      }
      sockets.push(socket)
      return socket
    },
    setTimer: (run: () => void, ms: number) => (timer = { run, ms }),
    clearTimer: (which: unknown) => {
      if (timer === which) timer = null
    },
    now: () => clock,
    onSteady: vi.fn(),
    onMessage: vi.fn(),
    onOpen: vi.fn(),
    onFailed: vi.fn(),
    onLost: vi.fn(),
    onSessionEnded: vi.fn(),
  }
  const last = (): SocketLike & { closed: boolean } => {
    const socket = sockets.at(-1)
    if (!socket) throw new Error('no socket')
    return socket
  }
  return {
    deps,
    sockets,
    last,
    events: createEventSocket(deps),
    pass: (ms: number) => {
      clock += ms
    },
    timerMs: () => timer?.ms ?? null,
    fire: () => {
      const due = timer
      timer = null
      due?.run()
    },
  }
}

describe('reconnectDelayMs', () => {
  it('doubles from 1 s to 15 s', () => {
    expect([0, 1, 2, 3, 4, 50].map(reconnectDelayMs)).toEqual([
      1000, 2000, 4000, 8000, 15_000, 15_000,
    ])
  })
})

describe('createEventSocket', () => {
  it('says whether an open is the first or a reopen, and starts the backoff again', () => {
    const t = setup()
    t.events.start()
    t.last().onopen?.()
    expect(t.deps.onOpen).toHaveBeenLastCalledWith(false)
    t.last().onclose?.({ code: 1006 })
    expect(t.timerMs()).toBe(1000)
    t.fire()
    t.last().onclose?.({ code: 1006 })
    expect(t.timerMs()).toBe(2000)
    t.fire()
    t.last().onopen?.()
    expect(t.deps.onOpen).toHaveBeenLastCalledWith(true)
    t.last().onclose?.({ code: 1006 })
    expect(t.timerMs()).toBe(1000)
  })

  it('reports only attempts that never opened as failed', () => {
    const t = setup()
    t.events.start()
    t.last().onopen?.()
    t.last().onclose?.({ code: 1006 })
    expect(t.deps.onFailed).not.toHaveBeenCalled()
    t.fire()
    t.last().onclose?.({ code: 1006 })
    expect(t.deps.onFailed).toHaveBeenCalledTimes(1)
  })

  it('gives up on a handshake that is never answered', () => {
    const t = setup()
    t.events.start()
    expect(t.timerMs()).toBe(CONNECT_TIMEOUT_MS)
    t.fire()
    expect(t.last().closed).toBe(true)
    expect(t.deps.onFailed).toHaveBeenCalledTimes(1)
    expect(t.timerMs()).toBe(1000)
  })

  it('wakes at once when waiting, and replaces an open socket only when asked', () => {
    const t = setup()
    t.events.start()
    t.last().onclose?.({ code: 1006 })
    t.events.wake(false)
    expect(t.sockets).toHaveLength(2)
    t.last().onopen?.()
    t.events.wake(false)
    expect(t.sockets).toHaveLength(2)
    t.events.wake(true)
    expect(t.sockets).toHaveLength(3)
    expect(t.sockets[1]?.closed).toBe(true)
  })

  it('stops for good when the session ended', () => {
    const t = setup()
    t.events.start()
    t.last().onopen?.()
    t.last().onclose?.({ code: SESSION_ENDED_CLOSE })
    expect(t.deps.onSessionEnded).toHaveBeenCalledTimes(1)
    t.events.wake(true)
    expect(t.sockets).toHaveLength(1)
    expect(t.timerMs()).toBeNull()
  })
})

describe('a silent socket', () => {
  function opened() {
    const t = setup()
    t.events.start()
    t.last().onopen?.()
    return t
  }

  it('is replaced once nothing was heard for the limit, on its own timer', () => {
    const t = opened()
    t.pass(STEADY_MS)
    t.fire()
    expect(t.timerMs()).toBe(SILENCE_LIMIT_MS - STEADY_MS)
    t.last().onmessage?.({ data: 'x' })
    t.pass(SILENCE_LIMIT_MS - STEADY_MS)
    t.fire()
    expect(t.sockets).toHaveLength(1)
    expect(t.timerMs()).toBe(STEADY_MS)
    t.pass(STEADY_MS)
    t.fire()
    expect(t.sockets).toHaveLength(2)
    expect(t.sockets[0]?.closed).toBe(true)
    t.last().onopen?.()
    expect(t.deps.onOpen).toHaveBeenLastCalledWith(true)
  })

  it('is replaced by a plain wake too, without waiting for the timer', () => {
    const t = opened()
    t.pass(SILENCE_LIMIT_MS - 1)
    t.events.wake(false)
    expect(t.sockets).toHaveLength(1)
    t.pass(1)
    t.events.wake(false)
    expect(t.sockets).toHaveLength(2)
  })

  it('counts as steady once, and only after staying open', () => {
    const t = opened()
    t.last().onclose?.({ code: 1006 })
    t.fire()
    expect(t.deps.onSteady).not.toHaveBeenCalled()
    t.last().onopen?.()
    expect(t.timerMs()).toBe(STEADY_MS)
    t.pass(STEADY_MS)
    t.fire()
    t.last().onmessage?.({ data: 'x' })
    t.fire()
    expect(t.deps.onSteady).toHaveBeenCalledTimes(1)
  })

  it('is live while open and heard from, and reports each open connection it loses once', () => {
    const t = setup()
    t.events.start()
    expect(t.events.isLive()).toBe(false)
    t.last().onclose?.({ code: 1006 })
    expect(t.deps.onLost).not.toHaveBeenCalled()
    t.fire()
    t.last().onopen?.()
    expect(t.events.isLive()).toBe(true)
    t.pass(SILENCE_LIMIT_MS)
    expect(t.events.isLive()).toBe(false)
    t.events.wake(false)
    expect(t.deps.onLost).toHaveBeenCalledTimes(1)
    t.last().onopen?.()
    t.last().onclose?.({ code: 1006 })
    expect(t.deps.onLost).toHaveBeenCalledTimes(2)
    t.fire()
    t.last().onopen?.()
    t.events.stop()
    t.events.stop()
    expect(t.deps.onLost).toHaveBeenCalledTimes(3)
    expect(t.events.isLive()).toBe(false)
  })
})
