// The words and small rules of Settings' Devices card (DEV-1/2), pure so they are tested.
import type { Device, DeviceRole } from '@shared/server'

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

/** The server keeps at least one Editor, so the last one's role and removal are not offered. */
export function isLastEditor(devices: readonly Device[], device: Device): boolean {
  return device.role === 'editor' && devices.filter((other) => other.role === 'editor').length === 1
}

/** Whole minutes left on a code, rounded up; `null` once it has expired. */
export function codeExpiryText(expiresAt: number, nowMs: number): string | null {
  const left = expiresAt - nowMs
  if (left <= 0) return null
  const minutes = Math.ceil(left / MINUTE)
  return `Works once, for the next ${minutes === 1 ? 'minute' : `${String(minutes)} minutes`}.`
}

/** The device that used a code: one that was not in the list when the code was made. */
export function newlyPaired(
  before: ReadonlySet<string>,
  devices: readonly Device[],
  role: DeviceRole,
): Device | null {
  return devices.find((device) => !before.has(device.id) && device.role === role) ?? null
}
