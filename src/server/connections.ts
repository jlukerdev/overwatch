/**
 * The open sockets of each device, so that revoking one ends them at once: a socket is checked when it
 * opens, never again after that.
 */
export interface Connections {
  /** `end` must close the socket and not throw. Returns the undo, for a socket that closed itself. */
  add(deviceId: string, end: () => void): () => void
  endDevice(deviceId: string): void
  endAll(): void
}

export function createConnections(): Connections {
  const byDevice = new Map<string, Set<() => void>>()

  function endDevice(deviceId: string): void {
    const ends = byDevice.get(deviceId)
    byDevice.delete(deviceId)
    for (const end of ends ?? []) end()
  }

  return {
    add(deviceId, end) {
      const ends = byDevice.get(deviceId) ?? new Set()
      ends.add(end)
      byDevice.set(deviceId, ends)
      return () => {
        ends.delete(end)
        if (ends.size === 0 && byDevice.get(deviceId) === ends) byDevice.delete(deviceId)
      }
    },
    endDevice,
    endAll() {
      for (const deviceId of [...byDevice.keys()]) endDevice(deviceId)
    },
  }
}
