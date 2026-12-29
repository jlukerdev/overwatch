// DEV-1/2: the Devices card's words and rules, and what a device may change (state/access.ts).
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Device } from '@shared/server'
import {
  codeExpiryText,
  defaultViewValue,
  deleteDeviceText,
  importFileProblem,
  importOutcomeText,
  isLastEditor,
  lastSeenText,
  newlyPaired,
  pairedBefore,
  sortDevices,
} from '../../src/renderer/src/features/settings/deviceText'
import {
  canEdit,
  copyTarget,
  mayEditScope,
  mayEditView,
  serverApi,
} from '../../src/renderer/src/state/access'

const NOW = 1_800_000_000_000
const MINUTE = 60_000

function device(id: string, extra: Partial<Device> = {}): Device {
  return {
    id,
    name: id,
    role: 'viewer',
    pairedAt: 0,
    lastSeenAt: NOW,
    online: false,
    paired: true,
    personalViews: 0,
    ...extra,
  }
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
    // An unpaired Editor cannot step in, and is not the last one itself.
    const gone = { ...b, role: 'editor', paired: false } as const
    expect(isLastEditor([a, gone], a)).toBe(true)
    expect(isLastEditor([a, gone], gone)).toBe(false)
  })

  it('finds the device that used a code, by its role', () => {
    const before = pairedBefore([device('a')])
    const added = device('b')
    expect(newlyPaired(before, [device('a'), added], 'viewer', null)).toBe(added)
    expect(newlyPaired(before, [device('a'), added], 'editor', null)).toBeNull()
    expect(newlyPaired(before, [device('a')], 'viewer', null)).toBeNull()
  })

  it('knows when a known device was paired again', () => {
    const unpaired = device('a', { paired: false })
    const again = device('a', { pairedAt: 5 })
    for (const was of [unpaired, device('a')]) {
      const before = pairedBefore([was])
      expect(newlyPaired(before, [was], 'viewer', 'a')).toBeNull()
      expect(newlyPaired(before, [again, device('new')], 'viewer', 'a')).toBe(again)
    }
  })

  it('says what deleting a device costs', () => {
    expect(deleteDeviceText({ paired: true, personalViews: 2 })).toBe(
      'It is disconnected at once. Its 2 personal Views are deleted with it. This cannot be undone.',
    )
    expect(deleteDeviceText({ paired: false, personalViews: 1 })).toBe(
      'Its 1 personal View is deleted with it. This cannot be undone.',
    )
    expect(deleteDeviceText({ paired: false, personalViews: 0 })).toContain('no personal Views')
  })
})

describe('defaultViewValue', () => {
  it('is "The last one shown" with no default, or one that is gone', () => {
    const views = [{ id: 'g' }, { id: 'p' }]
    expect(defaultViewValue(views, 'p')).toBe('p')
    expect(defaultViewValue(views, null)).toBe('')
    expect(defaultViewValue(views, 'gone')).toBe('')
  })
})

describe('the import card', () => {
  it('refuses an empty or a far too big file', () => {
    expect(importFileProblem(0)).not.toBeNull()
    expect(importFileProblem(1_000_001)).not.toBeNull()
    expect(importFileProblem(1_000_000)).toBeNull()
  })

  it.each([
    [[3, 2, 1, 4], 'Added 3 Views, 2 streams and 1 door link. 4 were already here.'],
    [[1, 0, 0, 0], 'Added 1 View.'],
    [[0, 0, 0, 1], 'Nothing new to add. 1 was already here.'],
    [[0, 0, 0, 0], 'There are no Views, streams or door links in that file.'],
  ])('counts %j', ([views = 0, streams = 0, doorLinks = 0, skipped = 0], text) => {
    expect(importOutcomeText({ views, streams, doorLinks, skipped })).toBe(text)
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

describe('which Views a device may change (DEV-3)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })
  const as = (role: 'editor' | 'viewer'): void => {
    vi.stubGlobal('window', { viewProtectServer: { role } })
  }

  it('is all of them on the desktop, with nowhere to copy to', () => {
    vi.stubGlobal('window', {})
    expect(mayEditView('g', undefined)).toBe(true)
    expect(copyTarget('g', undefined)).toBeNull()
  })

  it('is all of them for an Editor, which can copy both ways', () => {
    as('editor')
    expect(mayEditView('g', ['p'])).toBe(true)
    expect(mayEditView('p', ['p'])).toBe(true)
    expect(copyTarget('g', ['p'])).toBe('personal')
    expect(copyTarget('p', ['p'])).toBe('global')
  })

  it('is only its own for a View-only device', () => {
    as('viewer')
    expect(mayEditView('g', ['p'])).toBe(false)
    expect(mayEditView('p', ['p'])).toBe(true)
    expect([mayEditScope('global'), mayEditScope('personal')]).toEqual([false, true])
    expect(copyTarget('g', ['p'])).toBe('personal')
    expect(copyTarget('p', ['p'])).toBeNull()
  })
})
