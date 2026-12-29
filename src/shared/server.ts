// The contract between an OverWatch Server (`src/server`) and the browser (`src/web`): what goes over
// HTTPS and WebSocket on top of the IPC contract in ./ipc.ts. Zod schemas plus inferred types, with no
// Node and no DOM, because both bundles take this file as is.
//
//   POST /api/session   {}               → SessionInfo
//   POST /api/pair      PairInput        → SessionInfo, with the session cookie set
//   POST /api/call      CallInput        → the called channel's value (`IPC`)
//   POST /api/devices/… see DEVICE_CALLS → Editors only
//   WS   /api/events    server → browser → EventMessage, for the channels of `IPC_EVENTS`
//   WS   /stream/<name> go2rtc's MSE socket, proxied; `StreamHandle.wsUrl` is this path (./streams.ts)
//
// Every POST answers an `IpcResult` envelope, failures included, and every body is `wireStringify`ed
// (./wire.ts) so image bytes survive JSON. `session` and `pair` are the only calls an unpaired browser may
// make: any other is answered 401, and an open WebSocket whose session ends is closed with
// SESSION_ENDED_CLOSE. In both cases the browser goes back to the pairing page.
import { z } from 'zod'
import { IPC, type IpcResult } from './ipc'

/** DEV-1: chosen when the device is paired. Both roles have every door control. */
export const DEVICE_ROLES = ['editor', 'viewer'] as const
export const DeviceRoleSchema = z.enum(DEVICE_ROLES)
export type DeviceRole = z.infer<typeof DeviceRoleSchema>

export const MAX_DEVICE_NAME_LENGTH = 64
export const DeviceNameSchema = z.string().trim().min(1).max(MAX_DEVICE_NAME_LENGTH)
export const DeviceIdSchema = z.uuid()

/** WebSocket close code (private range) for a session that was revoked or never valid. */
export const SESSION_ENDED_CLOSE = 4401

/**
 * Sent on `/api/events` every HEARTBEAT_MS, as an `EventMessage` with a null payload. Page code cannot
 * see WebSocket pings, so this is how a page notices a connection that died without closing.
 */
export const HEARTBEAT_CHANNEL = 'heartbeat'
export const HEARTBEAT_MS = 10_000

/**
 * The first message on `/api/events` after a heartbeat (DEV-5): the id of this one connection. A page
 * names it in every door call, and the id dies with the connection. So a door watch ends with the page
 * that asked for it, and a door request that was held up while the page was away is refused.
 */
export const HELLO_CHANNEL = 'hello'
export const HelloSchema = z.object({ connection: z.uuid() })

export const API_PATHS = {
  session: '/api/session',
  pair: '/api/pair',
  call: '/api/call',
  events: '/api/events',
} as const

export const SessionInfoSchema = z.discriminatedUnion('paired', [
  z.object({ paired: z.literal(false) }),
  z.object({
    paired: z.literal(true),
    deviceId: DeviceIdSchema,
    name: DeviceNameSchema,
    role: DeviceRoleSchema,
  }),
])
export type SessionInfo = z.infer<typeof SessionInfoSchema>

/**
 * Pairing codes: 8 characters from an alphabet without 0/O, 1/I/L and U, shown as `ABCD-EFGH`.
 * Typed codes may have any case, spaces and dashes; `normalizePairingCode` removes them.
 */
export const PAIRING_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ'
export const PAIRING_CODE_LENGTH = 8
const PAIRING_CODE_RE = new RegExp(`^[${PAIRING_CODE_ALPHABET}]{${String(PAIRING_CODE_LENGTH)}}$`)

export function normalizePairingCode(typed: string): string {
  return typed.replace(/[\s-]/g, '').toUpperCase()
}

export function formatPairingCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`
}

export const PairInputSchema = z.object({
  code: z
    .string()
    .max(32)
    .transform(normalizePairingCode)
    .refine((code) => PAIRING_CODE_RE.test(code), {
      message: 'That is not a pairing code. Codes look like ABCD-EFGH.',
    }),
  name: DeviceNameSchema,
})
export type PairInput = z.infer<typeof PairInputSchema>

const CHANNELS = Object.values(IPC).map((call) => call.channel)

/** The calls that start or end reading door state. Each needs `CallInput.connection`. */
export const DOOR_WATCH_CHANNELS: ReadonlySet<string> = new Set([
  IPC.watchDoors.channel,
  IPC.watchDoorsScreen.channel,
])
/** The calls that change a physical door. Each needs `CallInput.connection` and `once`. */
export const DOOR_CHANGE_CHANNELS: ReadonlySet<string> = new Set([
  IPC.unlockDoor.channel,
  IPC.doorAction.channel,
  IPC.setDoorEmergency.channel,
])

/** `payload` is validated by the channel's own schema, in the router (src/core/ipc/handlers.ts). */
export const CallInputSchema = z.object({
  channel: z.string().refine((channel) => CHANNELS.includes(channel), { message: 'unknown call' }),
  payload: z.unknown().optional(),
  /** The caller's events connection (HELLO_CHANNEL). Only for door calls. */
  connection: z.uuid().optional(),
  /**
   * New for each confirmed door action. A browser may send a POST again by itself when the connection
   * broke, and a second unlock is a second door release: the server acts on each id once (DOOR-3).
   */
  once: z.uuid().optional(),
})
export type CallInput = z.infer<typeof CallInputSchema>

export const EventMessageSchema = z.object({ channel: z.string(), payload: z.unknown() })
export type EventMessage = z.infer<typeof EventMessageSchema>

/** One paired device as an Editor sees it. Never its token or the token's hash. */
export const DeviceSchema = z.object({
  id: DeviceIdSchema,
  name: DeviceNameSchema,
  role: DeviceRoleSchema,
  /** Unix ms. */
  pairedAt: z.number(),
  /** Unix ms, coarse: refreshed at most every few minutes. */
  lastSeenAt: z.number(),
  /** It has a page open right now. */
  online: z.boolean(),
  /** False once unpaired: only its name, role and personal Views are kept, for pairing it again. */
  paired: z.boolean(),
  /** How many Views would be lost by deleting it. */
  personalViews: z.number().int().nonnegative(),
})
export type Device = z.infer<typeof DeviceSchema>
export const DeviceListSchema = z.array(DeviceSchema)

export const PairingCodeSchema = z.object({
  /** Formatted for reading aloud, `ABCD-EFGH`. Only ever in this one answer. */
  code: z.string(),
  role: DeviceRoleSchema,
  /** How long it works from now, not a time: the two clocks may disagree. */
  expiresInMs: z.number().positive(),
})
export type PairingCode = z.infer<typeof PairingCodeSchema>

function call<Req extends z.ZodType, Value extends z.ZodType>(
  path: string,
  request: Req,
  value: Value,
): { readonly path: string; readonly request: Req; readonly value: Value } {
  return { path, request, value }
}

/** Editors only (DEV-2). Every mutation answers with the whole list. */
export const DEVICE_CALLS = {
  list: call('/api/devices/list', z.object({}), DeviceListSchema),
  /**
   * For a new device, or, with `deviceId`, to pair a known one again: it keeps its record, role and
   * personal Views, and whatever held its old session is signed out when the code is used.
   */
  createCode: call(
    '/api/devices/code',
    z.union([
      z.strictObject({ role: DeviceRoleSchema }),
      z.strictObject({ deviceId: DeviceIdSchema }),
    ]),
    PairingCodeSchema,
  ),
  rename: call(
    '/api/devices/rename',
    z.object({ id: DeviceIdSchema, name: DeviceNameSchema }),
    DeviceListSchema,
  ),
  setRole: call(
    '/api/devices/role',
    z.object({ id: DeviceIdSchema, role: DeviceRoleSchema }),
    DeviceListSchema,
  ),
  /** Unpairs: ends the device's session and closes its sockets at once. Its Views are kept. */
  revoke: call('/api/devices/revoke', z.object({ id: DeviceIdSchema }), DeviceListSchema),
  /** Unpairs it and deletes its record and personal Views. */
  remove: call('/api/devices/delete', z.object({ id: DeviceIdSchema }), DeviceListSchema),
} as const

/** What an import added. `skipped` were there already. */
export const ImportResultSchema = z.object({
  views: z.number().int().nonnegative(),
  streams: z.number().int().nonnegative(),
  doorLinks: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
})
export type ImportResult = z.infer<typeof ImportResultSchema>

/**
 * Editors only. `text` is the desktop app's `config.json` as it is. Adds its Views (as global ones),
 * RTSP stream names and door links, and replaces nothing. Never a key or a stream address: the file
 * has none.
 */
export const IMPORT_CALL = call(
  '/api/import',
  z.object({ text: z.string().min(1).max(1_000_000) }),
  ImportResultSchema,
)

/**
 * What the web client adds to `window` as `viewProtectServer`, next to `viewProtect`. Absent in the
 * desktop app, which is how the renderer tells the two apart.
 */
export interface ViewProtectServerApi {
  readonly deviceId: string
  readonly deviceName: string
  readonly role: DeviceRole
  listDevices(): Promise<IpcResult<Device[]>>
  createPairingCode(
    input: { role: DeviceRole } | { deviceId: string },
  ): Promise<IpcResult<PairingCode>>
  renameDevice(input: { id: string; name: string }): Promise<IpcResult<Device[]>>
  setDeviceRole(input: { id: string; role: DeviceRole }): Promise<IpcResult<Device[]>>
  revokeDevice(input: { id: string }): Promise<IpcResult<Device[]>>
  deleteDevice(input: { id: string }): Promise<IpcResult<Device[]>>
  importConfig(input: { text: string }): Promise<IpcResult<ImportResult>>
}
