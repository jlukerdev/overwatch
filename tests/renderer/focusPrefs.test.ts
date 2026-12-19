// VIEW-4: focus mode remembered per machine (src/renderer/src/features/viewSwitcher/focusPrefs.ts).
//
// What these tests protect: the request round-trips through storage, a missing or throwing storage
// reads as off and never throws, and a perf run neither reads nor writes it — the harness clicks
// the header's "Live" button, which focus mode would hide.
import { describe, expect, it } from 'vitest'
import { LAUNCH_FOCUS_QUERY_PARAM, PERF_RUN_QUERY_PARAM } from '../../src/shared/ipc'
import {
  FOCUS_MODE_KEY,
  hasLaunchFocus,
  isPerfRun,
  pageSearch,
  readFocusRequested,
  takeLaunchFocus,
  withoutLaunchFocus,
  writeFocusRequested,
} from '../../src/renderer/src/features/viewSwitcher/focusPrefs'

function memoryStorage(): Pick<Storage, 'getItem' | 'setItem'> & { values: Map<string, string> } {
  const values = new Map<string, string>()
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value)
    },
  }
}

const BROKEN: Pick<Storage, 'getItem' | 'setItem'> = {
  getItem: () => {
    throw new Error('storage is blocked')
  },
  setItem: () => {
    throw new Error('quota exceeded')
  },
}

describe('the remembered focus-mode request', () => {
  it('is off until something is stored', () => {
    expect(readFocusRequested(memoryStorage(), false)).toBe(false)
  })

  it('round-trips both ways', () => {
    const storage = memoryStorage()
    writeFocusRequested(storage, false, true)
    expect(readFocusRequested(storage, false)).toBe(true)
    writeFocusRequested(storage, false, false)
    expect(readFocusRequested(storage, false)).toBe(false)
    expect(storage.values.get(FOCUS_MODE_KEY)).toBe('0')
  })

  it('reads anything unexpected as off', () => {
    const storage = memoryStorage()
    storage.setItem(FOCUS_MODE_KEY, 'true')
    expect(readFocusRequested(storage, false)).toBe(false)
  })

  it('survives a storage that is missing or throws', () => {
    expect(readFocusRequested(null, false)).toBe(false)
    expect(readFocusRequested(BROKEN, false)).toBe(false)
    expect(() => {
      writeFocusRequested(null, false, true)
      writeFocusRequested(BROKEN, false, true)
    }).not.toThrow()
  })

  it('is neither read nor written in a perf run', () => {
    const storage = memoryStorage()
    storage.setItem(FOCUS_MODE_KEY, '1')
    expect(readFocusRequested(storage, true)).toBe(false)
    writeFocusRequested(storage, true, false)
    expect(storage.values.get(FOCUS_MODE_KEY)).toBe('1')
  })
})

describe('recognising a perf run', () => {
  it('by the query parameter main adds', () => {
    expect(isPerfRun(`?${PERF_RUN_QUERY_PARAM}=1`)).toBe(true)
    expect(isPerfRun(`?other=2&${PERF_RUN_QUERY_PARAM}=1`)).toBe(true)
    expect(isPerfRun('')).toBe(false)
    expect(isPerfRun('?other=1')).toBe(false)
  })

  it('has no query string outside a window (the node environment)', () => {
    expect(pageSearch()).toBe('')
  })
})

describe('the launch in full screen mark (WIN-3)', () => {
  it('is read from the query parameter main adds', () => {
    expect(hasLaunchFocus(`?${LAUNCH_FOCUS_QUERY_PARAM}=1`)).toBe(true)
    expect(hasLaunchFocus(`?other=2&${LAUNCH_FOCUS_QUERY_PARAM}=1`)).toBe(true)
    expect(hasLaunchFocus('')).toBe(false)
    expect(hasLaunchFocus('?other=1')).toBe(false)
  })

  it('never counts in a perf run', () => {
    expect(hasLaunchFocus(`?${LAUNCH_FOCUS_QUERY_PARAM}=1&${PERF_RUN_QUERY_PARAM}=1`)).toBe(false)
  })

  it('is removed from the query string with every other parameter kept', () => {
    expect(withoutLaunchFocus(`?${LAUNCH_FOCUS_QUERY_PARAM}=1`)).toBe('')
    expect(withoutLaunchFocus(`?a=1&${LAUNCH_FOCUS_QUERY_PARAM}=1&b=2`)).toBe('?a=1&b=2')
    expect(withoutLaunchFocus('?a=1')).toBe('?a=1')
    expect(withoutLaunchFocus('')).toBe('')
  })

  it('is not there outside a window (the node environment)', () => {
    expect(takeLaunchFocus()).toBe(false)
  })
})
