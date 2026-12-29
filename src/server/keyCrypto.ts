// The server's `CryptoPort` (CON-2): a container has no OS keystore, so the key is a file the host
// supplies (a Docker secret, outside the data volume). It protects secrets.bin and the certificates'
// private keys, so a copied volume gives neither away.
//
// Blob: magic + format version (5 bytes, authenticated) | IV (12, random) | tag (16) | ciphertext.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { errorCode } from '../core/fs/atomic'
import type { CryptoPort } from '../core/secrets/secrets'
import { StartupError } from './startupError'

export const MIN_KEY_LENGTH = 32

const HEADER = Buffer.from('OWSV\x01', 'latin1')
const IV_BYTES = 12
const TAG_BYTES = 16

/** The key file's text, trimmed. */
export async function readKeyFile(path: string): Promise<string> {
  let text: string
  try {
    text = (await readFile(path, 'utf8')).trim()
  } catch (err) {
    const code = errorCode(err)
    if (code === 'EACCES' || code === 'EPERM') {
      const uid = String(process.getuid?.() ?? 1000)
      throw new StartupError(
        `The encryption key ${path} may not be read by OverWatch Server, which runs as user ${uid}. ` +
          `On Linux, give it the key file on the host: sudo chown ${uid} <key file>`,
      )
    }
    const why = code === 'ENOENT' ? 'there is no such file' : `error ${code ?? 'unknown'}`
    throw new StartupError(
      `The encryption key could not be read from ${path} (${why}). ` +
        'OverWatch Server does not start without its key. Check OVERWATCH_KEY_FILE.',
    )
  }
  if (text.length < MIN_KEY_LENGTH) {
    throw new StartupError(
      `The encryption key in ${path} is too short: it needs at least ${String(MIN_KEY_LENGTH)} ` +
        'characters. Make one with the key command in ' +
        'https://github.com/jlukerdev/overwatch/blob/main/docs/SERVER.md',
    )
  }
  return text
}

/** Errors never hold the key, the plaintext or a cause. */
export function createKeyCrypto(keyText: string): CryptoPort {
  const key = Buffer.from(
    hkdfSync('sha256', Buffer.from(keyText, 'utf8'), 'overwatch-server', 'data encryption v1', 32),
  )
  return {
    isEncryptionAvailable: () => true,
    encryptString(plainText) {
      const iv = randomBytes(IV_BYTES)
      const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES })
      cipher.setAAD(HEADER)
      const body = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()])
      return Buffer.concat([HEADER, iv, cipher.getAuthTag(), body])
    },
    decryptString(encrypted) {
      const blob = Buffer.from(encrypted)
      const ivEnd = HEADER.length + IV_BYTES
      const tagEnd = ivEnd + TAG_BYTES
      if (blob.length < tagEnd || !blob.subarray(0, HEADER.length).equals(HEADER)) {
        throw new Error('not a file encrypted by OverWatch Server')
      }
      const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(HEADER.length, ivEnd), {
        authTagLength: TAG_BYTES,
      })
      decipher.setAAD(HEADER)
      decipher.setAuthTag(blob.subarray(ivEnd, tagEnd))
      const body = Buffer.concat([decipher.update(blob.subarray(tagEnd)), decipher.final()])
      return body.toString('utf8')
    },
  }
}

/**
 * Refuses a key that does not open what is already stored. Run before anything can write: the secrets
 * store treats an unreadable file as empty and would replace it on the next save, which is right for a
 * lost OS keystore but here only means that the wrong key file was mounted.
 */
export async function assertKeyOpens(crypto: CryptoPort, paths: readonly string[]): Promise<void> {
  for (const path of paths) {
    let blob: Buffer
    try {
      blob = await readFile(path)
    } catch (err) {
      const code = errorCode(err)
      if (code === 'ENOENT') continue
      throw new StartupError(`${path} could not be read (error ${code ?? 'unknown'}).`)
    }
    if (blob.length === 0) continue
    try {
      crypto.decryptString(blob)
    } catch {
      throw new StartupError(
        `${path} cannot be opened with this encryption key, so OverWatch Server did not start and ` +
          'changed nothing. Put back the key that was used before, or remove the file to start over.',
      )
    }
  }
}
