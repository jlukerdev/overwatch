// Pairing codes (DEV-1): the only way in, so what they open has to be hard to guess and short-lived.
// A code works once and for 10 minutes. Ten wrong ones within 10 minutes, from anyone, close pairing
// until they are that old: Docker hides who is asking, so the limit is for the whole server.
//
// Codes are compared as hashes, in constant time. Those made by an Editor (and the first setup code)
// live in memory. The `setup-code` command is another process, so it leaves its code's hash in
// `<data>/setup-code.json`, which only someone with access to the host can write.
//
// A code is for a new device in some role, or for one known device that is to be paired again.
//
// The times in memory are on a clock that cannot be set: the first setup code is printed while a
// Raspberry Pi may still be waiting for the right date, and must work before and after. Only the file
// needs the wall clock, the one thing two processes share.
import { createHash, randomInt, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import {
  formatPairingCode,
  PAIRING_CODE_ALPHABET,
  PAIRING_CODE_LENGTH,
  type DeviceRole,
  type PairingCode,
} from '@shared/server'
import { z } from 'zod'
import { writeFileAtomic } from '../core/fs/atomic'
import type { ServerLog } from './log'

export const CODE_LIFETIME_MS = 10 * 60 * 1000
export const MAX_FAILED_ATTEMPTS = 10
export const ATTEMPT_WINDOW_MS = 10 * 60 * 1000
/** Codes waiting to be used. Making more drops the oldest. */
const MAX_OPEN_CODES = 20

export const SETUP_CODE_FILE_NAME = 'setup-code.json'

const SetupCodeSchema = z.object({
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  expiresAt: z.number(),
})

const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest()

function newCode(): string {
  let code = ''
  for (let i = 0; i < PAIRING_CODE_LENGTH; i += 1) {
    code += PAIRING_CODE_ALPHABET.charAt(randomInt(PAIRING_CODE_ALPHABET.length))
  }
  return code
}

/** What a code opens. */
export type CodeFor = { readonly role: DeviceRole } | { readonly deviceId: string }

export type Redeemed =
  { readonly ok: true; readonly for: CodeFor } | { readonly ok: false; readonly locked: boolean }

export interface Pairing {
  /** `role` is what the device will be: for a known one, what it is now. */
  createCode(role: DeviceRole, deviceId?: string): PairingCode
  /** The open codes for this device no longer work. */
  cancelFor(deviceId: string): void
  /** Uses up a normalized code. */
  redeem(code: string): Promise<Redeemed>
}

export interface PairingOptions {
  readonly dataDir: string
  readonly log: ServerLog
  /** The wall clock. */
  readonly now?: () => number
  /** Milliseconds from any start, never set back or forward. */
  readonly elapsed?: () => number
}

export function createPairing(options: PairingOptions): Pairing {
  const now = options.now ?? Date.now
  const elapsed = options.elapsed ?? (() => performance.now())
  let open: { hash: Buffer; for: CodeFor; until: number }[] = []
  /** When each recent attempt was made that has not (yet) turned out right. */
  let attempts: number[] = []
  /** One at a time: two overlapping deletes of one file can both succeed (seen on macOS). */
  let claiming: Promise<boolean> = Promise.resolve(false)

  return {
    createCode(role, deviceId) {
      const code = newCode()
      open = [
        ...open.filter((c) => c.until > elapsed()),
        {
          hash: sha256(code),
          for: deviceId === undefined ? { role } : { deviceId },
          until: elapsed() + CODE_LIFETIME_MS,
        },
      ]
      open = open.slice(-MAX_OPEN_CODES)
      return { code: formatPairingCode(code), role, expiresInMs: CODE_LIFETIME_MS }
    },
    cancelFor(deviceId) {
      open = open.filter((c) => !('deviceId' in c.for && c.for.deviceId === deviceId))
    },
    async redeem(code) {
      const at = elapsed()
      attempts = attempts.filter((time) => at - time < ATTEMPT_WINDOW_MS)
      if (attempts.length >= MAX_FAILED_ATTEMPTS) return { ok: false, locked: true }
      // Counted before anything is awaited, so a burst of requests cannot slip under the limit.
      attempts.push(at)
      if (attempts.length === MAX_FAILED_ATTEMPTS) {
        options.log.warn('[pairing] many pairing attempts; one more wrong code closes pairing')
      }
      const succeed = (what: CodeFor): Redeemed => {
        attempts.splice(attempts.indexOf(at), 1)
        return { ok: true, for: what }
      }

      const hash = sha256(code)
      open = open.filter((c) => c.until > at)
      const match = open.find((c) => timingSafeEqual(c.hash, hash))
      if (match !== undefined) {
        open = open.filter((c) => c !== match)
        return succeed(match.for)
      }
      claiming = claiming.then(() => claimSetupCode(options.dataDir, hash, now()))
      if (await claiming) return succeed({ role: 'editor' })
      return { ok: false, locked: false }
    },
  }
}

/** For the `setup-code` command: replaces any earlier setup code of this kind. */
export async function writeSetupCode(dataDir: string, now = Date.now()): Promise<PairingCode> {
  const code = newCode()
  const expiresAt = now + CODE_LIFETIME_MS
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const text = JSON.stringify({ hash: sha256(code).toString('hex'), expiresAt })
  await writeFileAtomic(join(dataDir, SETUP_CODE_FILE_NAME), text, 0o600)
  return { code: formatPairingCode(code), role: 'editor', expiresInMs: CODE_LIFETIME_MS }
}

async function claimSetupCode(dataDir: string, hash: Buffer, now: number): Promise<boolean> {
  const path = join(dataDir, SETUP_CODE_FILE_NAME)
  try {
    const stored = SetupCodeSchema.parse(JSON.parse(await readFile(path, 'utf8')))
    // Also not from the far future: a clock set back must not make a code last for days.
    if (stored.expiresAt <= now || stored.expiresAt > now + CODE_LIFETIME_MS) return false
    if (!timingSafeEqual(Buffer.from(stored.hash, 'hex'), hash)) return false
    // Before it is accepted: a code that cannot be used up must not be accepted twice.
    await unlink(path)
    return true
  } catch {
    return false // No file, not ours, or it could not be used up.
  }
}
