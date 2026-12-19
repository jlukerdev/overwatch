// MODE-4: per-mode Views (src/main/config/modeViews.ts) — which list a mode reads and writes, and
// what the renderer is shown. Pure functions over a parsed config, so no store and no IPC here; the
// handlers' routing on top of them is in ipcHandlers.test.ts.
import { ViewSchema, type View } from '@shared/models'
import { describe, expect, it } from 'vitest'
import {
  activeViews,
  settingsForRenderer,
  viewsOf,
  withActiveViews,
  withDefaultViewsApplied,
  withViewsOf,
} from '../../src/main/config/modeViews'
import { ConfigSchema, CONFIG_SCHEMA_VERSION, type Config } from '../../src/main/config/schema'

function view(id: string): View {
  return ViewSchema.parse({
    id,
    name: `View ${id}`,
    cols: 1,
    rows: 1,
    cells: [{ col: 0, row: 0 }],
  })
}

const STREAM = { id: 'rtsp-00000000-0000-4000-8000-000000000001', name: 'Garage' }

/** Protect's pair at the top level, RTSP's in the block, one stream configured. */
function config(mode: 'protect' | 'rtsp'): Config {
  return ConfigSchema.parse({
    schemaVersion: CONFIG_SCHEMA_VERSION,
    mode,
    views: [view('p1'), view('p2')],
    lastViewId: 'p2',
    rtsp: { streams: [STREAM], views: [view('r1')], lastViewId: 'r1' },
  })
}

const ids = (views: readonly View[]): string[] => views.map((v) => v.id)

describe('reading a mode`s Views', () => {
  it('reads the top-level pair in Protect mode and the rtsp block in RTSP mode', () => {
    expect(ids(activeViews(config('protect')).views)).toEqual(['p1', 'p2'])
    expect(activeViews(config('protect')).lastViewId).toBe('p2')
    expect(ids(activeViews(config('rtsp')).views)).toEqual(['r1'])
    expect(activeViews(config('rtsp')).lastViewId).toBe('r1')
  })

  it('reads either mode`s pair whatever mode is active', () => {
    expect(ids(viewsOf(config('rtsp'), 'protect').views)).toEqual(['p1', 'p2'])
    expect(ids(viewsOf(config('protect'), 'rtsp').views)).toEqual(['r1'])
  })

  it('loads an install from before modes existed as Protect, with its Views where they were', () => {
    const old = ConfigSchema.parse({
      schemaVersion: CONFIG_SCHEMA_VERSION,
      views: [view('p1')],
      lastViewId: 'p1',
    })
    expect(old.mode).toBe('protect')
    expect(ids(activeViews(old).views)).toEqual(['p1'])
    expect(viewsOf(old, 'rtsp')).toEqual({ views: [], lastViewId: null, defaultViewId: null })
  })
})

describe('writing a mode`s Views', () => {
  it('writes into the active mode`s pair only (Protect)', () => {
    const next = withActiveViews(config('protect'), { views: [view('p3')], lastViewId: 'p3' })
    expect(ids(next.views)).toEqual(['p3'])
    expect(next.lastViewId).toBe('p3')
    expect(ids(next.rtsp.views)).toEqual(['r1'])
    expect(next.rtsp.lastViewId).toBe('r1')
  })

  it('writes into the active mode`s pair only (RTSP), keeping the block`s streams', () => {
    const next = withActiveViews(config('rtsp'), { views: [view('r2')], lastViewId: 'r2' })
    expect(ids(next.rtsp.views)).toEqual(['r2'])
    expect(next.rtsp.lastViewId).toBe('r2')
    expect(next.rtsp.streams).toEqual([STREAM])
    expect(ids(next.views)).toEqual(['p1', 'p2'])
    expect(next.lastViewId).toBe('p2')
  })

  it('writes only the fields given: a last View alone keeps the list', () => {
    const next = withActiveViews(config('rtsp'), { lastViewId: null })
    expect(next.rtsp.lastViewId).toBeNull()
    expect(ids(next.rtsp.views)).toEqual(['r1'])
  })

  it('writes the named mode`s pair, whatever mode is active, and mutates nothing', () => {
    const before = config('protect')
    const snapshot = structuredClone(before)
    const next = withViewsOf(before, 'rtsp', { views: [] })
    expect(next.rtsp.views).toEqual([])
    expect(next.mode).toBe('protect')
    expect(before).toEqual(snapshot)
  })

  it('keeps each mode`s list and last View across a switch and back', () => {
    let current = withActiveViews(config('protect'), { lastViewId: 'p1' })
    current = { ...current, mode: 'rtsp' }
    current = withActiveViews(current, { views: [view('r1'), view('r9')], lastViewId: 'r9' })
    current = { ...current, mode: 'protect' }
    expect(activeViews(current)).toMatchObject({ lastViewId: 'p1' })
    expect(ids(activeViews(current).views)).toEqual(['p1', 'p2'])
    current = { ...current, mode: 'rtsp' }
    expect(activeViews(current)).toMatchObject({ lastViewId: 'r9' })
    expect(ids(activeViews(current).views)).toEqual(['r1', 'r9'])
  })
})

describe('settingsForRenderer', () => {
  it('shows the active mode`s Views under the top-level names, and no other list', () => {
    for (const mode of ['protect', 'rtsp'] as const) {
      const shown = settingsForRenderer(config(mode))
      const other = mode === 'protect' ? ['r1'] : ['p1', 'p2']
      expect(shown.views).toEqual(activeViews(config(mode)).views)
      expect(shown.lastViewId).toBe(activeViews(config(mode)).lastViewId)
      // The rtsp block crosses without Views: not the inactive list, and not the active one twice.
      expect(shown.rtsp.views).toEqual([])
      expect(shown.rtsp.lastViewId).toBeNull()
      const text = JSON.stringify(shown)
      for (const id of other) expect(text).not.toContain(`"${id}"`)
    }
  })

  it('sends the streams as they are (names and ids, no URL) and the mode', () => {
    const shown = settingsForRenderer(config('rtsp'))
    expect(shown.rtsp.streams).toEqual([STREAM])
    expect(shown.mode).toBe('rtsp')
  })

  it('does not change what main stores', () => {
    const stored = config('rtsp')
    const snapshot = structuredClone(stored)
    settingsForRenderer(stored)
    expect(stored).toEqual(snapshot)
  })
})

/** Both modes with a default View each (VIEW-9), last View elsewhere. */
function withDefaults(
  mode: 'protect' | 'rtsp',
  protectDefault: string | null,
  rtspDefault: string | null,
): Config {
  return ConfigSchema.parse({
    schemaVersion: CONFIG_SCHEMA_VERSION,
    mode,
    views: [view('p1'), view('p2')],
    lastViewId: 'p2',
    defaultViewId: protectDefault,
    rtsp: {
      streams: [STREAM],
      views: [view('r1'), view('r2')],
      lastViewId: 'r2',
      defaultViewId: rtspDefault,
    },
  })
}

describe('default Views (VIEW-9)', () => {
  it('loads a config from before default Views as no default in either mode', () => {
    const old = config('protect')
    expect(viewsOf(old, 'protect').defaultViewId).toBeNull()
    expect(viewsOf(old, 'rtsp').defaultViewId).toBeNull()
  })

  it('reads and writes each mode`s own default', () => {
    const both = withDefaults('protect', 'p1', 'r1')
    expect(viewsOf(both, 'protect').defaultViewId).toBe('p1')
    expect(viewsOf(both, 'rtsp').defaultViewId).toBe('r1')
    const cleared = withViewsOf(both, 'rtsp', { defaultViewId: null })
    expect(cleared.rtsp.defaultViewId).toBeNull()
    expect(cleared.defaultViewId).toBe('p1')
    const set = withViewsOf(both, 'protect', { defaultViewId: 'p2' })
    expect(set.defaultViewId).toBe('p2')
    expect(set.rtsp.defaultViewId).toBe('r1')
  })

  it('clears the default when a new list no longer has it (a delete), in that mode only', () => {
    const both = withDefaults('protect', 'p1', 'r1')
    const deleted = withViewsOf(both, 'protect', { views: [view('p2')], lastViewId: 'p2' })
    expect(deleted.defaultViewId).toBeNull()
    expect(deleted.rtsp.defaultViewId).toBe('r1')
    const rtspDeleted = withViewsOf(both, 'rtsp', { views: [view('r2')] })
    expect(rtspDeleted.rtsp.defaultViewId).toBeNull()
    expect(rtspDeleted.defaultViewId).toBe('p1')
  })

  it('keeps the default when the new list still has it, and when only the last View changes', () => {
    const both = withDefaults('protect', 'p1', null)
    expect(withViewsOf(both, 'protect', { views: [view('p2'), view('p1')] }).defaultViewId).toBe(
      'p1',
    )
    expect(withViewsOf(both, 'protect', { lastViewId: 'p1' }).defaultViewId).toBe('p1')
  })

  it('lets a patch that sets the default win over the clearing', () => {
    const both = withDefaults('protect', 'p1', null)
    const next = withViewsOf(both, 'protect', { views: [view('p2')], defaultViewId: 'p2' })
    expect(next.defaultViewId).toBe('p2')
  })

  it('opens each mode on its default at launch, whatever mode is active', () => {
    for (const mode of ['protect', 'rtsp'] as const) {
      const applied = withDefaultViewsApplied(withDefaults(mode, 'p1', 'r1'))
      expect(applied.lastViewId).toBe('p1')
      expect(applied.rtsp.lastViewId).toBe('r1')
      // The default itself stays.
      expect(applied.defaultViewId).toBe('p1')
      expect(applied.rtsp.defaultViewId).toBe('r1')
    }
  })

  it('keeps the last View with no default, or a default that names no View', () => {
    const none = withDefaults('protect', null, null)
    expect(withDefaultViewsApplied(none)).toBe(none)
    const dangling = withDefaults('protect', 'gone', 'r1')
    const applied = withDefaultViewsApplied(dangling)
    expect(applied.lastViewId).toBe('p2')
    expect(applied.defaultViewId).toBe('gone')
    expect(applied.rtsp.lastViewId).toBe('r1')
  })

  it('does not mutate the config it is given', () => {
    const stored = withDefaults('rtsp', 'p1', 'r1')
    const snapshot = structuredClone(stored)
    withDefaultViewsApplied(stored)
    expect(stored).toEqual(snapshot)
  })

  it('shows the renderer the active mode`s default only', () => {
    const shown = settingsForRenderer(withDefaults('rtsp', 'p1', 'r1'))
    expect(shown.defaultViewId).toBe('r1')
    expect(shown.rtsp.defaultViewId).toBeNull()
    expect(settingsForRenderer(withDefaults('protect', 'p1', 'r1')).defaultViewId).toBe('p1')
  })
})
