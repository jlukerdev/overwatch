// DEV-1/2: what this device may change. In the desktop app there is no server, so everything. In a
// browser on an OverWatch Server it depends on the role the device was paired with. The server
// enforces the roles; this only keeps the screens from offering what it would refuse.
//
// Doors come to the server in F2.0.0-5; until then `doorsAvailable` hides them there.
//
// Plain functions, not hooks: a page whose role changes is loaded again (src/web/transport.ts).
import type { ViewProtectServerApi } from '@shared/server'

/** The server's device API, or `null` in the desktop app. */
export function serverApi(): ViewProtectServerApi | null {
  // The pure rules that ask are tested in Node, where there is no window.
  return typeof window === 'undefined' ? null : (window.viewProtectServer ?? null)
}

/** Whether this device may change Views, cameras and settings. */
export function canEdit(): boolean {
  const server = serverApi()
  return server === null || server.role === 'editor'
}

/** Whether this host has door controls at all: the Doors screen, the cells' unlock, the watching. */
export function doorsAvailable(): boolean {
  return serverApi() === null
}
