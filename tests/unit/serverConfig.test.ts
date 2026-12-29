// F2.0.0-2: what the server reads before it starts: environment, host names, key file.
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseServerEnv } from '../../src/server/env'
import { hostUrl, isOwnOrigin, normalizeHost } from '../../src/server/hosts'
import { assertKeyOpens, createKeyCrypto, readKeyFile } from '../../src/server/keyCrypto'

const KEY = 'k'.repeat(40)

describe('parseServerEnv', () => {
  it('has the defaults of the image', () => {
    expect(parseServerEnv({ OVERWATCH_HOSTS: 'overwatch.lan' }, '/app/server')).toEqual({
      dataDir: '/data',
      keyFile: '/run/secrets/overwatch_key',
      hosts: ['overwatch.lan'],
      port: 8443,
      publicPort: 443,
      webDir: '/app/web',
      go2rtc: '/app/bin/go2rtc',
    })
  })

  it('normalizes the hosts and drops duplicates and empty entries', () => {
    const env = { OVERWATCH_HOSTS: ' OverWatch.LAN, 192.168.1.20,,[FD00:0::1], overwatch.lan ' }
    expect(parseServerEnv(env, '/x').hosts).toEqual(['overwatch.lan', '192.168.1.20', 'fd00::1'])
  })

  it.each([undefined, '', ' , '])('refuses no hosts (%j)', (hosts) => {
    expect(() => parseServerEnv({ OVERWATCH_HOSTS: hosts }, '/x')).toThrow(/is not set/)
  })

  it.each(['https://a.lan', 'a.lan:8443', '*.lan', 'a b', '-a.lan', '192.168.1', '10.0.0.256'])(
    'refuses the host %j',
    (host) => {
      expect(() => parseServerEnv({ OVERWATCH_HOSTS: host }, '/x')).toThrow(/OVERWATCH_HOSTS/)
    },
  )

  it.each(['0', '65536', '80x', '-1', '1e3'])('refuses the port %j', (port) => {
    expect(() => parseServerEnv({ OVERWATCH_HOSTS: 'a.lan', OVERWATCH_PORT: port }, '/x')).toThrow(
      /OVERWATCH_PORT/,
    )
  })
})

describe('isOwnOrigin', () => {
  const hosts = ['overwatch.lan', '192.168.1.20', 'fd00::1']

  it.each([
    ['overwatch.lan', 'https://overwatch.lan'],
    ['OverWatch.lan:8443', 'https://overwatch.lan:8443'],
    ['192.168.1.20', 'https://192.168.1.20'],
    ['[fd00::1]:8443', 'https://[fd00::1]:8443'],
  ])('accepts %s from %s', (host, origin) => {
    expect(isOwnOrigin({ host, origin }, hosts)).toBe(true)
  })

  it.each([
    ['overwatch.lan', undefined],
    [undefined, 'https://overwatch.lan'],
    ['overwatch.lan', 'null'],
    ['overwatch.lan', 'http://overwatch.lan'],
    ['overwatch.lan', 'https://overwatch.lan:444'],
    ['overwatch.lan', 'https://evil.example'],
    ['overwatch.lan', 'https://overwatch.lan.evil.example'],
    // DNS rebinding: a page that matches itself, under a name that is not ours.
    ['evil.example', 'https://evil.example'],
    ['evil@overwatch.lan', 'https://evil@overwatch.lan'],
  ])('refuses %s from %s', (host, origin) => {
    expect(isOwnOrigin({ host, origin }, hosts)).toBe(false)
  })

  it('names the published port unless it is the usual one', () => {
    expect(hostUrl('overwatch.lan', 443)).toBe('https://overwatch.lan')
    expect(hostUrl('fd00::1', 8443)).toBe('https://[fd00::1]:8443')
    const env = { OVERWATCH_HOSTS: 'a.lan', OVERWATCH_PUBLIC_PORT: '8444' }
    expect(parseServerEnv(env, '/x').publicPort).toBe(8444)
  })

  it('has no name for a zone or an empty label', () => {
    expect(normalizeHost('fe80::1%en0')).toBeNull()
    expect(normalizeHost('a..lan')).toBeNull()
    expect(normalizeHost('a.lan.')).toBeNull()
  })
})

describe('the key', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ow-key-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('is read trimmed, and refused when missing or short, without quoting it', async () => {
    const path = join(dir, 'key')
    await expect(readKeyFile(path)).rejects.toThrow(/no such file/)
    await writeFile(path, `\n${KEY}\r\n`)
    expect(await readKeyFile(path)).toBe(KEY)
    await writeFile(path, `${'s3cret'.repeat(5)}   \n`)
    await expect(readKeyFile(path)).rejects.toThrow(/too short/)
    await expect(readKeyFile(path)).rejects.not.toThrow(/s3cret/)
  })

  it.skipIf(process.getuid?.() === 0)('is refused when it may not be read', async () => {
    const path = join(dir, 'key')
    await writeFile(path, KEY)
    await chmod(path, 0)
    await expect(readKeyFile(path)).rejects.toThrow(/runs as user \d+.*sudo chown \d+/)
  })

  it('round-trips, never twice the same, and reveals nothing', () => {
    const crypto = createKeyCrypto(KEY)
    const a = Buffer.from(crypto.encryptString('grüße, secret'))
    const b = Buffer.from(crypto.encryptString('grüße, secret'))
    expect(a.equals(b)).toBe(false)
    expect(a.includes('secret')).toBe(false)
    expect(crypto.decryptString(a)).toBe('grüße, secret')
    expect(createKeyCrypto(KEY).decryptString(b)).toBe('grüße, secret')
  })

  it('refuses another key and any changed byte', () => {
    const blob = Buffer.from(createKeyCrypto(KEY).encryptString('secret'))
    expect(() => createKeyCrypto(`${KEY}x`).decryptString(blob)).toThrow()
    for (let i = 0; i < blob.length; i += 1) {
      const changed = Buffer.from(blob)
      changed[i] = (changed[i] ?? 0) ^ 1
      expect(() => createKeyCrypto(KEY).decryptString(changed)).toThrow()
    }
    expect(() => createKeyCrypto(KEY).decryptString(blob.subarray(0, 20))).toThrow()
  })

  it('assertKeyOpens names the file and leaves it alone', async () => {
    const path = join(dir, 'secrets.bin')
    const blob = createKeyCrypto(KEY).encryptString('secret')
    await writeFile(path, blob)
    await assertKeyOpens(createKeyCrypto(KEY), [path, join(dir, 'absent')])
    await expect(assertKeyOpens(createKeyCrypto('z'.repeat(40)), [path])).rejects.toThrow(
      /secrets\.bin cannot be opened/,
    )
    expect((await readFile(path)).equals(blob)).toBe(true)
  })
})
