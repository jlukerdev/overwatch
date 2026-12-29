// The known devices (DEV-1/2/3): `<data>/devices.json`. A device's token is only in its cookie; here is
// its SHA-256, which is enough to recognise it and useless to anyone who reads the file.
//
// A device that is unpaired has no token, and so no way in, but keeps its name, role and personal Views
// until it is deleted: an iPad that lost its cookie is paired again and has everything back.
//
// Changes run one at a time and reach the disk before they are answered. The exceptions are unpair and
// delete: they take effect in memory first, because a full disk must not keep a lost iPad on the doors. If it
// cannot be saved it is tried again until it is: from the file, the device would be back at a restart.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { AppModeSchema, ViewSchema } from '@shared/models'
import { DeviceIdSchema, DeviceNameSchema, DeviceRoleSchema, type DeviceRole } from '@shared/server'
import { z } from 'zod'
import { errorCode, writeFileAtomic } from '../core/fs/atomic'
import { errorText, type ServerLog } from './log'
import { StartupError } from './startupError'

export const DEVICES_FILE_NAME = 'devices.json'
/** 2: personal Views and the other fields of their time, and devices that are not paired. */
const VERSION = 2
/** `lastSeenAt` is written at most this often per device: it is on a Raspberry Pi's SD card. */
export const LAST_SEEN_EVERY_MS = 5 * 60 * 1000
/** Between tries to save an unpair or a delete, doubling. */
const FIRST_RETRY_MS = 2_000
const MAX_RETRY_MS = 60_000

const RecordSchema = z.object({
  id: DeviceIdSchema,
  name: DeviceNameSchema,
  role: DeviceRoleSchema,
  /** `null` while it is not paired. */
  tokenHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  pairedAt: z.number(),
  lastSeenAt: z.number(),
  /** VIEW-3, per app mode: the View this device showed last. */
  lastViews: z.partialRecord(AppModeSchema, z.string().min(1).nullable()),
  /** VIEW-9, per app mode. */
  defaultViews: z.partialRecord(AppModeSchema, z.string().min(1).nullable()).default(() => ({})),
  /** DEV-3, per app mode. Read them through ./deviceViews.ts, which keeps their ids apart. */
  personalViews: z.partialRecord(AppModeSchema, z.array(ViewSchema)).default(() => ({})),
  launchInFocus: z.boolean().default(false),
})
export type DeviceRecord = Readonly<z.infer<typeof RecordSchema>>

/** The part of its record that a device changes itself. */
export type OwnSettings = Pick<
  DeviceRecord,
  'lastViews' | 'defaultViews' | 'personalViews' | 'launchInFocus'
>

const FileSchema = z.object({ version: z.literal([1, VERSION]), devices: z.array(RecordSchema) })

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
  /** Every known device, paired or not. */
  list(): readonly DeviceRecord[]
  find(id: string): DeviceRecord | null
  findByToken(token: string): DeviceRecord | null
  /** A paired one: any other cannot manage anything. */
  hasEditor(): boolean
  /** Pairs a device. The token is returned this once and kept nowhere. */
  add(input: { name: string; role: DeviceRole }): Promise<{ device: DeviceRecord; token: string }>
  /**
   * Pairs a known device again, under a new name, and keeps the rest of its record. `onSwapped` runs
   * when its old token has stopped working.
   */
  pairAgain(
    id: string,
    name: string,
    onSwapped: () => void,
  ): Promise<{ device: DeviceRecord; token: string }>
  rename(id: string, name: string): Promise<void>
  setRole(id: string, role: DeviceRole): Promise<void>
  /**
   * Unpairs it. `onGone` runs as soon as its token has stopped working, before that is saved. False
   * when it could not be saved: the device is out, and saving is tried again. Doing it twice is fine.
   */
  revoke(id: string, onGone: () => void): Promise<boolean>
  /** Like `revoke`, and forgets the whole record. */
  remove(id: string, onGone: () => void): Promise<boolean>
  /**
   * `change` gets the record as it is when its turn comes, so nothing that was changed meanwhile is
   * lost. It may throw to refuse. Refused for a device that was unpaired meanwhile.
   */
  changeOwn(id: string, change: (device: DeviceRecord) => Partial<OwnSettings>): Promise<void>
  /** The device was just heard from. Never throws and is not waited for. */
  touch(id: string): void
  /** Resolves when every change so far has been written or has failed. */
  settled(): Promise<void>
  /** Before the process ends: one last try for an unpair or delete that is not saved yet. Never rejects. */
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
  'This is the only paired Editor. Make another device an Editor first, so that someone can still manage ' +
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
  /** Every device deleted in this run. */
  const removed = new Set<string>()
  /** A device that is unpaired or deleted in `devices` still has its token in the file. */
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
    // Every write is of the whole list, so any one that works saves those too.
    unsaved = false
    retryMs = firstRetryMs
    clearTimeout(retry)
  }

  /** Only inside `serialize`. */
  async function saveGone(): Promise<boolean> {
    try {
      await write(devices)
      return true
    } catch (err) {
      log.error(
        `[devices] a device was unpaired or deleted, but ${path} still has it, because it could not be saved: ` +
          `${errorText(err)}. It would be paired again after a restart.`,
      )
      clearTimeout(retry)
      if (closed) return false
      retry = setTimeout(() => {
        void serialize(async () => {
          if (unsaved && !closed) await saveGone()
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
    if (device === null) throw new DeviceError('not-found', 'That device no longer exists.')
    return device
  }

  function newToken(): { token: string; tokenHash: string } {
    const token = randomBytes(32).toString('base64url')
    return { token, tokenHash: sha256(token).toString('hex') }
  }

  const isPairedEditor = (d: DeviceRecord): boolean => d.role === 'editor' && d.tokenHash !== null

  function requireAnotherEditor(device: DeviceRecord): void {
    if (!isPairedEditor(device)) return
    if (devices.some((d) => isPairedEditor(d) && d.id !== device.id)) return
    throw new DeviceError('bad-request', LAST_EDITOR)
  }

  /** Only inside `serialize`. `next` is `devices` without this one's token, or without it at all. */
  async function shutOut(
    id: string,
    next: readonly DeviceRecord[],
    onGone: () => void,
  ): Promise<boolean> {
    devices = next
    touched.delete(id)
    unsaved = true
    onGone()
    return saveGone()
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
      return (
        devices.find(
          (d) => d.tokenHash !== null && timingSafeEqual(Buffer.from(d.tokenHash, 'hex'), hash),
        ) ?? null
      )
    },
    hasEditor: () => devices.some(isPairedEditor),
    add: (input) =>
      serialize(async () => {
        const { token, tokenHash } = newToken()
        const device: DeviceRecord = {
          id: randomUUID(),
          name: input.name,
          role: input.role,
          tokenHash,
          pairedAt: now(),
          lastSeenAt: now(),
          lastViews: {},
          defaultViews: {},
          personalViews: {},
          launchInFocus: false,
        }
        const next = [...devices, device]
        await write(next)
        devices = next
        touched.set(device.id, elapsed())
        return { device, token }
      }),
    pairAgain: (id, name, onSwapped) =>
      serialize(async () => {
        require(id)
        const { token, tokenHash } = newToken()
        await replace(id, { name, tokenHash, pairedAt: now(), lastSeenAt: now() })
        touched.set(id, elapsed())
        onSwapped()
        return { device: require(id), token }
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
        if (removed.has(id) || require(id).tokenHash === null) return !unsaved || saveGone()
        requireAnotherEditor(require(id))
        const next = devices.map((d) => (d.id === id ? { ...d, tokenHash: null } : d))
        return shutOut(id, next, onGone)
      }),
    remove: (id, onGone) =>
      serialize(async () => {
        if (removed.has(id)) return !unsaved || saveGone()
        requireAnotherEditor(require(id))
        removed.add(id)
        return shutOut(
          id,
          devices.filter((d) => d.id !== id),
          onGone,
        )
      }),
    changeOwn: (id, change) =>
      serialize(async () => {
        const device = find(id)
        if (device?.tokenHash == null) {
          throw new DeviceError('not-found', 'This device is no longer paired.')
        }
        const patch = change(device)
        if (Object.keys(patch).length > 0) await replace(id, patch)
      }),
    touch(id) {
      if (find(id)?.tokenHash == null) return
      const last = touched.get(id)
      if (last !== undefined && elapsed() - last < LAST_SEEN_EVERY_MS) return
      touched.set(id, elapsed())
      const at = now()
      serialize(async () => {
        if (find(id)?.tokenHash != null) await replace(id, { lastSeenAt: at })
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
        if (unsaved) await saveGone()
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
