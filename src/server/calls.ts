// `POST /api/call`: one IPC call made by one paired device. The handlers are the desktop app's
// (src/core/ipc/handlers.ts). What differs per device is applied around them:
//
//  - its role (./policy.ts);
//  - **its last View.** On the desktop that is in config.json. Here each device has its own, so
//    `setLastView` writes the device's record, `setViews` does not put the caller's View into the
//    shared config, and every `AppState` shows the caller its own;
//  - **a save made from an old list.** The Views, and the door links, are saved as a whole, so a page
//    that missed another device's change would undo it. Each answer carries a fingerprint of both
//    lists (`AppState.revisions`), and a save must name the one it was built from;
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
import type { Settings } from '@shared/models'
import type { CallInput } from '@shared/server'
import { serverStreamHandle } from '@shared/streams'
import { MODE_SWITCHED_MESSAGE } from '../core/appMode'
import { viewsOf } from '../core/config/modeViews'
import type { Core } from '../core/core'
import { createIpcRouter } from '../core/ipc/handlers'
import type { DeviceRecord, DeviceStore } from './devices'
import { errorText, type ServerLog } from './log'
import { callName, refuseCall } from './policy'

export interface CallsOptions {
  readonly core: Pick<Core, 'services' | 'connection' | 'streams'>
  readonly devices: Pick<DeviceStore, 'find' | 'setLastView'>
  readonly appVersion: string
  readonly log: ServerLog
}

export type Calls = (device: DeviceRecord, input: CallInput) => Promise<IpcResult<unknown>>

/** `settings` as this device sees them. Its View may have been deleted since: then the shared one. */
export function settingsFor(device: DeviceRecord | null, settings: Settings): Settings {
  const own = device?.lastViews[settings.mode] ?? null
  if (own === null || !settings.views.some((view) => view.id === own)) return settings
  return { ...settings, lastViewId: own }
}

const fingerprint = (list: unknown): string =>
  createHash('sha256').update(JSON.stringify(list), 'utf8').digest('hex').slice(0, 16)

/** From `AppState.settings`, which has the active mode's Views. */
const revisionsOf = (settings: Settings): NonNullable<AppState['revisions']> => ({
  views: fingerprint(settings.views),
  doorLinks: fingerprint(settings.doorLinks),
})

const changedElsewhere = (what: string): IpcResult<never> =>
  ipcFail(
    'bad-request',
    `The ${what} were changed on another device, so this was not saved. Try again.`,
  )

export function createCalls(options: CallsOptions): Calls {
  const { core, devices, log } = options
  const router = createIpcRouter({
    getServices: () => core.services(),
    getManager: () => core.connection(),
    getRegistry: () => core.streams(),
    appVersion: () => options.appVersion,
  })

  function route(channel: string, payload: unknown): Promise<IpcResult<unknown>> {
    const handler = router.get(channel)
    return handler === undefined
      ? Promise.resolve(ipcFail('internal', 'OverWatch does not know this call.'))
      : handler(payload)
  }

  /** Saves with a `base`, one at a time: between the check and the write nothing else may save. */
  let saving: Promise<unknown> = Promise.resolve()
  function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
    const run = saving.then(task, task)
    saving = run.catch(() => undefined)
    return run
  }

  async function isCurrent(
    list: 'views' | 'doorLinks',
    base: string | undefined,
  ): Promise<boolean> {
    const state = await route(IPC.getState.channel, undefined)
    // Without a state the router refuses the save as well, and says why.
    return !state.ok || revisionsOf((state.value as AppState).settings)[list] === base
  }

  async function setDoorLinks(payload: unknown): Promise<IpcResult<unknown>> {
    const input = IPC.setDoorLinks.request.safeParse(payload)
    if (input.success && !(await isCurrent('doorLinks', input.data.base))) {
      return changedElsewhere('door links')
    }
    return route(IPC.setDoorLinks.channel, payload)
  }

  /** The config's View is not touched, so nothing else would tell the user that this failed. */
  async function setLastView(device: DeviceRecord, payload: unknown): Promise<IpcResult<unknown>> {
    const input = IPC.setLastView.request.safeParse(payload)
    const config = core.services()?.current
    // The router words both refusals, and gets no further than them.
    if (!input.success || config === undefined) return route(IPC.setLastView.channel, payload)
    const { mode, viewId } = input.data
    if (mode !== config.mode) return ipcFail('bad-request', MODE_SWITCHED_MESSAGE)
    if (viewId !== null && !viewsOf(config, mode).views.some((view) => view.id === viewId)) {
      return ipcFail('not-found', 'That View no longer exists.')
    }
    await devices.setLastView(device.id, mode, viewId)
    return route(IPC.getState.channel, undefined)
  }

  async function setViews(device: DeviceRecord, payload: unknown): Promise<IpcResult<unknown>> {
    const input = IPC.setViews.request.safeParse(payload)
    const config = core.services()?.current
    if (!input.success || config === undefined) return route(IPC.setViews.channel, payload)
    const { mode, views, lastViewId, base } = input.data
    // In another mode the router refuses it, with a reason that says so.
    if (mode === config.mode && !(await isCurrent('views', base))) return changedElsewhere('Views')
    const shared = viewsOf(config, mode).lastViewId
    const result = await route(IPC.setViews.channel, {
      ...input.data,
      // What a device without a last View of its own opens on: kept while it exists.
      lastViewId: views.some((view) => view.id === shared) ? shared : (views[0]?.id ?? null),
    })
    if (result.ok) {
      // The Views are saved; failing the call now would only make the Editor save them again.
      await devices.setLastView(device.id, mode, lastViewId).catch((err: unknown) => {
        log.error(`[devices] could not save a device's last View: ${errorText(err)}`)
      })
    }
    return result
  }

  return async (device, input) => {
    const name = callName(input.channel)
    if (name === null) return ipcFail('invalid-request', 'OverWatch does not know this call.')
    const refused = refuseCall(name, device.role)
    if (refused !== null) return refused

    const result =
      name === 'setLastView'
        ? await setLastView(device, input.payload)
        : name === 'setViews'
          ? await oneAtATime(() => setViews(device, input.payload))
          : name === 'setDoorLinks'
            ? await oneAtATime(() => setDoorLinks(input.payload))
            : await route(input.channel, input.payload)
    if (!result.ok) return result
    if (IPC[name].value === AppStateSchema) {
      const state = result.value as AppState
      // Read again: the call itself may have changed the device's last View.
      return ipcOk({
        ...state,
        settings: settingsFor(devices.find(device.id), state.settings),
        revisions: revisionsOf(state.settings),
      })
    }
    if (name === 'ensureStream') return ipcOk(serverStreamHandle(result.value as StreamHandle))
    return result
  }
}
