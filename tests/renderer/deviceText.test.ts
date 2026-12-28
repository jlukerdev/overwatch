// DEV-1/2: the Devices card's words and rules, and what a device may change (state/access.ts).
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Device } from '@shared/server'
import {
  codeExpiryText,
  isLastEditor,
  lastSeenText,
  newlyPaired,
  sortDevices,
} from '../../src/renderer/src/features/settings/deviceText'
import { canEdit, serverApi } from '../../src/renderer/src/state/access'

const NOW = 1_800_000_000_000
const MINUTE = 60_000

function device(id: string, extra: Partial<Device> = {}): Device {
  return { id, name: id, role: 'viewer', pairedAt: 0, lastSeenAt: NOW, online: false, ...extra }
}

describe('lastSeenText', () => {
  it.each([
    [0, 'Last seen a few minutes ago'],
    [-5 * MINUTE, 'Last seen a few minutes ago'],
    [25 * MINUTE, 'Last seen 25 minutes ago'],
    [60 * MINUTE, 'Last seen 1 hour ago'],
    [49 * 60 * MINUTE, 'Last seen 2 days ago'],
  ])('%i ms ago', (since, text) => {
    expect(lastSeenText({ online: false, lastSeenAt: NOW - since }, NOW)).toBe(text)
  })

  it('gives a date after a month, and nothing but "Online now" while online', () => {
    const old = { online: false, lastSeenAt: NOW - 40 * 24 * 60 * MINUTE }
    expect(lastSeenText(old, NOW)).toMatch(/^Last seen .*20\d\d/)
    expect(lastSeenText({ ...old, online: true }, NOW)).toBe('Online now')
  })
})

describe('the list', () => {
  it('puts this device first, then goes by name', () => {
    const list = [device('iPad 10'), device('iPad 2'), device('own', { name: 'Z' })]
    expect(sortDevices(list, 'own').map((d) => d.name)).toEqual(['Z', 'iPad 2', 'iPad 10'])
  })

  it('knows the last Editor', () => {
    const a = device('a', { role: 'editor' })
    const b = device('b')
    expect(isLastEditor([a, b], a)).toBe(true)
    expect(isLastEditor([a, b], b)).toBe(false)
    expect(isLastEditor([a, { ...b, role: 'editor' }], a)).toBe(false)
  })

  it('finds the device that used a code, by its role', () => {
    const before = new Set(['a'])
    const added = device('b')
    expect(newlyPaired(before, [device('a'), added], 'viewer')).toBe(added)
    expect(newlyPaired(before, [device('a'), added], 'editor')).toBeNull()
    expect(newlyPaired(before, [device('a')], 'viewer')).toBeNull()
  })
})

describe('codeExpiryText', () => {
  it('counts whole minutes down to nothing', () => {
    expect(codeExpiryText(10 * MINUTE)).toBe('Works once, for the next 10 minutes.')
    expect(codeExpiryText(1)).toBe('Works once, for the next minute.')
    expect(codeExpiryText(0)).toBeNull()
    expect(codeExpiryText(-MINUTE)).toBeNull()
  })
})

describe('canEdit', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('is true in the desktop app, and follows the role on a server', () => {
    vi.stubGlobal('window', {})
    expect(serverApi()).toBeNull()
    expect(canEdit()).toBe(true)
    vi.stubGlobal('window', { viewProtectServer: { role: 'editor' } })
    expect(canEdit()).toBe(true)
    vi.stubGlobal('window', { viewProtectServer: { role: 'viewer' } })
    expect(canEdit()).toBe(false)
  })
})
