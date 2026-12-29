// Who may use which channel (DEV-1). The server decides; hiding a button is only presentation. Both
// tables name every channel of src/shared/ipc.ts, so a new one does not compile until it is decided.
import { IPC, IPC_EVENTS, ipcFail, type IpcResult } from '@shared/ipc'
import type { DeviceRole } from '@shared/server'

export type CallName = keyof typeof IPC

/**
 * `own`: a setting in the caller's own device record, which only its own pages are told about. `views`:
 * its own Views are its own, global ones an Editor's (./calls.ts decides, per change). `editor`: an
 * Editor's change, which every page is told about. `editorOnly`: an
 * Editor's call that changes nothing they show. `browser`: the page answers it itself. `doorWatch` and
 * `doorChange`: for everyone (DEV-5), but only from a page that is connected (./calls.ts).
 */
type CallPolicy =
  'everyone' | 'own' | 'views' | 'editor' | 'editorOnly' | 'browser' | 'doorWatch' | 'doorChange'

export const CALL_POLICY: Readonly<Record<CallName, CallPolicy>> = {
  getState: 'everyone',
  listCameras: 'everyone',
  snapshot: 'everyone',
  ensureStream: 'everyone',
  cameraStreamQualities: 'everyone',
  // Its own too, but two pages of one device may well show different Views.
  setLastView: 'everyone',
  setConsole: 'editor',
  setSecret: 'editor',
  clearSecret: 'editor',
  checkCertificate: 'editorOnly',
  acceptCertificate: 'editor',
  repinCertificate: 'editor',
  testConnection: 'editorOnly',
  // Its outcome is the connection status, which has its own event.
  connect: 'editorOnly',
  changeViews: 'views',
  setDefaultView: 'own',
  setMode: 'editor',
  saveRtspStream: 'editor',
  deleteRtspStream: 'editor',
  setStreams: 'editor',
  setDoorLinks: 'editor',
  setAccessPolling: 'editor',
  setLaunchFullScreen: 'own',
  setViewVisible: 'browser',
  setFullScreen: 'browser',
  unlockDoor: 'doorChange',
  watchDoors: 'doorWatch',
  watchDoorsScreen: 'doorWatch',
  doorAction: 'doorChange',
  setDoorEmergency: 'doorChange',
}

export const EVENT_POLICY: Readonly<Record<keyof typeof IPC_EVENTS, boolean>> = {
  connection: true,
  cameras: true,
  cameraState: true,
  cameraEvent: true,
  streamRuntime: true,
  recover: true,
  stateChanged: true,
  // To every page; one that shows no doors drops them.
  doorStates: true,
  doorsScreen: true,
  // The browser's own.
  windowState: false,
}

const CALLS = new Map(
  (Object.keys(IPC) as CallName[]).map((name) => [IPC[name].channel, name] as const),
)

export function callName(channel: string): CallName | null {
  return CALLS.get(channel) ?? null
}

const SENT_EVENTS = new Set(
  (Object.keys(IPC_EVENTS) as (keyof typeof IPC_EVENTS)[])
    .filter((name) => EVENT_POLICY[name])
    .map((name) => IPC_EVENTS[name].channel as string),
)

export function isEventSent(channel: string): boolean {
  return SENT_EVENTS.has(channel)
}

export function editorsOnly(): IpcResult<never> {
  return ipcFail('disabled', 'Only an Editor device can change this.')
}

/** The refusal, or `null` when a device with this role may make the call. */
export function refuseCall(name: CallName, role: DeviceRole): IpcResult<never> | null {
  switch (CALL_POLICY[name]) {
    case 'everyone':
    case 'own':
    case 'views':
    case 'doorWatch':
    case 'doorChange':
      return null
    case 'editor':
    case 'editorOnly':
      return role === 'editor' ? null : editorsOnly()
    case 'browser':
      return ipcFail('disabled', 'This is handled by the browser, not by the server.')
  }
}
