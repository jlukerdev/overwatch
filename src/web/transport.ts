// The browser's transport under `createBridge` (src/shared/bridge.ts): calls are POSTs to
// `/api/call`, pushes come from the one `/api/events` socket. What Electron's window did is answered
// here: full screen (./fullScreen.ts) and "a View is on screen" (./keepAwake.ts). Door calls have
// rules of their own (./doorCalls.ts).
//
// **After a gap.** The server greets every connection with its status, inventory and go2rtc state.
// Settings changes sent while there was no connection are lost, so every open also emits
// `stateChanged`, which makes the app read them again. A reopen emits `recover` too, so players retry
// now instead of waiting out their backoff (NFR-7), and asks who this device is: its role may have
// changed, or its pairing ended.
import {
  IPC,
  IPC_EVENTS,
  ipcFail,
  ipcOk,
  ipcResultSchema,
  SetFullScreenInputSchema,
  SetViewVisibleInputSchema,
  type PowerState,
} from '@shared/ipc'
import {
  API_PATHS,
  EventMessageSchema,
  HEARTBEAT_CHANNEL,
  HELLO_CHANNEL,
  HelloSchema,
  SessionInfoSchema,
  type SessionInfo,
} from '@shared/server'
import { wireParse } from '@shared/wire'
import { createDoorCalls } from './doorCalls'
import { createEventSocket, type SocketLike } from './eventSocket'
import type { FullScreen } from './fullScreen'
import type { KeepAwake } from './keepAwake'
import { ServerUnreachableError, SessionEndedError, type Post } from './http'

export type PairedSession = Extract<SessionInfo, { paired: true }>

export interface WebTransportDeps {
  readonly session: PairedSession
  readonly post: Post
  readonly openSocket: () => SocketLike
  readonly setTimer: (run: () => void, ms: number) => unknown
  readonly clearTimer: (timer: unknown) => void
  readonly now: () => number
  /** A random UUID. */
  readonly newId: () => string
  readonly fullScreen: FullScreen
  readonly keepAwake: KeepAwake
  /** The page has a working connection (./eventSocket.ts). Once. */
  readonly onSteady: () => void
  /** This page no longer matches the server: not paired any more, or paired as something else. */
  readonly onSessionChanged: () => void
}

type Listener = (payload: unknown) => void

export interface WebTransport {
  invoke(channel: string, payload: unknown): Promise<unknown>
  subscribe(channel: string, listener: Listener): () => void
  /** `post`, with a 401 ending the page's session (also for the Devices calls). */
  readonly post: Post
  /** Ends the page's session from outside, e.g. this device removed itself. Only the first counts. */
  readonly sessionChanged: () => void
  start(): void
  wake(replace: boolean): void
}

const SessionResultSchema = ipcResultSchema(SessionInfoSchema)

export function createWebTransport(deps: WebTransportDeps): WebTransport {
  const listeners = new Map<string, Set<Listener>>()
  let over = false

  const emit = (channel: string, payload: unknown): void => {
    for (const listener of [...(listeners.get(channel) ?? [])]) listener(payload)
  }

  const sessionChanged = (): void => {
    if (over) return
    over = true
    socket.stop()
    deps.onSessionChanged()
  }

  const post: Post = async (path, body, timeoutMs) => {
    if (over) throw new SessionEndedError()
    try {
      return await deps.post(path, body, timeoutMs)
    } catch (err) {
      if (err instanceof SessionEndedError) sessionChanged()
      throw err
    }
  }

  const checkSession = async (): Promise<void> => {
    try {
      const result = SessionResultSchema.safeParse(await post(API_PATHS.session, {}))
      if (!result.success || !result.data.ok) return
      const now = result.data.value
      if (!now.paired || now.role !== deps.session.role || now.deviceId !== deps.session.deviceId) {
        sessionChanged()
      }
    } catch {
      // Unreachable: the socket keeps trying.
    }
  }

  const onMessage = (data: unknown): void => {
    if (typeof data !== 'string') return
    let raw: unknown
    try {
      raw = wireParse(data)
    } catch {
      raw = null
    }
    const message = EventMessageSchema.safeParse(raw)
    if (!message.success) {
      console.error('[events] a message that is not an event was dropped')
      return
    }
    if (message.data.channel === HEARTBEAT_CHANNEL) return
    if (message.data.channel === HELLO_CHANNEL) {
      const hello = HelloSchema.safeParse(message.data.payload)
      if (hello.success) doors.connected(hello.data.connection)
      return
    }
    doors.pushed(message.data.channel)
    emit(message.data.channel, message.data.payload)
  }

  const socket = createEventSocket({
    open: deps.openSocket,
    setTimer: deps.setTimer,
    clearTimer: deps.clearTimer,
    now: deps.now,
    onSteady: deps.onSteady,
    onMessage,
    onOpen: (reopened) => {
      emit(IPC_EVENTS.stateChanged.channel, null)
      if (!reopened) return
      emit(IPC_EVENTS.recover.channel, { reason: 'network' })
      void checkSession()
    },
    onFailed: () => void checkSession(),
    onLost: () => {
      doors.lost()
    },
    onSessionEnded: sessionChanged,
  })

  const doors = createDoorCalls({
    post,
    emit,
    isLive: () => socket.isLive(),
    newId: deps.newId,
    setTimer: deps.setTimer,
  })

  const emitWindowState = (): void => {
    emit(IPC_EVENTS.windowState.channel, deps.fullScreen.state())
  }
  deps.fullScreen.onChange(emitWindowState)

  return {
    post,
    sessionChanged,
    invoke: async (channel, payload) => {
      if (channel === IPC.setViewVisible.channel) {
        const { visible } = SetViewVisibleInputSchema.parse(payload)
        return ipcOk<PowerState>({ preventingDisplaySleep: await deps.keepAwake.set(visible) })
      }
      if (channel === IPC.setFullScreen.channel) {
        return deps.fullScreen.set(SetFullScreenInputSchema.parse(payload).fullScreen)
      }
      if (doors.handles(channel)) return doors.invoke(channel, payload)
      try {
        return await post(API_PATHS.call, { channel, payload })
      } catch (err) {
        // Answered rather than thrown: the bridge would put the channel's name in front of the text.
        if (err instanceof ServerUnreachableError) {
          return ipcFail('network', err.message, { retryable: true })
        }
        throw err
      }
    },
    subscribe: (channel, listener) => {
      const entry: Listener = (payload) => {
        listener(payload)
      }
      const entries = listeners.get(channel) ?? new Set<Listener>()
      listeners.set(channel, entries)
      entries.add(entry)
      // Main sends the window's state once per load; here it is once per subscription.
      if (channel === IPC_EVENTS.windowState.channel) {
        queueMicrotask(() => {
          if (entries.has(entry)) entry(deps.fullScreen.state())
        })
      }
      return () => {
        entries.delete(entry)
      }
    },
    start: () => {
      socket.start()
    },
    wake: (replace) => {
      socket.wake(replace)
    },
  }
}
