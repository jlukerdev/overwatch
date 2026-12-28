// F2.0.0-2: the server's own certificate authority, checked by three verifiers that did not make it:
// Node's X509Certificate, a real TLS handshake, and the openssl command where there is one.
import { execFileSync, spawnSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect, createServer } from 'node:tls'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openCertificates, type Certificates, type KeyAndCert } from '../../src/server/certificates'
import { createKeyCrypto } from '../../src/server/keyCrypto'
import { constraintsPermit, encodeNameConstraints } from '../../src/server/nameConstraints'
import { TEST_KEY, testLog, toPem } from './serverHarness'

const DAY = 24 * 60 * 60 * 1000
const HOSTS = ['overwatch.lan', '192.168.1.20', 'fd00::1'] as const
type Hosts = readonly [string, ...string[]]

let dataDir: string
let log: ReturnType<typeof testLog>
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'ow-tls-'))
  log = testLog()
})
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true })
})

const open = (hosts: Hosts = HOSTS, at = 0): Promise<Certificates> =>
  openCertificates({
    dataDir,
    hosts,
    crypto: createKeyCrypto(TEST_KEY),
    log,
    now: () => Date.now() + at,
  })
const leafOf = (certificates: Certificates): X509Certificate =>
  new X509Certificate(certificates.server().cert)
const caOf = (certificates: Certificates): X509Certificate =>
  new X509Certificate(certificates.authority().der)

/** `null` when a client that trusts only `ca` accepts the server as `name`, else its error code. */
async function handshake(pair: KeyAndCert, ca: string, name: string): Promise<string | null> {
  const server = createServer(pair, (socket) => socket.end())
  server.on('tlsClientError', () => undefined)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    return await new Promise((resolve) => {
      const socket = connect({
        host: '127.0.0.1',
        port: (server.address() as AddressInfo).port,
        ca,
        servername: name,
      })
      socket.on('secureConnect', () => {
        resolve(null)
        socket.destroy()
      })
      socket.on('error', (err: NodeJS.ErrnoException) => {
        // Node has no code of its own for a name constraint.
        resolve(err.code === undefined || err.code === 'UNSPECIFIED' ? err.message : err.code)
      })
    })
  } finally {
    server.close()
  }
}

describe('the certificates', () => {
  it('are a 10-year authority and a leaf of at most 397 days for every host', async () => {
    const certificates = await open()
    const ca = caOf(certificates)
    const leaf = leafOf(certificates)
    expect(ca.ca).toBe(true)
    expect(ca.verify(ca.publicKey)).toBe(true)
    expect((ca.validToDate.getTime() - Date.now()) / DAY).toBeGreaterThan(3640)
    expect(leaf.ca).toBe(false)
    expect(leaf.checkIssued(ca)).toBe(true)
    expect(leaf.verify(ca.publicKey)).toBe(true)
    expect(leaf.checkHost('overwatch.lan')).toBe('overwatch.lan')
    expect(leaf.checkIP('192.168.1.20')).toBeDefined()
    expect(leaf.checkIP('fd00::1')).toBeDefined()
    expect(leaf.keyUsage).toEqual(['1.3.6.1.5.5.7.3.1'])
    const days = (leaf.validToDate.getTime() - leaf.validFromDate.getTime()) / DAY
    expect(days).toBeLessThanOrEqual(397)
    expect(certificates.authority().fingerprint256).toBe(ca.fingerprint256)
  })

  it('pass a real handshake for our name only', async () => {
    const certificates = await open()
    const ca = toPem(certificates.authority().der)
    expect(await handshake(certificates.server(), ca, 'overwatch.lan')).toBeNull()
    expect(await handshake(certificates.server(), ca, 'other.lan')).toBe(
      'ERR_TLS_CERT_ALTNAME_INVALID',
    )
  })

  it.skipIf(spawnSync('openssl', ['version']).error !== undefined)(
    'satisfy openssl, with critical name constraints',
    async () => {
      const certificates = await open()
      const ca = join(dataDir, 'tls/ca.crt')
      const leaf = join(dataDir, 'tls/server.crt')
      const openssl = (...args: string[]): string =>
        execFileSync('openssl', args, { encoding: 'utf8' })
      expect(
        openssl('verify', '-x509_strict', '-purpose', 'sslserver', '-CAfile', ca, leaf),
      ).toMatch(/: OK/)
      const text = openssl('x509', '-in', ca, '-noout', '-text')
      expect(text).toMatch(/Name Constraints: critical/)
      expect(text).toMatch(/DNS:overwatch\.lan/)
      expect(text).toMatch(/IP:192\.168\.1\.20\/255\.255\.255\.255/)
      expect(certificates.server().key).toMatch(/BEGIN PRIVATE KEY/)
    },
  )

  it.each<[string, Hosts, Hosts]>([
    ['another name', ['overwatch.lan'], ['bank.example']],
    ['an address when it has none', ['overwatch.lan'], ['overwatch.lan', '10.0.0.1']],
    ['an IPv6 address when it has none', ['overwatch.lan'], ['overwatch.lan', 'fd00::9']],
    ['another address', ['10.0.0.1'], ['10.0.0.2']],
    ['a name when it has none', ['10.0.0.1'], ['bank.example', '10.0.0.1']],
  ])('a stolen authority cannot vouch for %s', async (_what, own, wanted) => {
    const {
      X509CertificateGenerator,
      SubjectAlternativeNameExtension,
      X509Certificate: Cert,
    } = await import('@peculiar/x509')
    const { createPrivateKey, webcrypto } = await import('node:crypto')
    const certificates = await open(own)
    const encrypted = await readFile(join(dataDir, 'tls/ca.key.enc'))
    const caKey = createPrivateKey(createKeyCrypto(TEST_KEY).decryptString(encrypted))
    const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }
    const keys = await webcrypto.subtle.generateKey(algorithm, true, ['sign', 'verify'])
    const forged = await X509CertificateGenerator.create({
      subject: 'CN=Forged',
      issuer: new Cert(certificates.authority().der).subjectName,
      publicKey: keys.publicKey,
      signingKey: await webcrypto.subtle.importKey(
        'pkcs8',
        caKey.export({ type: 'pkcs8', format: 'der' }),
        algorithm,
        false,
        ['sign'],
      ),
      signingAlgorithm: algorithm,
      extensions: [
        new SubjectAlternativeNameExtension(
          wanted.map((host) => ({ type: /^[\d.]+$|:/.test(host) ? 'ip' : 'dns', value: host })),
        ),
      ],
    })
    const der = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey))
    const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
      .export({ type: 'pkcs8', format: 'pem' })
      .toString()
    const pair = { cert: forged.toString('pem'), key }
    const ca = toPem(certificates.authority().der)
    expect(await handshake(pair, ca, 'bank.example')).toMatch(
      /^(permitted|excluded) subtree violation$/,
    )
  })
})

describe('renewal', () => {
  it('keeps everything while nothing is due, also over a restart', async () => {
    const first = await open()
    expect(await first.renew('settled')).toBe(false)
    const second = await open(HOSTS, 300 * DAY)
    expect(second.server()).toEqual(first.server())
    expect(second.authority().fingerprint256).toBe(first.authority().fingerprint256)
  })

  it('makes a new leaf under the same authority when under 30 days remain', async () => {
    let at = 0
    const certificates = await openCertificates({
      dataDir,
      hosts: HOSTS,
      crypto: createKeyCrypto(TEST_KEY),
      log,
      now: () => Date.now() + at,
    })
    const before = { ...certificates.server(), ca: certificates.authority().fingerprint256 }
    at = 370 * DAY
    expect(await certificates.renew('settled')).toBe(true)
    expect(certificates.server().cert).not.toBe(before.cert)
    expect(certificates.authority().fingerprint256).toBe(before.ca)
    expect(log.lines.join()).not.toMatch(/EVERY DEVICE/)
  })

  it('makes a new leaf when a host is dropped, and keeps the authority', async () => {
    const first = await open()
    const second = await open(['overwatch.lan'])
    expect(leafOf(second).checkIP('192.168.1.20')).toBeUndefined()
    expect(second.authority().fingerprint256).toBe(first.authority().fingerprint256)
  })

  it('makes a new authority for a host outside the old one, and says what that means', async () => {
    const first = await open()
    expect(log.lines.join()).not.toMatch(/EVERY DEVICE/)
    const second = await open(['overwatch.lan', '192.168.1.21'])
    expect(second.authority().fingerprint256).not.toBe(first.authority().fingerprint256)
    expect(leafOf(second).verify(caOf(second).publicKey)).toBe(true)
    expect(log.lines.join()).toMatch(/OVERWATCH_HOSTS.*EVERY DEVICE/)
  })

  it('replaces an authority that is about to expire, once the clock is known to be steady', async () => {
    const before = (await open()).authority().fingerprint256
    const second = await open(HOSTS, 3630 * DAY)
    expect(second.authority().fingerprint256).toBe(before)
    await second.renew('jumped')
    expect(second.authority().fingerprint256).toBe(before)
    expect(await second.renew('settled')).toBe(true)
    expect(second.authority().fingerprint256).not.toBe(before)
  })

  describe('with a clock that is wrong', () => {
    let at: number
    const openAt = (days: number): Promise<Certificates> => {
      at = days * DAY
      return openCertificates({
        dataDir,
        hosts: HOSTS,
        crypto: createKeyCrypto(TEST_KEY),
        log,
        now: () => Date.now() + at,
      })
    }
    const pair = (c: Certificates): string[] => [c.server().cert, c.authority().fingerprint256]
    const isValidNow = (cert: X509Certificate): boolean =>
      cert.validFromDate.getTime() <= Date.now() && cert.validToDate.getTime() > Date.now()

    it.each([-20, -300, -20_000])('keeps good ones while it is %i days behind', async (days) => {
      const good = pair(await openAt(0))
      const again = await openAt(days)
      expect(pair(again)).toEqual(good)
      expect(await again.renew('settled')).toBe(false)
      expect(log.lines.join()).toMatch(/Set the clock/)
      at = 0
      expect(await again.renew('jumped')).toBe(false)
      expect(pair(again)).toEqual(good)
    })

    it('keeps the authority while it is years ahead, and repairs the leaf after', async () => {
      const [, authority] = pair(await openAt(0))
      const ahead = await openAt(5000)
      expect(pair(ahead)[1]).toBe(authority)
      at = 0
      expect(await ahead.renew('jumped')).toBe(true)
      expect(pair(ahead)[1]).toBe(authority)
      expect(isValidNow(leafOf(ahead))).toBe(true)
    })

    it.each([100, -100_00])('replaces new ones made %i days off, when it jumps', async (days) => {
      const certificates = await openAt(days)
      at = 0
      expect(await certificates.renew('jumped')).toBe(true)
      expect(isValidNow(leafOf(certificates))).toBe(true)
      expect(isValidNow(caOf(certificates))).toBe(true)
      expect(leafOf(certificates).verify(caOf(certificates).publicKey)).toBe(true)
      expect(await certificates.renew('settled')).toBe(false)
    })

    it('replaces a leaf that an earlier run made while it was ahead', async () => {
      await openAt(0)
      await openAt(380)
      const now = await openAt(0)
      expect(isValidNow(leafOf(now))).toBe(false)
      expect(await now.renew('settled')).toBe(true)
      expect(isValidNow(leafOf(now))).toBe(true)
    })

    it('renews one at a time', async () => {
      const certificates = await openAt(100)
      at = 0
      const both = [certificates.renew('jumped'), certificates.renew('settled')]
      expect(await Promise.all(both)).toEqual([true, false])
    })
  })

  it('recovers from a leaf and key that do not belong together', async () => {
    const first = await open()
    await writeFile(
      join(dataDir, 'tls/server.key.enc'),
      createKeyCrypto(TEST_KEY).encryptString('not a key'),
    )
    const second = await open()
    expect(second.server().cert).not.toBe(first.server().cert)
    expect(second.authority().fingerprint256).toBe(first.authority().fingerprint256)
  })
})

it('no private key is on disk in the clear, and the files are private', async () => {
  await open()
  const dir = join(dataDir, 'tls')
  const names = await readdir(dir)
  expect(names.sort()).toEqual(['ca.crt', 'ca.key.enc', 'server.crt', 'server.key.enc'])
  for (const name of names) {
    expect((await readFile(join(dir, name))).includes('PRIVATE KEY')).toBe(false)
    if (process.platform !== 'win32') expect((await stat(join(dir, name))).mode & 0o77).toBe(0)
  }
})

describe('constraintsPermit', () => {
  it('reads back what encodeNameConstraints wrote', () => {
    const many = Array.from({ length: 30 }, (_, i) => `host-${String(i)}.example.lan`)
    expect(constraintsPermit(encodeNameConstraints(many), many)).toBe(true)
    const own = encodeNameConstraints(HOSTS)
    expect(constraintsPermit(own, [...HOSTS].reverse())).toBe(true)
    expect(constraintsPermit(own, ['ipad.overwatch.lan'])).toBe(true)
    expect(constraintsPermit(own, ['notoverwatch.lan'])).toBe(false)
    expect(constraintsPermit(own, ['192.168.1.21'])).toBe(false)
    expect(constraintsPermit(own, ['fd00::2'])).toBe(false)
    expect(constraintsPermit(own.subarray(0, own.length - 3), HOSTS)).toBe(false)
  })
})
