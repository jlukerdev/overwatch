// The names and addresses this server answers to (OVERWATCH_HOSTS), and the check that a request came
// from its own page. Without it, any website open in a browser on the LAN could send requests here with
// that device's session (cross-site), or point its own name at this address (DNS rebinding).
//
// Docker Desktop hides the client's address and compose maps the port, so neither is looked at: what
// counts is the *name* in `Host`, and that `Origin` is that same host over https.
import { isIP, isIPv4 } from 'node:net'

const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

/** The host as browsers spell it (lower case, shortest IPv6, no brackets), or `null` if it is not one. */
export function normalizeHost(value: string): string | null {
  const text = value.trim().toLowerCase()
  const bare = text.startsWith('[') && text.endsWith(']') ? text.slice(1, -1) : text
  if (isIPv4(bare)) return bare
  if (isIP(bare) === 6) {
    try {
      return new URL(`https://[${bare}]`).hostname.slice(1, -1)
    } catch {
      return null // A zone (`fe80::1%en0`) means nothing to another device.
    }
  }
  const labels = text.split('.')
  if (text.length > 253 || !labels.every((label) => DNS_LABEL.test(label))) return null
  // `192.168.1` or `10.0.0.256`: a mistyped address, not a name.
  return /^\d+$/.test(labels.at(-1) ?? '') ? null : text
}

/** What a user opens, for a sentence that tells them so. `port` is the published one. */
export function hostUrl(host: string, port: number): string {
  const name = isIP(host) === 6 ? `[${host}]` : host
  return port === 443 ? `https://${name}` : `https://${name}:${String(port)}`
}

/** The 16 or 4 bytes of a normalized address. */
export function ipBytes(address: string): Uint8Array {
  if (isIPv4(address)) return Uint8Array.from(address.split('.').map(Number))
  const [head = '', tail] = address.split('::')
  const groups = (text: string): number[] =>
    text === '' ? [] : text.split(':').map((group) => parseInt(group, 16))
  const left = groups(head)
  const right = tail === undefined ? [] : groups(tail)
  const zeros = new Array<number>(8 - left.length - right.length).fill(0)
  return Uint8Array.from(
    [...left, ...zeros, ...right].flatMap((group) => [group >> 8, group & 255]),
  )
}

const HOST_HEADER = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/

/** True only for a request made by a page of this server, opened by one of its configured names. */
export function isOwnOrigin(
  headers: { readonly host?: string | undefined; readonly origin?: string | undefined },
  hosts: readonly string[],
): boolean {
  const host = headers.host?.toLowerCase()
  const origin = headers.origin?.toLowerCase()
  if (host === undefined || origin === undefined) return false
  const name = HOST_HEADER.exec(host)?.[1]
  if (name === undefined || origin !== `https://${host}`) return false
  const normalized = normalizeHost(name)
  return normalized !== null && hosts.includes(normalized)
}
