// Who may use which channel (DEV-1). The server decides; hiding a button is only presentation. Both
// tables name every channel of src/shared/ipc.ts, so a new one does not compile until it is decided.
import { IPC, IPC_EVENTS, ipcFail, type IpcResult } from '@shared/ipc'
import type { DeviceRole } from '@shared/server'

export type CallName = keyof typeof IPC

/**
 * `editor`: an Editor's change, which the other pages are told about (`changesState`). `editorOnly`: an
 * Editor's call that changes nothing they show. `browser`: the page answers it itself. `doors`: for
 * everyone, but not before F2.0.0-5.
 */
type CallPolicy = 'everyone' | 'editor' | 'editorOnly' | 'browser' | 'doors'

export const CALL_POLICY: Readonly<Record<CallName, CallPolicy>> = {
  getState: 'everyone',
  listCameras: 'everyone',
  snapshot: 'everyone',
  ensureStream: 'everyone',
  cameraStreamQualities: 'everyone',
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
  setViews: 'editor',
  setDefaultView: 'editor',
  setMode: 'editor',
  saveRtspStream: 'editor',
  deleteRtspStream: 'editor',
  setStreams: 'editor',
  setDoorLinks: 'editor',
  setAccessPolling: 'editor',
  setLaunchFullScreen: 'editor',
  setViewVisible: 'browser',
  setFullScreen: 'browser',
  unlockDoor: 'doors',
  watchDoors: 'doors',
  watchDoorsScreen: 'doors',
  doorAction: 'doors',
  setDoorEmergency: 'doors',
}

export const EVENT_POLICY: Readonly<Record<keyof typeof IPC_EVENTS, boolean>> = {
  connection: true,
  cameras: true,
  cameraState: true,
  cameraEvent: true,
  streamRuntime: true,
  recover: true,
  stateChanged: true,
  // F2.0.0-5.
  doorStates: false,
  doorsScreen: false,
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

/** After this call succeeded, a page that shows the state shows an old one. */
export function changesState(channel: string): boolean {
  const name = callName(channel)
  return name !== null && CALL_POLICY[name] === 'editor'
}

export function editorsOnly(): IpcResult<never> {
  return ipcFail('disabled', 'Only an Editor device can change this.')
}

/** The refusal, or `null` when a device with this role may make the call. */
export function refuseCall(name: CallName, role: DeviceRole): IpcResult<never> | null {
  switch (CALL_POLICY[name]) {
    case 'everyone':
      return null
    case 'editor':
    case 'editorOnly':
      return role === 'editor' ? null : editorsOnly()
    case 'browser':
      return ipcFail('disabled', 'This is handled by the browser, not by the server.')
    case 'doors':
      return ipcFail('disabled', 'Doors are not available on the server yet.')
  }
}
