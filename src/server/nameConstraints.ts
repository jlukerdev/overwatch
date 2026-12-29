// The X.509 name constraints extension (RFC 5280 §4.2.1.10) of the server's own certificate authority:
// each iPad trusts that authority, so it must be useless for any site but this one, even if its key
// is stolen. @peculiar/x509 has no class for this extension, hence the few lines of DER.
//
// A constraint covers only the *kinds* of name it mentions. So a kind that is not used is closed too:
// all addresses are excluded when there is none, and only the reserved name `invalid` (RFC 2606) is
// permitted when there is no DNS name.
import { isIP } from 'node:net'
import { ipBytes } from './hosts'

export const NAME_CONSTRAINTS_OID = '2.5.29.30'

const SEQUENCE = 0x30
const PERMITTED = 0xa0
const EXCLUDED = 0xa1
const DNS_NAME = 0x82
const IP_ADDRESS = 0x87

function der(tag: number, ...parts: readonly Uint8Array[]): Buffer {
  const body = Buffer.concat(parts)
  const length =
    body.length < 0x80
      ? [body.length]
      : body.length < 0x100
        ? [0x81, body.length]
        : [0x82, body.length >> 8, body.length & 0xff]
  return Buffer.concat([Buffer.from([tag, ...length]), body])
}

function addressAndMask(address: Uint8Array): Buffer {
  return Buffer.concat([address, Buffer.alloc(address.length, 0xff)])
}

export function encodeNameConstraints(hosts: readonly string[]): Buffer {
  const names = hosts.filter((host) => isIP(host) === 0)
  const addresses = hosts.filter((host) => isIP(host) !== 0)
  const dns = (name: string): Buffer => der(SEQUENCE, der(DNS_NAME, Buffer.from(name, 'ascii')))
  const ip = (bytes: Uint8Array): Buffer => der(SEQUENCE, der(IP_ADDRESS, bytes))
  const permitted = [
    ...(names.length === 0 ? ['invalid'] : names).map(dns),
    ...addresses.map((address) => ip(addressAndMask(ipBytes(address)))),
  ]
  const excluded = addresses.length === 0 ? [ip(Buffer.alloc(8)), ip(Buffer.alloc(32))] : []
  return der(
    SEQUENCE,
    der(PERMITTED, ...permitted),
    ...(excluded.length === 0 ? [] : [der(EXCLUDED, ...excluded)]),
  )
}

interface Element {
  readonly tag: number
  readonly body: Uint8Array
}

/** The elements directly inside a DER value. Throws on anything malformed. */
function children(value: Uint8Array): Element[] {
  const out: Element[] = []
  let at = 0
  while (at < value.length) {
    const tag = value[at] ?? 0
    let length = value[at + 1] ?? 0xff
    at += 2
    if (length >= 0x80) {
      const count = length & 0x7f
      if (count < 1 || count > 2) throw new Error('bad DER length')
      length = 0
      for (let i = 0; i < count; i += 1) length = (length << 8) | (value[at + i] ?? 0)
      at += count
    }
    if (at + length > value.length) throw new Error('bad DER length')
    out.push({ tag, body: value.subarray(at, at + length) })
    at += length
  }
  return out
}

/** Whether an authority with this extension may certify every one of `hosts`. */
export function constraintsPermit(extension: Uint8Array, hosts: readonly string[]): boolean {
  let permitted: Element[]
  try {
    permitted = children(extension)
      .flatMap((outer) => children(outer.body))
      .filter((part) => part.tag === PERMITTED)
      .flatMap((part) => children(part.body))
      .flatMap((subtree) => children(subtree.body))
  } catch {
    return false
  }
  return hosts.every((host) => {
    if (isIP(host) !== 0) {
      const wanted = addressAndMask(ipBytes(host))
      return permitted.some(({ tag, body }) => tag === IP_ADDRESS && wanted.equals(body))
    }
    return permitted.some(({ tag, body }) => {
      const name = Buffer.from(body).toString('ascii')
      // A permitted DNS name includes the names below it.
      return tag === DNS_NAME && (host === name || host.endsWith(`.${name}`))
    })
  })
}
