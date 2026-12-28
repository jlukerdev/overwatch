// HTTPS for a server on a LAN, where no public authority will vouch for the name: the server is its
// own authority. Devices trust `ca.crt` once; the short-lived server certificate under it then renews
// by itself. Files in <data>/tls: certificates as PEM, private keys encrypted with the server's key.
//
// The authority lasts 10 years and can only certify the configured hosts (./nameConstraints.ts). It
// is replaced only when it has to be, because every device must then be told to trust the new one.
//
// The server's own clock may be wrong, above all just after a Raspberry Pi was switched on. A date
// that looks wrong can then be the clock's fault, so `ClockState` says how far the clock is believed.
import './reflectMetadata'
import { createPrivateKey, webcrypto, X509Certificate } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { join } from 'node:path'
import * as x509 from '@peculiar/x509'
import { errorCode, writeFileAtomic } from '../core/fs/atomic'
import type { CryptoPort } from '../core/secrets/secrets'
import type { ServerLog } from './log'
import { constraintsPermit, encodeNameConstraints, NAME_CONSTRAINTS_OID } from './nameConstraints'
import { StartupError } from './startupError'

const DAY_MS = 24 * 60 * 60 * 1000
const CA_DAYS = 3650
/** The whole validity, backdating included. Browsers limit it. */
export const LEAF_DAYS = 397
export const RENEW_BEFORE_DAYS = 30
/** `notBefore` is a day back: a Raspberry Pi or an iPad may have a clock that is a little off. */
const BACKDATE_DAYS = 1

const ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' } as const

const TLS_DIR = 'tls'
const CA_CERT = 'ca.crt'
const CA_KEY = 'ca.key.enc'
const LEAF_CERT = 'server.crt'
const LEAF_KEY = 'server.key.enc'

/** The files that only the server's key opens, for the check at start (`assertKeyOpens`). */
export function encryptedTlsFiles(dataDir: string): string[] {
  return [join(dataDir, TLS_DIR, CA_KEY), join(dataDir, TLS_DIR, LEAF_KEY)]
}

export function caCertificatePath(dataDir: string): string {
  return join(dataDir, TLS_DIR, CA_CERT)
}

/** PEM, as `tls.createSecureContext` takes it. */
export interface KeyAndCert {
  readonly key: string
  readonly cert: string
}

export interface Certificates {
  /** The server's certificate and key as of now. */
  server(): KeyAndCert
  /** The authority's certificate, for `GET /ca.crt` (DER) and the log. Public. */
  authority(): { readonly der: Buffer; readonly fingerprint256: string }
  /** Renews what is due. True when `server()` changed. Calls run one at a time. */
  renew(clock: ClockState): Promise<boolean>
}

/**
 * `start`: not known to be right. `jumped`: just changed, most likely corrected. `settled`: steady for
 * a while, so as right as it will get.
 */
export type ClockState = 'start' | 'jumped' | 'settled'

export interface CertificatesOptions {
  readonly dataDir: string
  readonly hosts: readonly [string, ...string[]]
  readonly crypto: CryptoPort
  readonly log: ServerLog
  readonly now?: () => number
}

interface Loaded extends KeyAndCert {
  readonly x509: X509Certificate
}

export async function openCertificates(options: CertificatesOptions): Promise<Certificates> {
  const { hosts, crypto, log } = options
  const now = options.now ?? Date.now
  const dir = join(options.dataDir, TLS_DIR)

  async function readIfPresent(name: string): Promise<Buffer | null> {
    try {
      return await readFile(join(dir, name))
    } catch (err) {
      const code = errorCode(err)
      if (code === 'ENOENT') return null
      throw new StartupError(`${join(dir, name)} could not be read (error ${code ?? 'unknown'}).`)
    }
  }

  /** `null` when there is no usable pair: a file missing, or left over from an interrupted write. */
  async function load(certName: string, keyName: string): Promise<Loaded | null> {
    const cert = await readIfPresent(certName)
    const encryptedKey = await readIfPresent(keyName)
    if (cert === null || encryptedKey === null) return null
    try {
      const parsed = new X509Certificate(cert)
      const key = crypto.decryptString(encryptedKey)
      if (!parsed.checkPrivateKey(createPrivateKey(key))) return null
      return { x509: parsed, cert: cert.toString('utf8'), key }
    } catch {
      return null
    }
  }

  async function save(certName: string, keyName: string, pair: KeyAndCert): Promise<Loaded> {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    // Key first: an interruption leaves a pair that does not match, which `load` recognises.
    await writeFileAtomic(join(dir, keyName), crypto.encryptString(pair.key), 0o600)
    await writeFileAtomic(join(dir, certName), pair.cert, 0o600)
    return { ...pair, x509: new X509Certificate(pair.cert) }
  }

  const daysLeft = (cert: X509Certificate): number => (cert.validToDate.getTime() - now()) / DAY_MS

  const startsLater = (cert: X509Certificate): boolean => cert.validFromDate.getTime() > now()

  function authorityProblem(ca: Loaded, clock: ClockState): string | null {
    // One made in this run can be judged at once: only the clock can have moved since. An older one
    // waits for a steady clock, because replacing it for nothing cuts off every device.
    const isNew = ca === madeNow
    if (isNew && startsLater(ca.x509)) return 'the clock was wrong when the old one was made'
    if ((isNew || clock === 'settled') && daysLeft(ca.x509) < RENEW_BEFORE_DAYS) {
      return 'the old one expires soon'
    }
    const constraints = new x509.X509Certificate(ca.cert).getExtension(NAME_CONSTRAINTS_OID)
    if (constraints === null) return 'the old one is not limited to this server'
    if (!constraintsPermit(new Uint8Array(constraints.value), hosts)) {
      return 'OVERWATCH_HOSTS has a name or address that the old one does not cover'
    }
    return null
  }

  async function createAuthority(): Promise<Loaded> {
    const keys = await webcrypto.subtle.generateKey(ALGORITHM, true, ['sign', 'verify'])
    const cert = await x509.X509CertificateGenerator.createSelfSigned({
      // The main host tells two sites apart in an iPad's list of certificates.
      name: [{ CN: [`OverWatch Server CA (${hosts[0]})`] }],
      keys,
      notBefore: new Date(now() - BACKDATE_DAYS * DAY_MS),
      notAfter: new Date(now() + (CA_DAYS - BACKDATE_DAYS) * DAY_MS),
      signingAlgorithm: ALGORITHM,
      extensions: [
        new x509.BasicConstraintsExtension(true, 0, true),
        new x509.KeyUsagesExtension(
          x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign,
          true,
        ),
        new x509.Extension(NAME_CONSTRAINTS_OID, true, encodeNameConstraints(hosts)),
        await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
      ],
    })
    return save(CA_CERT, CA_KEY, { cert: `${cert.toString('pem')}\n`, key: await toPem(keys) })
  }

  function leafIsGood(leaf: Loaded, ca: Loaded, clock: ClockState): boolean {
    const names = new x509.X509Certificate(leaf.cert).getExtension(
      x509.SubjectAlternativeNameExtension,
    )
    return (
      daysLeft(leaf.x509) >= RENEW_BEFORE_DAYS &&
      // Not yet valid: either it was made while the clock was ahead, or the clock is behind now and it
      // is fine. At start there is no telling. With an authority that is not valid yet either, the
      // clock is the suspect, and a new leaf would help nobody.
      (clock === 'start' || !startsLater(leaf.x509) || startsLater(ca.x509)) &&
      leaf.x509.checkIssued(ca.x509) &&
      leaf.x509.verify(ca.x509.publicKey) &&
      names?.names.items.length === hosts.length &&
      hosts.every(
        (host) => (isIP(host) === 0 ? leaf.x509.checkHost(host) : leaf.x509.checkIP(host)) != null,
      )
    )
  }

  async function createLeaf(ca: Loaded): Promise<Loaded> {
    const keys = await webcrypto.subtle.generateKey(ALGORITHM, true, ['sign', 'verify'])
    const issuer = new x509.X509Certificate(ca.cert)
    const notAfter = Math.min(
      now() + (LEAF_DAYS - BACKDATE_DAYS) * DAY_MS,
      ca.x509.validToDate.getTime(),
    )
    const cert = await x509.X509CertificateGenerator.create({
      subject: [{ CN: ['OverWatch Server'] }],
      issuer: issuer.subjectName,
      publicKey: keys.publicKey,
      signingKey: await webcrypto.subtle.importKey(
        'pkcs8',
        createPrivateKey(ca.key).export({ type: 'pkcs8', format: 'der' }),
        ALGORITHM,
        false,
        ['sign'],
      ),
      signingAlgorithm: ALGORITHM,
      // The second one only counts under an expired authority that is not replaced yet.
      notBefore: new Date(Math.min(now() - BACKDATE_DAYS * DAY_MS, notAfter - DAY_MS)),
      notAfter: new Date(notAfter),
      extensions: [
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
        new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
        new x509.SubjectAlternativeNameExtension(
          hosts.map((host) => ({ type: isIP(host) === 0 ? 'dns' : 'ip', value: host })),
        ),
        await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
        await x509.AuthorityKeyIdentifierExtension.create(issuer.publicKey),
      ],
    })
    return save(LEAF_CERT, LEAF_KEY, { cert: `${cert.toString('pem')}\n`, key: await toPem(keys) })
  }

  let authority = await load(CA_CERT, CA_KEY)
  let server = await load(LEAF_CERT, LEAF_KEY)
  const hadAuthority = (await readIfPresent(CA_CERT)) !== null
  /** The authority, when this run created it. */
  let madeNow: Loaded | null = null

  async function ensure(
    clock: ClockState,
  ): Promise<{ ca: Loaded; leaf: Loaded; changed: boolean }> {
    let ca = authority
    const problem = ca === null ? 'the old one could not be used' : authorityProblem(ca, clock)
    if (ca === null || problem !== null) {
      const replaced = ca !== null || hadAuthority
      ca = await createAuthority()
      authority = ca
      madeNow = ca
      if (replaced) {
        log.warn(
          `[tls] A new certificate authority was created, because ${problem ?? 'it was due'}. ` +
            'EVERY DEVICE must install and trust the new certificate from /ca.crt before it can ' +
            'open OverWatch again.',
        )
      } else {
        log.info("[tls] created this server's certificate authority")
      }
    }
    if (clock === 'settled' && startsLater(ca.x509)) {
      log.warn(
        `[tls] The certificate authority is not valid before ${ca.x509.validFromDate.toISOString()} ` +
          "by this computer's clock. Set the clock. If the clock is right, stop OverWatch Server, " +
          `delete ${dir} and start it again; every device must then trust the new certificate.`,
      )
    }
    if (server !== null && leafIsGood(server, ca, clock))
      return { ca, leaf: server, changed: false }
    const leaf = await createLeaf(ca)
    server = leaf
    log.info(`[tls] new server certificate, valid until ${leaf.x509.validToDate.toISOString()}`)
    return { ca, leaf, changed: true }
  }

  let current = await ensure('start')
  let queue: Promise<unknown> = Promise.resolve()

  return {
    server: () => ({ key: current.leaf.key, cert: current.leaf.cert }),
    authority: () => ({
      der: current.ca.x509.raw,
      fingerprint256: current.ca.x509.fingerprint256,
    }),
    renew(clock) {
      const run = queue.then(async () => {
        current = await ensure(clock)
        return current.changed
      })
      queue = run.catch(() => undefined)
      return run
    },
  }
}

async function toPem(keys: webcrypto.CryptoKeyPair): Promise<string> {
  const pkcs8 = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey))
  return createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' })
    .export({ type: 'pkcs8', format: 'pem' })
    .toString()
}
