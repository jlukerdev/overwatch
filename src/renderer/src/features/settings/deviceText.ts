// The words and small rules of Settings' Devices card (DEV-1/2), pure so they are tested.
import type { Device, DeviceRole, ImportResult } from '@shared/server'

export const ROLE_LABELS: Readonly<Record<DeviceRole, string>> = {
  editor: 'Editor',
  viewer: 'View-only',
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** The server notes "last seen" only every few minutes, so nothing finer is claimed. */
const RECENT = 10 * MINUTE

function ago(count: number, unit: string): string {
  return `Last seen ${String(count)} ${unit}${count === 1 ? '' : 's'} ago`
}

export function lastSeenText(device: Pick<Device, 'online' | 'lastSeenAt'>, nowMs: number): string {
  if (device.online) return 'Online now'
  const since = nowMs - device.lastSeenAt
  if (since < RECENT) return 'Last seen a few minutes ago'
  if (since < HOUR) return ago(Math.floor(since / MINUTE), 'minute')
  if (since < DAY) return ago(Math.floor(since / HOUR), 'hour')
  if (since < 30 * DAY) return ago(Math.floor(since / DAY), 'day')
  const date = new Date(device.lastSeenAt)
  return `Last seen ${date.toLocaleDateString(undefined, { dateStyle: 'medium' })}`
}

/** This device first, then by name. */
export function sortDevices(devices: readonly Device[], ownId: string): Device[] {
  return [...devices].sort(
    (a, b) =>
      Number(b.id === ownId) - Number(a.id === ownId) ||
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
  )
}

/**
 * The server keeps at least one paired Editor, so the last one's role, unpairing and deletion are not
 * offered. An unpaired Editor cannot change anything, so it does not count.
 */
export function isLastEditor(devices: readonly Device[], device: Device): boolean {
  const counts = (other: Device): boolean => other.paired && other.role === 'editor'
  return counts(device) && devices.filter(counts).length === 1
}

/** Whole minutes left on a code, rounded up; `null` once it has expired. */
export function codeExpiryText(left: number): string | null {
  if (left <= 0) return null
  const minutes = Math.ceil(left / MINUTE)
  return `Works once, for the next ${minutes === 1 ? 'minute' : `${String(minutes)} minutes`}.`
}

/** What there was when a code was made: each device's pairing time, `null` while unpaired. */
export type PairedBefore = ReadonlyMap<string, number | null>

export function pairedBefore(devices: readonly Device[]): PairedBefore {
  return new Map(devices.map((device) => [device.id, device.paired ? device.pairedAt : null]))
}

/**
 * The device that used a code. For a known device (`target`): it, once its pairing is another one than
 * before. For a new one: a device of the code's role that was not in the list.
 */
export function newlyPaired(
  before: PairedBefore,
  devices: readonly Device[],
  role: DeviceRole,
  target: string | null,
): Device | null {
  const used = (device: Device): boolean =>
    device.paired &&
    (target === null
      ? !before.has(device.id) && device.role === role
      : device.id === target && before.get(device.id) !== device.pairedAt)
  return devices.find(used) ?? null
}

function counted(count: number, one: string, many = `${one}s`): string {
  return `${String(count)} ${count === 1 ? one : many}`
}

/** What deleting `device` costs, for the question before it. */
export function deleteDeviceText(device: Pick<Device, 'personalViews' | 'paired'>): string {
  const views =
    device.personalViews === 0
      ? 'It has no personal Views.'
      : `Its ${counted(device.personalViews, 'personal View')} ${device.personalViews === 1 ? 'is' : 'are'} deleted with it.`
  return `${device.paired ? 'It is disconnected at once. ' : ''}${views} This cannot be undone.`
}

/** The server takes at most this much text (`IMPORT_CALL`). */
const MAX_IMPORT_BYTES = 1_000_000

/** Why a chosen file cannot be the desktop app's settings, or `null`. */
export function importFileProblem(bytes: number): string | null {
  if (bytes === 0) return 'That file is empty.'
  return bytes > MAX_IMPORT_BYTES ? 'That file is too big to be a config.json.' : null
}

export function importOutcomeText(result: ImportResult): string {
  const added = [
    result.views > 0 ? counted(result.views, 'View') : null,
    result.streams > 0 ? counted(result.streams, 'stream') : null,
    result.doorLinks > 0 ? counted(result.doorLinks, 'door link') : null,
  ].filter((part) => part !== null)
  const skipped =
    result.skipped === 0
      ? ''
      : ` ${String(result.skipped)} ${result.skipped === 1 ? 'was' : 'were'} already here.`
  if (added.length === 0) {
    return skipped === ''
      ? 'There are no Views, streams or door links in that file.'
      : `Nothing new to add.${skipped}`
  }
  const last = added.pop() ?? ''
  return `Added ${added.length === 0 ? last : `${added.join(', ')} and ${last}`}.${skipped}`
}

/**
 * The default View as the "This device" select's value: `''` ("The last one shown") for none, and for
 * one that is gone.
 */
export function defaultViewValue(
  views: readonly { readonly id: string }[],
  defaultViewId: string | null,
): string {
  return views.find((view) => view.id === defaultViewId)?.id ?? ''
}
