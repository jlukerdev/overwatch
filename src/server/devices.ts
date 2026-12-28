// The paired devices (DEV-1/2): `<data>/devices.json`. A device's token is only in its cookie; here is
// its SHA-256, which is enough to recognise it and useless to anyone who reads the file.
//
// Changes run one at a time and reach the disk before they are answered. The exception is a revoke:
// it takes effect in memory first, because a full disk must not keep a lost iPad on the doors. If it
// cannot be saved it is tried again until it is: from the file, the device would be back at a restart.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AppMode } from '@shared/models'
import { AppModeSchema } from '@shared/models'
import { DeviceIdSchema, DeviceNameSchema, DeviceRoleSchema, type DeviceRole } from '@shared/server'
import { z } from 'zod'
import { errorCode, writeFileAtomic } from '../core/fs/atomic'
import { errorText, type ServerLog } from './log'
import { StartupError } from './startupError'

export const DEVICES_FILE_NAME = 'devices.json'
const VERSION = 1
/** `lastSeenAt` is written at most this often per device: it is on a Raspberry Pi's SD card. */
export const LAST_SEEN_EVERY_MS = 5 * 60 * 1000
/** Between tries to save a revoke, doubling. */
const FIRST_RETRY_MS = 2_000
const MAX_RETRY_MS = 60_000

const RecordSchema = z.object({
  id: DeviceIdSchema,
  name: DeviceNameSchema,
  role: DeviceRoleSchema,
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  pairedAt: z.number(),
  lastSeenAt: z.number(),
  /** VIEW-3, per app mode: the View this device showed last. */
  lastViews: z.partialRecord(AppModeSchema, z.string().min(1).nullable()),
})
export type DeviceRecord = Readonly<z.infer<typeof RecordSchema>>

const FileSchema = z.object({ version: z.literal(VERSION), devices: z.array(RecordSchema) })

/** A change that is refused. The message is for the user. */
export class DeviceError extends Error {
  readonly kind: 'not-found' | 'bad-request'

  constructor(kind: 'not-found' | 'bad-request', message: string) {
    super(message)
    this.name = 'DeviceError'
    this.kind = kind
  }
}

export interface DeviceStore {
  list(): readonly DeviceRecord[]
  find(id: string): DeviceRecord | null
  findByToken(token: string): DeviceRecord | null
  hasEditor(): boolean
  /** Pairs a device. The token is returned this once and kept nowhere. */
  add(input: { name: string; role: DeviceRole }): Promise<{ device: DeviceRecord; token: string }>
  rename(id: string, name: string): Promise<void>
  setRole(id: string, role: DeviceRole): Promise<void>
  /**
   * `onGone` runs as soon as the device is unknown, before that is saved. False when it could not be
   * saved: the device is out, and saving is tried again. Doing it twice is fine.
   */
  revoke(id: string, onGone: () => void): Promise<boolean>
  /** Nothing to do for a device that was revoked meanwhile. */
  setLastView(id: string, mode: AppMode, viewId: string | null): Promise<void>
  /** The device was just heard from. Never throws and is not waited for. */
  touch(id: string): void
  /** Resolves when every change so far has been written or has failed. */
  settled(): Promise<void>
  /** Before the process ends: one last try for a revoke that is not saved yet. Never rejects. */
  close(): Promise<void>
}

export interface DeviceStoreOptions {
  readonly dataDir: string
  readonly log: ServerLog
  /** The wall clock. */
  readonly now?: () => number
  /** Milliseconds from any start, never set back or forward. */
  readonly elapsed?: () => number
  readonly firstRetryMs?: number
}

const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest()

const LAST_EDITOR =
  'This is the only Editor. Make another device an Editor first, so that someone can still manage ' +
  'OverWatch.'

export async function openDeviceStore(options: DeviceStoreOptions): Promise<DeviceStore> {
  const { log } = options
  const now = options.now ?? Date.now
  const elapsed = options.elapsed ?? (() => performance.now())
  const firstRetryMs = options.firstRetryMs ?? FIRST_RETRY_MS
  const path = join(options.dataDir, DEVICES_FILE_NAME)

  let devices: readonly DeviceRecord[] = await load(path, log, now)
  let queue: Promise<unknown> = Promise.resolve()
  /** When a `lastSeenAt` write was last tried (by `elapsed`), whether or not it worked. */
  const touched = new Map<string, number>()
  /** Every device revoked in this run. */
  const revoked = new Set<string>()
  /** `devices` lacks a revoked device that the file still has. */
  let unsaved = false
  let retry: NodeJS.Timeout | undefined
  let retryMs = firstRetryMs
  let closed = false

  const serialize = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task)
    queue = run.catch(() => undefined)
    return run
  }

  async function write(next: readonly DeviceRecord[]): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const text = `${JSON.stringify({ version: VERSION, devices: next }, null, 2)}\n`
    await writeFileAtomic(path, text, 0o600)
    // Every write is of the whole list, so any one that works saves the revokes too.
    unsaved = false
    retryMs = firstRetryMs
    clearTimeout(retry)
  }

  /** Only inside `serialize`. */
  async function saveRevoke(): Promise<boolean> {
    try {
      await write(devices)
      return true
    } catch (err) {
      log.error(
        `[devices] a removed device is still in ${path}, because that could not be saved: ` +
          `${errorText(err)}. It would be paired again after a restart.`,
      )
      clearTimeout(retry)
      if (closed) return false
      retry = setTimeout(() => {
        void serialize(async () => {
          if (unsaved && !closed) await saveRevoke()
        })
      }, retryMs)
      retry.unref()
      retryMs = Math.min(retryMs * 2, MAX_RETRY_MS)
      return false
    }
  }

  const find = (id: string): DeviceRecord | null => devices.find((d) => d.id === id) ?? null

  function require(id: string): DeviceRecord {
    const device = find(id)
    if (device === null) throw new DeviceError('not-found', 'That device is no longer paired.')
    return device
  }

  function requireAnotherEditor(device: DeviceRecord): void {
    if (device.role !== 'editor') return
    if (devices.some((d) => d.role === 'editor' && d.id !== device.id)) return
    throw new DeviceError('bad-request', LAST_EDITOR)
  }

  /** Only inside `serialize`. On disk first, then in memory. */
  async function replace(id: string, patch: Partial<DeviceRecord>): Promise<void> {
    const next = devices.map((d) => (d.id === id ? { ...d, ...patch } : d))
    await write(next)
    devices = next
  }

  return {
    list: () => devices,
    find,
    findByToken(token) {
      const hash = sha256(token)
      return devices.find((d) => timingSafeEqual(Buffer.from(d.tokenHash, 'hex'), hash)) ?? null
    },
    hasEditor: () => devices.some((d) => d.role === 'editor'),
    add: (input) =>
      serialize(async () => {
        const token = randomBytes(32).toString('base64url')
        const device: DeviceRecord = {
          id: randomUUID(),
          name: input.name,
          role: input.role,
          tokenHash: sha256(token).toString('hex'),
          pairedAt: now(),
          lastSeenAt: now(),
          lastViews: {},
        }
        const next = [...devices, device]
        await write(next)
        devices = next
        touched.set(device.id, elapsed())
        return { device, token }
      }),
    rename: (id, name) =>
      serialize(async () => {
        require(id)
        await replace(id, { name })
      }),
    setRole: (id, role) =>
      serialize(async () => {
        const device = require(id)
        if (device.role === role) return
        requireAnotherEditor(device)
        await replace(id, { role })
      }),
    revoke: (id, onGone) =>
      serialize(async () => {
        if (!revoked.has(id)) {
          requireAnotherEditor(require(id))
          devices = devices.filter((d) => d.id !== id)
          touched.delete(id)
          revoked.add(id)
          unsaved = true
          onGone()
        }
        return !unsaved || (await saveRevoke())
      }),
    setLastView: (id, mode, viewId) =>
      serialize(async () => {
        const device = find(id)
        if (device === null || device.lastViews[mode] === viewId) return
        await replace(id, { lastViews: { ...device.lastViews, [mode]: viewId } })
      }),
    touch(id) {
      if (find(id) === null) return
      const last = touched.get(id)
      if (last !== undefined && elapsed() - last < LAST_SEEN_EVERY_MS) return
      touched.set(id, elapsed())
      const at = now()
      serialize(async () => {
        if (find(id) !== null) await replace(id, { lastSeenAt: at })
      }).catch((err: unknown) => {
        log.error(`[devices] could not save when a device was last seen: ${errorText(err)}`)
      })
    },
    settled: async () => {
      await queue
    },
    close: () =>
      serialize(async () => {
        closed = true
        clearTimeout(retry)
        if (unsaved) await saveRevoke()
      }),
  }
}

async function load(path: string, log: ServerLog, now: () => number): Promise<DeviceRecord[]> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (err) {
    const code = errorCode(err)
    if (code === 'ENOENT') return []
    // Starting without the list would print a setup code and then write over it.
    throw new StartupError(`${path} could not be read (error ${code ?? 'unknown'}).`)
  }
  let raw: unknown = null
  try {
    raw = JSON.parse(text)
  } catch {
    // Not JSON: moved aside below.
  }
  const newer = z.object({ version: z.number().gt(VERSION) }).safeParse(raw)
  if (newer.success) {
    throw new StartupError(
      `${path} was written by a newer OverWatch Server. Run that version, or a newer one.`,
    )
  }
  const parsed = FileSchema.safeParse(raw)
  if (parsed.success) return parsed.data.devices

  const aside = `${path}.corrupt-${new Date(now()).toISOString().replaceAll(/[:.]/g, '-')}`
  try {
    await rename(path, aside)
  } catch (err) {
    throw new StartupError(
      `${path} is damaged and could not be moved aside (error ${errorCode(err) ?? 'unknown'}).`,
    )
  }
  log.error(
    `[devices] ${path} is damaged, so no device is paired any more. It was moved to ${aside}.`,
  )
  return []
}
