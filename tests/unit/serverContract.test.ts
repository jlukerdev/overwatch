// F2.0.0-2: the schemas between an OverWatch Server and its browser (src/shared/server.ts).
import { IPC } from '@shared/ipc'
import {
  API_PATHS,
  CallInputSchema,
  DEVICE_CALLS,
  DeviceNameSchema,
  DeviceSchema,
  formatPairingCode,
  MAX_DEVICE_NAME_LENGTH,
  normalizePairingCode,
  PAIRING_CODE_ALPHABET,
  PAIRING_CODE_LENGTH,
  PairInputSchema,
  SessionInfoSchema,
} from '@shared/server'
import { describe, expect, it } from 'vitest'

const ID = '0f8e1c2a-3b4d-4e5f-8a9b-0c1d2e3f4a5b'

describe('pairing codes', () => {
  it('use an alphabet without lookalikes or repeats', () => {
    expect(PAIRING_CODE_ALPHABET).not.toMatch(/[01ILOU]/)
    expect(new Set(PAIRING_CODE_ALPHABET).size).toBe(PAIRING_CODE_ALPHABET.length)
  })

  it('are read however they are typed', () => {
    for (const typed of [
      'ABCD-EFGH',
      'abcd-efgh',
      'abcdefgh',
      ' ab cd - ef gh\n',
      'A-B-C-D-EFGH',
    ]) {
      expect(normalizePairingCode(typed), typed).toBe('ABCDEFGH')
      expect(PairInputSchema.parse({ code: typed, name: 'iPad' }).code, typed).toBe('ABCDEFGH')
    }
  })

  it('survive being formatted and typed back', () => {
    const code = PAIRING_CODE_ALPHABET.slice(0, PAIRING_CODE_LENGTH)
    expect(formatPairingCode(code)).toBe('2345-6789')
    expect(normalizePairingCode(formatPairingCode(code))).toBe(code)
  })

  it('are refused with a message for the pairing page when they cannot be one', () => {
    for (const code of [
      '',
      '----',
      'ABCDEFG',
      'ABCDEFGHJ',
      'ABCD-EFG0',
      'ABCD-EFGI',
      'ABCD.EFGH',
    ]) {
      const result = PairInputSchema.safeParse({ code, name: 'iPad' })
      expect(
        result.error?.issues.map((issue) => issue.message),
        code,
      ).toEqual(['That is not a pairing code. Codes look like ABCD-EFGH.'])
    }
    // Longer than anything worth normalizing, even if what is left would be a code.
    const padded = `ABCDEFGH${' '.repeat(40)}`
    expect(PairInputSchema.safeParse({ code: padded, name: 'iPad' }).success).toBe(false)
    expect(PairInputSchema.safeParse({ code: 23456789, name: 'iPad' }).success).toBe(false)
  })
})

describe('device names', () => {
  it('are trimmed, and limited after trimming', () => {
    const longest = 'x'.repeat(MAX_DEVICE_NAME_LENGTH)
    expect(DeviceNameSchema.parse('  Kitchen iPad ')).toBe('Kitchen iPad')
    expect(DeviceNameSchema.parse(` ${longest} `)).toBe(longest)
  })

  it('are refused when empty or too long', () => {
    for (const name of ['', '   ', 'x'.repeat(MAX_DEVICE_NAME_LENGTH + 1), null]) {
      expect(DeviceNameSchema.safeParse(name).success).toBe(false)
    }
  })
})

describe('calls', () => {
  it('accept every IPC channel and no other', () => {
    for (const { channel } of Object.values(IPC)) {
      expect(CallInputSchema.parse({ channel, payload: { a: 1 } })).toEqual({
        channel,
        payload: { a: 1 },
      })
      expect(CallInputSchema.safeParse({ channel }).success).toBe(true)
    }
    for (const channel of ['', 'getState', 'vp:event/cameras', '__proto__', null]) {
      expect(CallInputSchema.safeParse({ channel }).success).toBe(false)
    }
  })

  it('have one path each', () => {
    const paths = [
      ...Object.values(API_PATHS),
      ...Object.values(DEVICE_CALLS).map((call) => call.path),
    ]
    expect(new Set(paths).size).toBe(paths.length)
    expect(paths.every((path) => path.startsWith('/api/'))).toBe(true)
  })

  it('take only a known role and a real device id', () => {
    const { createCode, setRole, revoke } = DEVICE_CALLS
    expect(createCode.request.safeParse({ role: 'viewer' }).success).toBe(true)
    expect(createCode.request.safeParse({ role: 'admin' }).success).toBe(false)
    expect(setRole.request.safeParse({ id: ID, role: 'editor' }).success).toBe(true)
    expect(revoke.request.safeParse({ id: '../devices' }).success).toBe(false)
  })
})

describe('answers', () => {
  it('drop anything about the session or device that is not in the contract', () => {
    const device = {
      id: ID,
      name: 'iPad',
      role: 'viewer',
      pairedAt: 1,
      lastSeenAt: 2,
      online: true,
      paired: true,
      personalViews: 2,
    }
    expect(DeviceSchema.parse({ ...device, tokenHash: 'secret' })).toEqual(device)
    const session = { paired: true, deviceId: ID, name: 'iPad', role: 'editor' }
    expect(SessionInfoSchema.parse({ ...session, token: 'secret' })).toEqual(session)
    expect(SessionInfoSchema.parse({ ...session, paired: false })).toEqual({ paired: false })
    expect(SessionInfoSchema.safeParse({ paired: true }).success).toBe(false)
  })
})
