// `POST /api/call`: one IPC call made by one paired device. The handlers are the desktop app's
// (src/core/ipc/handlers.ts). What differs per device is applied around them:
//
//  - its role (./policy.ts);
//  - **its Views** (DEV-3, ./deviceViews.ts). On the desktop they are all in config.json. Here that has
//    the global ones, and the device's record has its personal ones, its last View, its default View
//    and whether it opens in focus mode. The calls about those never reach the router;
//  - **a door-link save made from an old map.** The links are saved as a whole, so a page that missed
//    another device's change would undo it. Each answer carries their fingerprint
//    (`AppState.revisions`), and a save must name the one it was built from. Views need none of this:
//    a change to one names what it was made from;
//  - **the door calls** (DEV-5). Each names the caller's events connection, which must be open: that is
//    what a door watch is counted under, and it keeps a request that was held up from opening a door
//    later. A door change also has an id of its own, and is made once however often it arrives;
//  - a stream's URL, which is a path on this server instead of go2rtc's loopback address.
//
// All devices share one router on purpose: it runs mode switches, and stream saves, one at a time,
// and with a router per device two Editors would not wait for each other.
import { createHash } from 'node:crypto'
import {
  AppStateSchema,
  IPC,
  ipcFail,
  ipcOk,
  type AppState,
  type IpcResult,
  type StreamHandle,
} from '@shared/ipc'
import type { AppMode, DoorLinks, View } from '@shared/models'
import {
  DOOR_CHANGE_CHANNELS,
  DOOR_WATCH_CHANNELS,
  type CallInput,
  type ImportResult,
} from '@shared/server'
import { serverStreamHandle } from '@shared/streams'
import {
  applyViewChange,
  changedViewId,
  VIEW_GONE_REASON,
  type ViewChange,
} from '@shared/viewChanges'
import { MODE_SWITCHED_MESSAGE } from '../core/appMode'
import { parseImport, saveImport } from '../core/config/importSettings'
import { viewsOf } from '../core/config/modeViews'
import { ViewChangeError } from '../core/config/viewChangeError'
import type { DoorCaller } from '../core/connection'
import type { Core } from '../core/core'
import { toIpcError } from '../core/ipc/errors'
import { createIpcRouter, requireView, saveViewChange } from '../core/ipc/handlers'
import { DeviceError, type DeviceRecord, type DeviceStore } from './devices'
import { personalViews, settingsFor } from './deviceViews'
import { errorText, type ServerLog } from './log'
import { CALL_POLICY, callName, editorsOnly, refuseCall, type CallName } from './policy'

/** Per device and app mode. */
export const MAX_PERSONAL_VIEWS = 50
/** One View as JSON; the largest grid with a camera in every cell is far below it. */
export const MAX_PERSONAL_VIEW_LENGTH = 100_000

/**
 * How long the answers to a closed connection's door changes are kept. A browser that sends a request
 * again after a break gets the real answer then, not "nothing was sent", which invites a second unlock.
 */
export const DOOR_ANSWER_KEEP_MS = 60_000

export interface CallsOptions {
  readonly core: Pick<Core, 'services' | 'connection' | 'streams'>
  readonly devices: Pick<DeviceStore, 'find' | 'changeOwn'>
  readonly appVersion: string
  readonly log: ServerLog
}

/** Whose pages show an old state now. */
export type Tell = 'nobody' | 'own' | 'all'

export interface CallAnswer {
  readonly result: IpcResult<unknown>
  readonly tell: Tell
}

export interface Calls {
  /** `connected`: `input.connection` is an open events connection of this device, right now. */
  call(device: DeviceRecord, input: CallInput, connected: boolean): Promise<CallAnswer>
  /** An events connection has ended: its door watches go with it. */
  readonly connectionGone: (connection: string) => void
  /** The caller has checked that the device is an Editor. */
  importConfig(device: DeviceRecord, text: string): Promise<CallAnswer>
}

/** What a handler did; `null` leaves the answer to the state after it. */
interface Done {
  readonly refused: IpcResult<unknown> | null
  readonly tell: Tell
}
const refusal = (result: IpcResult<unknown>): Done => ({ refused: result, tell: 'nobody' })
const done = (tell: Tell): Done => ({ refused: null, tell })

const fingerprint = (links: DoorLinks): string =>
  createHash('sha256').update(JSON.stringify(links), 'utf8').digest('hex').slice(0, 16)

const LINKS_CHANGED =
  'The door links were changed on another device, so this was not saved. Try again.'
const NOT_CONNECTED =
  'This device lost its connection to OverWatch, so nothing was sent. Try again in a moment.'

const nobody = (result: IpcResult<unknown>): CallAnswer => ({ result, tell: 'nobody' })

export function createCalls(options: CallsOptions): Calls {
  const { core, devices, log } = options
  const router = createIpcRouter({
    getServices: () => core.services(),
    getManager: () => core.connection(),
    getRegistry: () => core.streams(),
    appVersion: () => options.appVersion,
  })

  function route(
    channel: string,
    payload: unknown,
    caller?: DoorCaller,
  ): Promise<IpcResult<unknown>> {
    const handler = router.get(channel)
    return handler === undefined
      ? Promise.resolve(ipcFail('internal', 'OverWatch does not know this call.'))
      : handler(payload, caller)
  }

  /** Per connection, the door changes it asked for by their `once`. */
  const doorChanges = new Map<string, Map<string, Promise<CallAnswer>>>()

  /**
   * Hands over to the core without waiting for anything first, so that a connection found open is
   * still open then: a watch cannot be left behind by one that has just closed.
   */
  function doorCall(
    device: DeviceRecord,
    { channel, payload, connection, once }: CallInput,
    connected: boolean,
  ): Promise<CallAnswer> {
    const changes = DOOR_CHANGE_CHANNELS.has(channel)
    if (changes && connection !== undefined && once !== undefined) {
      const answered = doorChanges.get(`${device.id} ${connection}`)?.get(once)
      if (answered !== undefined) return answered
    }
    if (!connected || connection === undefined) {
      if (changes) {
        log.warn(`[doors] ${device.id}: ${channel} was refused, its page is not connected`)
      }
      return Promise.resolve(nobody(ipcFail('network', NOT_CONNECTED)))
    }
    const { id, name } = device
    const ask = (): Promise<CallAnswer> =>
      route(channel, payload, { watcher: connection, device: { id, name } }).then(nobody)
    if (!changes) return ask()
    if (once === undefined) {
      return Promise.resolve(nobody(ipcFail('invalid-request', 'A door request needs its own id.')))
    }
    const key = `${device.id} ${connection}`
    const made = doorChanges.get(key) ?? new Map<string, Promise<CallAnswer>>()
    doorChanges.set(key, made)
    const answer = ask()
    made.set(once, answer)
    return answer
  }

  /** Everything that writes door links: between the check of a `base` and the write, nothing else may. */
  let linking: Promise<unknown> = Promise.resolve()
  function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
    const run = linking.then(task, task)
    linking = run.catch(() => undefined)
    return run
  }

  async function setDoorLinks(payload: unknown): Promise<IpcResult<unknown>> {
    const input = IPC.setDoorLinks.request.safeParse(payload)
    const links = core.services()?.current.doorLinks
    // The router words the other two refusals.
    if (input.success && links !== undefined && fingerprint(links) !== input.data.base) {
      return ipcFail('bad-request', LINKS_CHANGED)
    }
    return route(IPC.setDoorLinks.channel, payload)
  }

  /** The global Views of `mode` now. MODE-4: refused when the app is in the other one. */
  function globalsOf(mode: AppMode): readonly View[] {
    const config = core.services()?.current
    if (config === undefined) throw new Error('called before the server was ready')
    if (mode !== config.mode) throw new ViewChangeError('bad-request', MODE_SWITCHED_MESSAGE)
    return viewsOf(config, mode).views
  }

  const ownOf = (device: DeviceRecord, mode: AppMode, globals: readonly View[]): View[] =>
    personalViews(devices.find(device.id), mode, globals)

  /** One of the device's settings that name a View. */
  function setOwnView(
    device: DeviceRecord,
    field: 'lastViews' | 'defaultViews',
    mode: AppMode,
    viewId: string | null,
  ): Promise<void> {
    return devices.changeOwn(device.id, (record) => {
      const globals = globalsOf(mode)
      requireView([...globals, ...personalViews(record, mode, globals)], viewId)
      return record[field][mode] === viewId ? {} : { [field]: { ...record[field], [mode]: viewId } }
    })
  }

  async function changeViews(device: DeviceRecord, payload: unknown): Promise<Done> {
    const input = IPC.changeViews.request.safeParse(payload)
    const services = core.services()
    if (!input.success || services === null) {
      return refusal(await route(IPC.changeViews.channel, payload))
    }
    const { mode, change, lastViewId } = input.data
    const scope = scopeOf(device, mode, change)
    if (scope === 'personal') {
      await changePersonal(device, mode, change, lastViewId)
      return done('own')
    }
    if (device.role !== 'editor') return refusal(editorsOnly())

    await saveViewChange(services, mode, change, (views, before) => {
      if (change.kind === 'add') refuseTaken(change.view, ownOf(device, mode, before))
      requireView([...views, ...ownOf(device, mode, views)], lastViewId ?? null)
      return {}
    })
    if (lastViewId !== undefined) {
      // The change is saved; failing the call now would only make the Editor do it again.
      await setOwnView(device, 'lastViews', mode, lastViewId).catch((err: unknown) => {
        log.error(`[devices] could not save a device's last View: ${errorText(err)}`)
      })
    }
    return done('all')
  }

  /** An `add` says it. The others name a View that this device can see, or none at all. */
  function scopeOf(device: DeviceRecord, mode: AppMode, change: ViewChange): 'global' | 'personal' {
    const globals = globalsOf(mode)
    if (change.kind === 'add') return change.scope
    const id = changedViewId(change)
    if (globals.some((view) => view.id === id)) return 'global'
    if (ownOf(device, mode, globals).some((view) => view.id === id)) return 'personal'
    throw new ViewChangeError('not-found', VIEW_GONE_REASON)
  }

  function changePersonal(
    device: DeviceRecord,
    mode: AppMode,
    change: ViewChange,
    lastViewId: string | null | undefined,
  ): Promise<void> {
    return devices.changeOwn(device.id, (record) => {
      const globals = globalsOf(mode)
      const own = personalViews(record, mode, globals)
      if (change.kind === 'add') {
        refuseTaken(change.view, globals)
        if (own.length >= MAX_PERSONAL_VIEWS) {
          throw new ViewChangeError(
            'bad-request',
            `This device has ${String(MAX_PERSONAL_VIEWS)} personal Views, the most it can have. ` +
              'Delete one first.',
          )
        }
      }
      if (
        (change.kind === 'add' || change.kind === 'update') &&
        JSON.stringify(change.view).length > MAX_PERSONAL_VIEW_LENGTH
      ) {
        throw new ViewChangeError('bad-request', 'This View is too large to be saved.')
      }
      const changed = applyViewChange(own, change)
      if (!changed.ok) throw new ViewChangeError(changed.kind, changed.reason)
      requireView([...globals, ...changed.views], lastViewId ?? null)
      return {
        personalViews: { ...record.personalViews, [mode]: changed.views },
        ...(lastViewId === undefined
          ? {}
          : { lastViews: { ...record.lastViews, [mode]: lastViewId } }),
        ...(change.kind === 'delete' && record.defaultViews[mode] === change.id
          ? { defaultViews: { ...record.defaultViews, [mode]: null } }
          : {}),
      }
    })
  }

  /** The calls about the caller's own record. Anything malformed is left to the router to word. */
  async function ownCall(device: DeviceRecord, name: CallName, payload: unknown): Promise<Done> {
    if (core.services() !== null) {
      switch (name) {
        case 'setLastView': {
          const input = IPC.setLastView.request.safeParse(payload)
          if (!input.success) break
          await setOwnView(device, 'lastViews', input.data.mode, input.data.viewId)
          return done('nobody')
        }
        case 'setDefaultView': {
          const input = IPC.setDefaultView.request.safeParse(payload)
          if (!input.success) break
          await setOwnView(device, 'defaultViews', input.data.mode, input.data.defaultViewId)
          return done('own')
        }
        case 'setLaunchFullScreen': {
          const input = IPC.setLaunchFullScreen.request.safeParse(payload)
          if (!input.success) break
          const { launchFullScreen } = input.data
          await devices.changeOwn(device.id, () => ({ launchInFocus: launchFullScreen }))
          return done('own')
        }
        default:
          return refusal(ipcFail('internal', 'OverWatch does not know this call.'))
      }
    }
    return refusal(await route(IPC[name].channel, payload))
  }

  /** The state as this device sees it. */
  async function stateFor(device: DeviceRecord): Promise<IpcResult<unknown>> {
    return shape(device, 'getState', await route(IPC.getState.channel, undefined))
  }

  /** An answer of the router, made into this device's. */
  function shape(
    device: DeviceRecord,
    name: CallName,
    result: IpcResult<unknown>,
  ): IpcResult<unknown> {
    if (!result.ok) return result
    if (name === 'ensureStream') return ipcOk(serverStreamHandle(result.value as StreamHandle))
    if (IPC[name].value !== AppStateSchema) return result
    const state = result.value as AppState
    return ipcOk({
      ...state,
      // Read again: the call itself may have changed the record.
      ...settingsFor(devices.find(device.id), state.settings),
      revisions: { doorLinks: fingerprint(state.settings.doorLinks) },
    } satisfies AppState)
  }

  return {
    connectionGone(connection) {
      setTimeout(() => {
        for (const key of doorChanges.keys()) if (key.endsWith(connection)) doorChanges.delete(key)
      }, DOOR_ANSWER_KEEP_MS).unref()
      core.connection()?.doorWatcherGone(connection)
    },

    async call(device, input, connected) {
      const { channel, payload } = input
      const name = callName(channel)
      if (name === null) {
        return nobody(ipcFail('invalid-request', 'OverWatch does not know this call.'))
      }
      const refused = refuseCall(name, device.role)
      if (refused !== null) return nobody(refused)
      if (DOOR_WATCH_CHANNELS.has(channel) || DOOR_CHANGE_CHANNELS.has(channel)) {
        return doorCall(device, input, connected)
      }

      if (isOwnCall(name)) {
        try {
          const { refused: no, tell } = await (name === 'changeViews'
            ? changeViews(device, payload)
            : ownCall(device, name, payload))
          return no === null ? { result: await stateFor(device), tell } : nobody(no)
        } catch (err) {
          // Anything unexpected, a full disk for one, is worded and logged by the HTTP server.
          if (err instanceof DeviceError) return nobody(ipcFail(err.kind, err.message))
          const error = toIpcError(err)
          if (error.kind === 'internal') throw err
          return nobody({ ok: false, error })
        }
      }
      const result =
        name === 'setDoorLinks'
          ? await oneAtATime(() => setDoorLinks(payload))
          : await route(channel, payload)
      return {
        result: shape(device, name, result),
        tell: result.ok && CALL_POLICY[name] === 'editor' ? 'all' : 'nobody',
      }
    },

    async importConfig(device, text) {
      const refuse = (result: IpcResult<never>): CallAnswer => ({ result, tell: 'nobody' })
      const services = core.services()
      const manager = core.connection()
      if (services === null || manager === null) {
        return refuse(ipcFail('not-ready', 'OverWatch is still starting. Try again in a moment.'))
      }
      const file = parseImport(text)
      if (!file.ok) return refuse(ipcFail('bad-request', file.reason))
      const result: ImportResult = await oneAtATime(() => saveImport(services, file.config))
      const { views, streams, doorLinks, skipped } = result
      if (doorLinks > 0) manager.accessInputsChanged('door links were imported')
      if (streams > 0) manager.rtspStreamsChanged()
      log.info(
        `[import] ${device.id} added ${String(views)} Views, ${String(streams)} streams and ` +
          `${String(doorLinks)} door links; ${String(skipped)} were there already`,
      )
      return { result: ipcOk(result), tell: views + streams + doorLinks > 0 ? 'all' : 'nobody' }
    },
  }
}

const isOwnCall = (name: CallName): boolean =>
  name === 'setLastView' || CALL_POLICY[name] === 'own' || CALL_POLICY[name] === 'views'

/** Both lists are in front of the user, so an id must name one View in them. */
function refuseTaken(view: View, others: readonly View[]): void {
  if (others.some(({ id }) => id === view.id)) {
    throw new ViewChangeError('bad-request', 'There is already a View with that id.')
  }
}
