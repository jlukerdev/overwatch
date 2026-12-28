// JSON that keeps `Uint8Array` (a camera snapshot's bytes, `SnapshotResultSchema`), for the server's HTTP
// and WebSocket bodies. Electron's IPC clones bytes by itself; JSON would turn them into an object.
// `atob` / `btoa` exist in every browser and in Node, so both ends use this one file.
const BYTES_KEY = '$bytes'

function toBase64(bytes: Uint8Array): string {
  // In chunks: spreading a 1 MB image into one call overflows the stack.
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** An `undefined` field is left out, as in plain JSON. */
export function wireStringify(value: unknown): string {
  // `this` holds the original: a Node Buffer has a `toJSON` that runs before the replacer sees it.
  return JSON.stringify(value, function (this: unknown, key: string, current: unknown): unknown {
    const original = (this as Record<string, unknown>)[key]
    return original instanceof Uint8Array ? { [BYTES_KEY]: toBase64(original) } : current
  })
}

/** Throws a `SyntaxError` on text that is not JSON. A lookalike that is not base64 stays an object. */
export function wireParse(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown): unknown => {
    if (typeof value !== 'object' || value === null) return value
    const entries = Object.entries(value)
    const [only] = entries
    if (entries.length !== 1 || only?.[0] !== BYTES_KEY || typeof only[1] !== 'string') return value
    try {
      return fromBase64(only[1])
    } catch {
      return value
    }
  })
}
