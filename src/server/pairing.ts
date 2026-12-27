// Pairing codes (DEV-1): the only way in, so what they open has to be hard to guess and short-lived.
// A code works once and for 10 minutes. Ten wrong ones within 10 minutes, from anyone, close pairing
// until they are that old: Docker hides who is asking, so the limit is for the whole server.
//
// Codes are compared as hashes, in constant time. Those made by an Editor (and the first setup code)
// live in memory. The `setup-code` command is another process, so it leaves its code's hash in
// `<data>/setup-code.json`, which only someone with access to the host can write.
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

const isLive = (expiresAt: number, now: number): boolean =>
  // Also not from the far future: a clock set back must not make a code last for days.
  expiresAt > now && expiresAt <= now + CODE_LIFETIME_MS

export type Redeemed =
  | { readonly ok: true; readonly role: DeviceRole }
  | { readonly ok: false; readonly locked: boolean }

export interface Pairing {
  createCode(role: DeviceRole): PairingCode
  /** Uses up a normalized code. */
  redeem(code: string): Promise<Redeemed>
}

export interface PairingOptions {
  readonly dataDir: string
  readonly log: ServerLog
  readonly now?: () => number
}

export function createPairing(options: PairingOptions): Pairing {
  const now = options.now ?? Date.now
  let open: { hash: Buffer; role: DeviceRole; expiresAt: number }[] = []
  /** When each recent attempt was made that has not (yet) turned out right. */
  let attempts: number[] = []
  /** One at a time: two overlapping deletes of one file can both succeed (seen on macOS). */
  let claiming: Promise<boolean> = Promise.resolve(false)

  return {
    createCode(role) {
      const code = newCode()
      const expiresAt = now() + CODE_LIFETIME_MS
      open = [
        ...open.filter((c) => isLive(c.expiresAt, now())),
        { hash: sha256(code), role, expiresAt },
      ]
      open = open.slice(-MAX_OPEN_CODES)
      return { code: formatPairingCode(code), role, expiresAt }
    },
    async redeem(code) {
      const at = now()
      attempts = attempts.filter((time) => Math.abs(at - time) < ATTEMPT_WINDOW_MS)
      if (attempts.length >= MAX_FAILED_ATTEMPTS) return { ok: false, locked: true }
      // Counted before anything is awaited, so a burst of requests cannot slip under the limit.
      attempts.push(at)
      if (attempts.length === MAX_FAILED_ATTEMPTS) {
        options.log.warn('[pairing] many pairing attempts; one more wrong code closes pairing')
      }
      const succeed = (role: DeviceRole): Redeemed => {
        attempts.splice(attempts.indexOf(at), 1)
        return { ok: true, role }
      }

      const hash = sha256(code)
      open = open.filter((c) => isLive(c.expiresAt, at))
      const match = open.find((c) => timingSafeEqual(c.hash, hash))
      if (match !== undefined) {
        open = open.filter((c) => c !== match)
        return succeed(match.role)
      }
      claiming = claiming.then(() => claimSetupCode(options.dataDir, hash, at))
      if (await claiming) return succeed('editor')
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
  return { code: formatPairingCode(code), role: 'editor', expiresAt }
}

async function claimSetupCode(dataDir: string, hash: Buffer, now: number): Promise<boolean> {
  const path = join(dataDir, SETUP_CODE_FILE_NAME)
  try {
    const stored = SetupCodeSchema.parse(JSON.parse(await readFile(path, 'utf8')))
    if (!isLive(stored.expiresAt, now)) return false
    if (!timingSafeEqual(Buffer.from(stored.hash, 'hex'), hash)) return false
    // Before it is accepted: a code that cannot be used up must not be accepted twice.
    await unlink(path)
    return true
  } catch {
    return false // No file, not ours, or it could not be used up.
  }
}
