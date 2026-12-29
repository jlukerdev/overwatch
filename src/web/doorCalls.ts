// The door calls of a browser (DEV-5). Each names the events connection it belongs to, which the server
// ends with the page, so a door watch never outlives its page and a held-up request is refused.
//
//  - **A call that changes a door** is posted once or not at all, and never again. With no working
//    connection nothing is sent. Sent without an answer, the door may have changed: `outcome-unknown`.
//  - **A watch** goes one after another per channel, because two POSTs can overtake each other and the
//    last word must win. It ends with the connection, so each new one asks again for what the page
//    still wants, and what was known is unknown in between (DOOR-6).
import {
  emptyDoorsScreenState,
  IPC,
  IPC_EVENTS,
  ipcFail,
  type DoorsScreenState,
  type IpcResult,
} from '@shared/ipc'
import { API_PATHS, DOOR_CHANGE_CHANNELS, DOOR_WATCH_CHANNELS } from '@shared/server'
import { ServerUnreachableError, UNREACHABLE_TEXT, type Post } from './http'

/** Longer than the server waits for Access (15 s), so its own answer comes first. */
export const DOOR_TIMEOUT_MS = 20_000
export const WATCH_AGAIN_MS = 5_000
export const NOT_SENT_TEXT =
  'This device is not connected to OverWatch right now, so nothing was sent. Try again in a moment.'
const NO_ANSWER_TEXT = 'OverWatch did not answer, so the door may have changed.'

export interface DoorCallsDeps {
  readonly post: Post
  readonly emit: (channel: string, payload: unknown) => void
  /** The events connection works right now. */
  readonly isLive: () => boolean
  readonly newId: () => string
  readonly setTimer: (run: () => void, ms: number) => unknown
}

export interface DoorCalls {
  handles(channel: string): boolean
  invoke(channel: string, payload: unknown): Promise<unknown>
  /** The server named this page's new connection. */
  connected(connection: string): void
  lost(): void
  /** The server pushed an event on `channel`. */
  pushed(channel: string): void
}

/** One events connection. `ended` rejects when it is lost, so no call outlasts it. */
interface Link {
  readonly id: string
  readonly ended: Promise<never>
  readonly end: () => void
}

interface Watch {
  readonly channel: string
  readonly event: string
  /** What the screen shows while there is no connection. */
  readonly unknown: unknown
  payload: unknown
  /** Counts the page's own calls, and the pushes, to notice what overtook an answer. */
  asked: number
  pushes: number
  queue: Promise<unknown>
}

function createLink(id: string): Link {
  let end = (): void => undefined
  const ended = new Promise<never>((_resolve, reject) => {
    end = () => {
      reject(new ServerUnreachableError())
    }
  })
  ended.catch(() => undefined)
  return { id, ended, end }
}

const isOn = (payload: unknown): boolean => {
  const { watching, open } = (payload ?? {}) as { watching?: unknown; open?: unknown }
  return watching === true || open === true
}

export function createDoorCalls(deps: DoorCallsDeps): DoorCalls {
  const { post, emit } = deps
  let link: Link | null = null

  const watch = (channel: string, event: string, unknown: unknown): Watch => ({
    channel,
    event,
    unknown,
    payload: null,
    asked: 0,
    pushes: 0,
    queue: Promise.resolve(),
  })
  const watches = [
    watch(IPC.watchDoors.channel, IPC_EVENTS.doorStates.channel, {}),
    watch(IPC.watchDoorsScreen.channel, IPC_EVENTS.doorsScreen.channel, {
      ...emptyDoorsScreenState(),
      error: { kind: 'network', message: UNREACHABLE_TEXT, endpoint: null, retryable: true },
    } satisfies DoorsScreenState),
  ]

  async function change(channel: string, payload: unknown): Promise<unknown> {
    if (link === null || !deps.isLive()) return ipcFail('network', NOT_SENT_TEXT)
    const body = { channel, payload, connection: link.id, once: deps.newId() }
    try {
      return await post(API_PATHS.call, body, DOOR_TIMEOUT_MS)
    } catch (err) {
      if (err instanceof ServerUnreachableError) return ipcFail('outcome-unknown', NO_ANSWER_TEXT)
      throw err
    }
  }

  async function sendWatch(target: Watch): Promise<unknown> {
    const { channel, payload } = target
    const on = link
    const unreachable = ipcFail('network', UNREACHABLE_TEXT, { retryable: true })
    if (on === null) return unreachable
    const run = target.queue.then(() => {
      if (link !== on) throw new ServerUnreachableError()
      const body = { channel, payload, connection: on.id }
      return Promise.race([post(API_PATHS.call, body, DOOR_TIMEOUT_MS), on.ended])
    })
    target.queue = run.catch(() => undefined)
    try {
      return await run
    } catch (err) {
      if (err instanceof ServerUnreachableError) return unreachable
      throw err
    }
  }

  /** Unless the page asks for something else first, or the connection ends and the watch with it. */
  function retryLater(target: Watch, asked: number, on: Link | null): void {
    deps.setTimer(() => {
      if (target.asked === asked && link === on) void watchAgain(target)
    }, WATCH_AGAIN_MS)
  }

  /**
   * The page's own call. It asks again itself when a start failed, but not for a stop, and a lost stop
   * would keep the server reading the doors for as long as the page stays connected.
   */
  async function watchNow(target: Watch, payload: unknown): Promise<unknown> {
    target.payload = payload
    target.asked += 1
    const { asked } = target
    const on = link
    const result = (await sendWatch(target)) as IpcResult<unknown>
    if (!result.ok && !isOn(payload) && on !== null && target.asked === asked && link === on) {
      retryLater(target, asked, on)
    }
    return result
  }

  /** The page does not know its watch ended, so the answer reaches it as a push. */
  async function watchAgain(target: Watch): Promise<void> {
    const { asked, pushes } = target
    const on = link
    const result = (await sendWatch(target).catch(() => null)) as IpcResult<unknown> | null
    // The page has asked for something else since, or the next connection takes over.
    if (target.asked !== asked || link !== on) return
    if (result?.ok === true) {
      // A push that came first is newer than this answer.
      if (isOn(target.payload) && target.pushes === pushes) emit(target.event, result.value)
      return
    }
    retryLater(target, asked, on)
  }

  return {
    handles: (channel) => DOOR_CHANGE_CHANNELS.has(channel) || DOOR_WATCH_CHANNELS.has(channel),
    invoke: (channel, payload) => {
      const target = watches.find((entry) => entry.channel === channel)
      return target === undefined ? change(channel, payload) : watchNow(target, payload)
    },
    connected: (connection) => {
      link?.end()
      link = createLink(connection)
      for (const target of watches) if (isOn(target.payload)) void watchAgain(target)
    },
    lost: () => {
      if (link === null) return
      link.end()
      link = null
      for (const target of watches) if (isOn(target.payload)) emit(target.event, target.unknown)
    },
    pushed: (channel) => {
      for (const target of watches) if (target.event === channel) target.pushes += 1
    },
  }
}
