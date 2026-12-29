// The one implementation of `ViewProtectApi` (./ipc.ts), over whatever carries its calls: Electron's
// IPC in the desktop preload (src/preload/index.ts), HTTPS and a WebSocket in the browser of an
// OverWatch Server (src/web). It exposes the contract's methods and nothing else, so a component can
// only ask for what the contract defines and cannot tell the two apart.
//
// Everything is validated twice on purpose. Requests are checked here before the round trip, so a
// malformed payload fails immediately with the schema's own message instead of as a generic error
// from the backend, and the backend checks them again because this side is not one it controls.
// Replies and pushed events are checked here, so a shape mismatch surfaces at the bridge with the
// channel named rather than as `undefined` inside a component.
//
// No method ever throws: a transport that throws or rejects (the backend threw, nothing handles the
// channel, the network failed) and a reply that fails validation come back as `{ ok: false, error }`
// like any other failure, which is what lets a component branch on one thing (see rule 2 in ./ipc.ts).
//
// No Electron, Node or DOM here: both bundles take this file as is.
import type { z } from 'zod'
import {
  IPC,
  IPC_EVENTS,
  ipcFail,
  ipcResultSchema,
  type AppState,
  type Camera,
  type CameraEvent,
  type CameraStateChange,
  type ConnectionStatus,
  type DoorActionResult,
  type DoorEmergencyResult,
  type DoorStates,
  type DoorsScreenState,
  type IpcResult,
  type PinCheck,
  type PowerState,
  type Recover,
  type RtspsAvailability,
  type SnapshotResult,
  type StreamHandle,
  type StreamRuntime,
  type TestConnection,
  type UnlockResult,
  type Unsubscribe,
  type ViewProtectApi,
  type WindowState,
} from './ipc'

/** What carries the calls and events. It moves payloads and validates nothing. */
export interface BridgeTransport {
  /** Resolves to the backend's raw `IpcResult` envelope. May throw or reject. */
  invoke(channel: string, payload: unknown): Promise<unknown>
  /** Calls `listener` with each raw payload pushed on `channel`, and with nothing else. */
  subscribe(channel: string, listener: (payload: unknown) => void): Unsubscribe
}

/** First line of a zod issue list, for a message the UI can show. */
function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0]
  if (!issue) return 'validation failed'
  const path = issue.path.join('.')
  return path === '' ? issue.message : `${path}: ${issue.message}`
}

/**
 * One call: validate the request, invoke, validate the reply.
 *
 * The schemas are passed as `z.ZodType<…>` rather than the concrete `IPC` entries so this stays one
 * function for every channel in the table.
 */
async function call<Req, Value>(
  transport: BridgeTransport,
  spec: {
    readonly channel: string
    readonly request: z.ZodType<Req>
    readonly value: z.ZodType<Value>
  },
  input: unknown,
): Promise<IpcResult<Value>> {
  const request = spec.request.safeParse(input)
  if (!request.success) {
    return ipcFail('invalid-request', `${spec.channel}: ${firstIssue(request.error)}`)
  }
  let raw: unknown
  try {
    // `request.data` and not `input`: defaults and trims applied by the schema travel with the call,
    // so the backend validates exactly what the contract produced here.
    raw = await transport.invoke(spec.channel, request.data)
  } catch (err: unknown) {
    // The backend threw out of its handler, nothing handles this channel, or it was not reached.
    const message = err instanceof Error ? err.message : String(err)
    return ipcFail('internal', `${spec.channel} failed: ${message}`, { retryable: true })
  }
  const reply = ipcResultSchema(spec.value).safeParse(raw)
  if (!reply.success) {
    return ipcFail('invalid-response', `${spec.channel} replied with an unexpected shape`)
  }
  return reply.data
}

/**
 * One event subscription. A payload that fails validation is dropped with a console error rather
 * than thrown: these arrive asynchronously, there is nobody to catch them, and a bad `cameraState`
 * frame must not take the window down (CAM-2).
 */
function subscribe<Payload>(
  transport: BridgeTransport,
  spec: { readonly channel: string; readonly payload: z.ZodType<Payload> },
  listener: (payload: Payload) => void,
): Unsubscribe {
  return transport.subscribe(spec.channel, (raw) => {
    const parsed = spec.payload.safeParse(raw)
    if (!parsed.success) {
      console.error(`[bridge] ${spec.channel}: unexpected payload (${firstIssue(parsed.error)})`)
      return
    }
    listener(parsed.data)
  })
}

/** `version` is package.json's, injected at build time by whoever calls this. */
export function createBridge(transport: BridgeTransport, version: string): ViewProtectApi {
  // Annotated before freezing, not inside `Object.freeze(...)`: the annotation is what gives each
  // method's `input` its parameter type from the contract.
  const api: ViewProtectApi = {
    version,

    getState: (): Promise<IpcResult<AppState>> => call(transport, IPC.getState, undefined),
    setConsole: (input): Promise<IpcResult<AppState>> => call(transport, IPC.setConsole, input),
    setSecret: (input): Promise<IpcResult<AppState>> => call(transport, IPC.setSecret, input),
    clearSecret: (input): Promise<IpcResult<AppState>> => call(transport, IPC.clearSecret, input),
    checkCertificate: (input): Promise<IpcResult<PinCheck>> =>
      call(transport, IPC.checkCertificate, input),
    acceptCertificate: (input): Promise<IpcResult<AppState>> =>
      call(transport, IPC.acceptCertificate, input),
    repinCertificate: (input): Promise<IpcResult<AppState>> =>
      call(transport, IPC.repinCertificate, input),
    testConnection: (): Promise<IpcResult<TestConnection>> =>
      call(transport, IPC.testConnection, undefined),
    connect: (): Promise<IpcResult<AppState>> => call(transport, IPC.connect, undefined),
    listCameras: (): Promise<IpcResult<Camera[]>> => call(transport, IPC.listCameras, undefined),
    snapshot: (input): Promise<IpcResult<SnapshotResult>> => call(transport, IPC.snapshot, input),
    ensureStream: (input): Promise<IpcResult<StreamHandle>> =>
      call(transport, IPC.ensureStream, input),
    changeViews: (input): Promise<IpcResult<AppState>> => call(transport, IPC.changeViews, input),
    setLastView: (input): Promise<IpcResult<AppState>> => call(transport, IPC.setLastView, input),
    setDefaultView: (input): Promise<IpcResult<AppState>> =>
      call(transport, IPC.setDefaultView, input),
    setLaunchFullScreen: (input): Promise<IpcResult<AppState>> =>
      call(transport, IPC.setLaunchFullScreen, input),
    setMode: (input): Promise<IpcResult<AppState>> => call(transport, IPC.setMode, input),
    saveRtspStream: (input): Promise<IpcResult<AppState>> =>
      call(transport, IPC.saveRtspStream, input),
    deleteRtspStream: (input): Promise<IpcResult<AppState>> =>
      call(transport, IPC.deleteRtspStream, input),
    setStreams: (input): Promise<IpcResult<AppState>> => call(transport, IPC.setStreams, input),
    cameraStreamQualities: (input): Promise<IpcResult<RtspsAvailability>> =>
      call(transport, IPC.cameraStreamQualities, input),
    setDoorLinks: (input): Promise<IpcResult<AppState>> => call(transport, IPC.setDoorLinks, input),
    unlockDoor: (input): Promise<IpcResult<UnlockResult>> => call(transport, IPC.unlockDoor, input),
    watchDoors: (input): Promise<IpcResult<DoorStates>> => call(transport, IPC.watchDoors, input),
    watchDoorsScreen: (input): Promise<IpcResult<DoorsScreenState>> =>
      call(transport, IPC.watchDoorsScreen, input),
    // DOOR-3/4: the bridge adds nothing to these two. Each call is one request from the Doors screen
    // after its confirm dialog; nothing here repeats, queues or times one.
    doorAction: (input): Promise<IpcResult<DoorActionResult>> =>
      call(transport, IPC.doorAction, input),
    setDoorEmergency: (input): Promise<IpcResult<DoorEmergencyResult>> =>
      call(transport, IPC.setDoorEmergency, input),
    setAccessPolling: (input): Promise<IpcResult<AppState>> =>
      call(transport, IPC.setAccessPolling, input),
    setViewVisible: (input): Promise<IpcResult<PowerState>> =>
      call(transport, IPC.setViewVisible, input),
    setFullScreen: (input): Promise<IpcResult<null>> => call(transport, IPC.setFullScreen, input),

    onConnection: (listener: (status: ConnectionStatus) => void): Unsubscribe =>
      subscribe(transport, IPC_EVENTS.connection, listener),
    onCameras: (listener: (cameras: Camera[]) => void): Unsubscribe =>
      subscribe(transport, IPC_EVENTS.cameras, listener),
    onCameraState: (listener: (change: CameraStateChange) => void): Unsubscribe =>
      subscribe(transport, IPC_EVENTS.cameraState, listener),
    // CELL-2: validated like the rest, so a malformed frame is dropped here, not inside the scheduler.
    onCameraEvent: (listener: (event: CameraEvent) => void): Unsubscribe =>
      subscribe(transport, IPC_EVENTS.cameraEvent, listener),
    // Validated like every other push: a malformed runtime frame would otherwise send every player
    // to a port that is not go2rtc's (P2.2, SPEC §5.3 "Renderer isolation").
    onStreamRuntime: (listener: (runtime: StreamRuntime) => void): Unsubscribe =>
      subscribe(transport, IPC_EVENTS.streamRuntime, listener),
    // DOOR-6: validated like the rest, so a malformed map never colours an unlock button.
    onDoorStates: (listener: (states: DoorStates) => void): Unsubscribe =>
      subscribe(transport, IPC_EVENTS.doorStates, listener),
    // P5.6: validated like the rest, so a malformed state never draws a door as locked or unlocked.
    onDoorsScreen: (listener: (state: DoorsScreenState) => void): Unsubscribe =>
      subscribe(transport, IPC_EVENTS.doorsScreen, listener),
    // NFR-7 (P6.2): a hint to retry now; validated like the rest.
    onRecover: (listener: (event: Recover) => void): Unsubscribe =>
      subscribe(transport, IPC_EVENTS.recover, listener),
    onWindowState: (listener: (state: WindowState) => void): Unsubscribe =>
      subscribe(transport, IPC_EVENTS.windowState, listener),
    onStateChanged: (listener: () => void): Unsubscribe =>
      subscribe(transport, IPC_EVENTS.stateChanged, () => {
        listener()
      }),
  }
  return Object.freeze(api)
}
