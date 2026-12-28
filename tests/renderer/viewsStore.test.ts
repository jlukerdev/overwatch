// P3.1: the renderer's View store (src/renderer/src/state/viewsStore.ts; VIEW-3, VIEW-4, VIEW-6).
//
// The pure list operations are tested directly. The actions are tested against a fake bridge that
// behaves like a host: it validates with the real `ChangeViewsInputSchema`, applies the change with
// the real `applyViewChange` and answers with the whole `AppState` — because the point of the store is that it keeps no copy of its own:
// what a test reads back must be what came back over the bridge and was folded into the app store.
//
// No jsdom (vitest.config.mts): the fake is installed on `globalThis.window`, as in
// appStore.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ChangeViewsInputSchema,
  ipcFail,
  type AppState,
  type IpcResult,
  type ViewProtectApi,
} from '@shared/ipc'
import { CellSchema, ViewSchema, type Camera, type View } from '@shared/models'
import { applyViewChange, changedViewId } from '@shared/viewChanges'
import { LAYOUT_PRESETS, mergeCells, uniformCells } from '@shared/viewLayout'
import { useAppStore } from '../../src/renderer/src/state/appStore'
import {
  createViewFromPreset,
  defaultAfterToggle,
  neighbourAfterDelete,
  resolveActiveView,
  selectionNeedsStore,
  selectActiveView,
  selectDefaultViewId,
  selectViews,
  STARTER_VIEW_NAME,
  starterCameraIds,
  starterPreset,
  viewGroups,
  viewsActions,
} from '../../src/renderer/src/state/viewsStore'

function view(id: string, cols = 2, rows = 2): View {
  return {
    id,
    name: `View ${id}`,
    cols,
    rows,
    fit: 'contain',
    aspect: { w: 16, h: 9 },
    gap: 0,
    gridQuality: null,
    fillQuality: null,
    showNames: true,
    cells: uniformCells(cols, rows),
  }
}

const ids = (views: readonly View[]): string[] => views.map((v) => v.id)

function appState(
  views: View[],
  lastViewId: string | null,
  defaultViewId: string | null = null,
): AppState {
  return {
    version: '0.1.0',
    settings: {
      console: {
        host: 'udm.local',
        certFingerprint: null,
        accessEnabled: false,
        accessBaseUrl: null,
        accessCertFingerprint: null,
        connectOnLaunch: false,
      },
      doorLinks: {},
      views,
      lastViewId,
      defaultViewId,
      streams: { defaultGridQuality: 'low', defaultFillQuality: 'high' },
      ui: { overlayAutoHideSec: 3, launchFullScreen: false },
      accessPolling: { withSocketSec: 5, withoutSocketSec: 2, unlockedSec: 1, detailsSec: 30 },
      mode: 'protect',
      rtsp: { streams: [], views: [], lastViewId: null, defaultViewId: null },
    },
    keystoreAvailable: true,
    keystorePlainText: false,
    secretsStored: { protectApiKey: true, accessToken: false, rtspUrls: {} },
    connection: null as unknown as AppState['connection'],
    cameras: [],
  }
}

// -------------------------------------------------------------------------------------------------
// Pure list operations

describe('resolveActiveView (VIEW-6)', () => {
  const views = [view('a'), view('b'), view('c')]

  it('finds the View lastViewId names', () => {
    expect(resolveActiveView(views, 'b')?.id).toBe('b')
  })

  it('falls back to the first View for a dangling or null id', () => {
    expect(resolveActiveView(views, 'deleted-elsewhere')?.id).toBe('a')
    expect(resolveActiveView(views, null)?.id).toBe('a')
  })

  it('is null only when there are no Views', () => {
    expect(resolveActiveView([], 'a')).toBeNull()
    expect(resolveActiveView([], null)).toBeNull()
  })
})

describe('selectionNeedsStore (VIEW-6)', () => {
  it('skips only a View that is already the stored lastViewId', () => {
    expect(selectionNeedsStore('a', 'a')).toBe(false)
    expect(selectionNeedsStore('a', 'b')).toBe(true)
  })

  it('stores the fallback View when lastViewId is null or dangling', () => {
    // resolveActiveView shows 'a' for both, yet choosing 'a' must still be written.
    expect(selectionNeedsStore(null, 'a')).toBe(true)
    expect(selectionNeedsStore('deleted-elsewhere', 'a')).toBe(true)
  })
})

describe('list operations (VIEW-3)', () => {
  const views = [view('a'), view('b'), view('c')]

  it('picks the next View as the neighbour, or the previous one for the last', () => {
    expect(neighbourAfterDelete(views, 'a')).toBe('b')
    expect(neighbourAfterDelete(views, 'b')).toBe('c')
    expect(neighbourAfterDelete(views, 'c')).toBe('b')
    expect(neighbourAfterDelete([view('only')], 'only')).toBeNull()
    expect(neighbourAfterDelete(views, 'nope')).toBeNull()
  })

  it('stays in the deleted View’s own group while it has another View (DEV-3)', () => {
    expect(neighbourAfterDelete(views, 'b', ['c'])).toBe('a')
    expect(neighbourAfterDelete(views, 'c', ['c'])).toBe('a')
    expect(neighbourAfterDelete(views, 'b', ['b', 'c'])).toBe('c')
  })

  it('splits a server’s list in two and counts through both', () => {
    expect(viewGroups(views, undefined)).toBeNull()
    const groups = viewGroups(views, ['c'])
    expect(groups?.map((g) => [g.scope, ids(g.views), g.start])).toEqual([
      ['global', ['a', 'b'], 0],
      ['personal', ['c'], 2],
    ])
    expect(viewGroups([], [])?.map((g) => g.views.length)).toEqual([0, 0])
  })

  it('creates a valid empty View from any preset', () => {
    for (const preset of LAYOUT_PRESETS) {
      const created = createViewFromPreset('id-1', 'New', preset)
      expect(created).toMatchObject({ cols: preset.cols, rows: preset.rows, gap: 0 })
      expect(ViewSchema.safeParse(created).success).toBe(true)
    }
  })
})

describe('starter View (the Live screen’s "Create a View")', () => {
  const cameraIds = (n: number): string[] =>
    Array.from({ length: n }, (_, i) => `c${String(i + 1)}`)

  it('picks the smallest uniform preset with a slot per camera', () => {
    const sizes = [0, 1, 2, 4, 5, 6, 7, 9, 10, 12, 13, 16].map((n) => {
      const preset = starterPreset(n)
      return [n, `${String(preset.cols)}x${String(preset.rows)}`]
    })
    expect(sizes).toEqual([
      [0, '1x1'],
      [1, '1x1'],
      [2, '2x2'],
      [4, '2x2'],
      [5, '3x2'],
      [6, '3x2'],
      [7, '3x3'],
      [9, '3x3'],
      [10, '4x3'],
      [12, '4x3'],
      [13, '4x4'],
      [16, '4x4'],
    ])
  })

  it('caps at 4×4 for more cameras than any preset holds, and never picks a spanned preset', () => {
    expect(starterPreset(40)).toMatchObject({ cols: 4, rows: 4 })
    for (let n = 0; n <= 20; n += 1) {
      expect(starterPreset(n).cells.every((c) => c.colSpan === 1 && c.rowSpan === 1)).toBe(true)
    }
  })

  it('createViewFromPreset fills the cells in reading order and stays a valid View', () => {
    const ids5 = cameraIds(5)
    const created = createViewFromPreset('id-1', STARTER_VIEW_NAME, starterPreset(5), ids5)
    expect(created).toMatchObject({ name: 'View 1', cols: 3, rows: 2 })
    expect(created.cells.map((c) => [c.row, c.col, c.cameraIds])).toEqual([
      [0, 0, ['c1']],
      [0, 1, ['c2']],
      [0, 2, ['c3']],
      [1, 0, ['c4']],
      [1, 1, ['c5']],
      [1, 2, []],
    ])
    expect(ViewSchema.safeParse(created).success).toBe(true)
  })

  it('a starter View for 20 cameras shows the first 16', () => {
    const created = createViewFromPreset(
      'id-1',
      STARTER_VIEW_NAME,
      starterPreset(20),
      cameraIds(20),
    )
    expect(created.cells.flatMap((c) => c.cameraIds)).toEqual(cameraIds(16))
  })
})

// -------------------------------------------------------------------------------------------------
// Selectors and actions against a main-like fake bridge

interface FakeMain {
  views: View[]
  lastViewId: string | null
  /** As on a server; `undefined` is the desktop. */
  personalViewIds: string[] | undefined
  changeViews: ReturnType<typeof vi.fn<ViewProtectApi['changeViews']>>
  setLastView: ReturnType<typeof vi.fn<ViewProtectApi['setLastView']>>
  defaultViewId: string | null
  setDefaultView: ReturnType<typeof vi.fn<ViewProtectApi['setDefaultView']>>
}

/** A bridge that does what main's handlers do: validate, store, answer with the whole state. */
function installFakeMain(
  initial: View[],
  lastViewId: string | null,
  personalViewIds?: string[],
): FakeMain {
  const main: FakeMain = {
    views: initial,
    lastViewId,
    personalViewIds,
    changeViews: vi.fn<ViewProtectApi['changeViews']>(),
    setLastView: vi.fn<ViewProtectApi['setLastView']>(),
    defaultViewId: null,
    setDefaultView: vi.fn<ViewProtectApi['setDefaultView']>(),
  }
  const answer = (): Promise<IpcResult<AppState>> =>
    Promise.resolve({
      ok: true,
      value: {
        ...appState(main.views, main.lastViewId, main.defaultViewId),
        ...(main.personalViewIds === undefined ? {} : { personalViewIds: main.personalViewIds }),
      },
    })
  main.changeViews.mockImplementation((input): Promise<IpcResult<AppState>> => {
    const parsed = ChangeViewsInputSchema.safeParse(input)
    if (!parsed.success) {
      return Promise.resolve(ipcFail('invalid-request', parsed.error.issues[0]?.message ?? ''))
    }
    const { change, lastViewId: next } = parsed.data
    const own = main.personalViewIds ?? []
    const personal =
      change.kind === 'add' ? change.scope === 'personal' : own.includes(changedViewId(change))
    const mine = main.views.filter((v) => own.includes(v.id))
    const rest = main.views.filter((v) => !own.includes(v.id))
    const result = applyViewChange(personal ? mine : rest, change)
    if (!result.ok) return Promise.resolve(ipcFail(result.kind, result.reason))
    main.views = personal ? [...rest, ...result.views] : [...result.views, ...mine]
    if (personal) main.personalViewIds = ids(result.views)
    if (next !== undefined) main.lastViewId = next
    return answer()
  })
  main.setLastView.mockImplementation((input): Promise<IpcResult<AppState>> => {
    main.lastViewId = input.viewId
    return answer()
  })
  main.setDefaultView.mockImplementation((input): Promise<IpcResult<AppState>> => {
    main.defaultViewId = input.defaultViewId
    return answer()
  })
  const api = {
    changeViews: main.changeViews,
    setLastView: main.setLastView,
    setDefaultView: main.setDefaultView,
  } as unknown as ViewProtectApi
  Object.defineProperty(globalThis, 'window', {
    value: { viewProtect: api },
    configurable: true,
    writable: true,
  })
  useAppStore.setState({
    phase: 'ready',
    settings: appState(initial, lastViewId).settings,
    personalViewIds,
  })
  return main
}

const initialStore = useAppStore.getState()

beforeEach(() => {
  useAppStore.setState(initialStore, true)
})

const storeViews = (): readonly View[] => selectViews(useAppStore.getState())
const storeActive = (): View | null => selectActiveView(useAppStore.getState())

describe('selectors', () => {
  it('are empty / null before the first load', () => {
    expect(storeViews()).toEqual([])
    expect(storeViews()).toBe(storeViews())
    expect(storeActive()).toBeNull()
  })

  it('read the app store, with the VIEW-6 fallback for a dangling lastViewId', () => {
    installFakeMain([view('a'), view('b')], 'gone')
    expect(ids(storeViews())).toEqual(['a', 'b'])
    expect(storeActive()?.id).toBe('a')
  })
})

describe('viewsActions', () => {
  it('refuses with not-ready before the first load, and sends nothing', async () => {
    const result = await viewsActions.renameView('a', 'x')
    expect(result).toMatchObject({ ok: false, error: { kind: 'not-ready', retryable: true } })
  })

  it('createView appends a View from the preset and makes it active', async () => {
    const main = installFakeMain([view('a')], 'a')
    vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce('00000000-0000-4000-8000-000000000001')
    const preset = LAYOUT_PRESETS.find((p) => p.id === '1+5')
    const result = await viewsActions.createView('  Front  ', preset)
    expect(result.ok).toBe(true)
    expect(main.changeViews).toHaveBeenCalledTimes(1)
    expect(ids(storeViews())).toEqual(['a', '00000000-0000-4000-8000-000000000001'])
    expect(storeActive()).toMatchObject({ name: 'Front', cols: 3, rows: 3 })
    expect(storeActive()?.cells).toHaveLength(6)
  })

  it('createView fills the cells from cameraIds when given', async () => {
    installFakeMain([], null)
    await viewsActions.createView(STARTER_VIEW_NAME, starterPreset(3), ['x', 'y', 'z'])
    expect(storeActive()?.cells.map((c) => c.cameraIds)).toEqual([['x'], ['y'], ['z'], []])
    expect(useAppStore.getState().settings?.lastViewId).toBe(storeActive()?.id)
  })

  it('createView defaults to the 2×2 preset', async () => {
    installFakeMain([], null)
    await viewsActions.createView('First')
    expect(storeActive()).toMatchObject({ name: 'First', cols: 2, rows: 2 })
  })

  it('folds what main answered, not what it sent: a refusal leaves the store unchanged', async () => {
    const main = installFakeMain([view('a')], 'a')
    // An empty name fails ViewSchema at the boundary.
    const result = await viewsActions.renameView('a', '   ')
    expect(result.ok).toBe(false)
    expect(main.changeViews).toHaveBeenCalledTimes(1)
    expect(storeViews()[0]?.name).toBe('View a')
  })

  it('renameView / reorderViews keep the active View', async () => {
    installFakeMain([view('a'), view('b'), view('c')], 'b')
    await viewsActions.renameView('b', 'Garage')
    await viewsActions.reorderViews(1, 0)
    expect(ids(storeViews())).toEqual(['b', 'a', 'c'])
    expect(storeActive()).toMatchObject({ id: 'b', name: 'Garage' })
  })

  it('reorderViews refuses an index out of range without a round trip', async () => {
    const main = installFakeMain([view('a')], 'a')
    const result = await viewsActions.reorderViews(0, 1)
    expect(result).toMatchObject({ ok: false, error: { kind: 'bad-request' } })
    expect(main.changeViews).not.toHaveBeenCalled()
  })

  it('duplicateView inserts the copy after the original and switches to it', async () => {
    installFakeMain([view('a'), view('b')], 'a')
    vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce('00000000-0000-4000-8000-000000000002')
    await viewsActions.duplicateView('a')
    expect(ids(storeViews())).toEqual(['a', '00000000-0000-4000-8000-000000000002', 'b'])
    expect(storeActive()?.name).toBe('View a copy')
  })

  it('deleteView of the active View moves to its neighbour', async () => {
    installFakeMain([view('a'), view('b'), view('c')], 'b')
    await viewsActions.deleteView('b')
    expect(ids(storeViews())).toEqual(['a', 'c'])
    expect(useAppStore.getState().settings?.lastViewId).toBe('c')
    await viewsActions.deleteView('c')
    expect(useAppStore.getState().settings?.lastViewId).toBe('a')
    await viewsActions.deleteView('a')
    expect(useAppStore.getState().settings?.lastViewId).toBeNull()
    expect(storeActive()).toBeNull()
  })

  it('deleteView of another View keeps the active one', async () => {
    installFakeMain([view('a'), view('b'), view('c')], 'c')
    await viewsActions.deleteView('a')
    expect(storeActive()?.id).toBe('c')
  })

  it('answers not-found for an unknown id, without a round trip', async () => {
    const main = installFakeMain([view('a')], 'a')
    for (const result of [
      await viewsActions.renameView('nope', 'x'),
      await viewsActions.duplicateView('nope'),
      await viewsActions.deleteView('nope'),
      await viewsActions.updateView('nope', (v) => v),
      await viewsActions.setActiveView('nope'),
    ]) {
      expect(result).toMatchObject({ ok: false, error: { kind: 'not-found' } })
    }
    expect(main.changeViews).not.toHaveBeenCalled()
    expect(main.setLastView).not.toHaveBeenCalled()
  })

  it('updateView applies a layout operation, and keeps the id', async () => {
    installFakeMain([view('a', 3, 3)], 'a')
    const result = await viewsActions.updateView('a', (v) => ({
      ...v,
      id: 'sneaky',
      gap: 4,
      cells: v.cells.map((c, i) => (i === 0 ? { ...c, cameraIds: ['camA'] } : c)),
    }))
    expect(result.ok).toBe(true)
    expect(storeActive()).toMatchObject({ id: 'a', gap: 4 })

    await viewsActions.updateView('a', (v) =>
      mergeCells(v, { col: 0, row: 0, colSpan: 2, rowSpan: 2 }),
    )
    expect(storeActive()?.cells[0]).toMatchObject({ colSpan: 2, rowSpan: 2, cameraIds: ['camA'] })
  })

  it('updateView passes a refused layout operation back as bad-request, sending nothing', async () => {
    const main = installFakeMain([view('a', 3, 3)], 'a')
    await viewsActions.updateView('a', (v) =>
      mergeCells(v, { col: 0, row: 0, colSpan: 2, rowSpan: 2 }),
    )
    main.changeViews.mockClear()
    const result = await viewsActions.updateView('a', (v) =>
      mergeCells(v, { col: 1, row: 0, colSpan: 2, rowSpan: 1 }),
    )
    expect(result).toMatchObject({ ok: false, error: { kind: 'bad-request' } })
    if (!result.ok) expect(result.error.message).toContain('only partly inside')
    expect(main.changeViews).not.toHaveBeenCalled()
  })

  it('updateView cannot save a View that breaks the tiling rule', async () => {
    installFakeMain([view('a')], 'a')
    const result = await viewsActions.updateView('a', (v) => ({
      ...v,
      cells: [...v.cells, CellSchema.parse({ col: 0, row: 0 })],
    }))
    expect(result.ok).toBe(false)
    expect(storeActive()?.cells).toHaveLength(4)
  })

  it('updateView hands the updater a copy, so editing it in place changes nothing until main accepts', async () => {
    installFakeMain([view('a')], 'a')
    const before = structuredClone(storeActive())
    const result = await viewsActions.updateView('a', (v) => {
      // In place, and into a layout main refuses (an overlapping cell).
      v.name = 'Mutated'
      v.cells.push(CellSchema.parse({ col: 0, row: 0 }))
      return v
    })
    expect(result.ok).toBe(false)
    expect(storeActive()).toEqual(before)
  })

  it('sends one change, and moves the active View only when it has to', async () => {
    const main = installFakeMain([view('a'), view('b'), view('c')], 'b')
    const sent = (): unknown => main.changeViews.mock.calls.at(-1)?.[0]
    await viewsActions.reorderViews(0, 2)
    expect(sent()).toEqual({ mode: 'protect', change: { kind: 'move', id: 'a', before: null } })
    await viewsActions.reorderViews(2, 1)
    expect(sent()).toEqual({ mode: 'protect', change: { kind: 'move', id: 'a', before: 'c' } })
    expect(ids(storeViews())).toEqual(['b', 'a', 'c'])
    await viewsActions.deleteView('a')
    expect(sent()).toEqual({ mode: 'protect', change: { kind: 'delete', id: 'a' } })
    await viewsActions.deleteView('b')
    expect(sent()).toEqual({
      mode: 'protect',
      change: { kind: 'delete', id: 'b' },
      lastViewId: 'c',
    })
  })

  it('keeps another device’s change to another View (one change, not the list)', async () => {
    const main = installFakeMain([view('a'), view('b')], 'a')
    main.views = [view('a'), { ...view('b'), name: 'Changed elsewhere' }, view('c')]
    expect((await viewsActions.renameView('a', 'Mine')).ok).toBe(true)
    expect(storeViews().map((v) => v.name)).toEqual(['Mine', 'Changed elsewhere', 'View c'])
  })

  it('saveView is refused when the View is no longer the one the draft came from', async () => {
    const main = installFakeMain([view('a')], 'a')
    const base = view('a')
    const elsewhere = { ...base, gap: 8 }
    main.views = [elsewhere]
    // The page has already heard of the change: the draft's base decides, not the store.
    const { settings } = useAppStore.getState()
    if (settings === null) throw new Error('not loaded')
    useAppStore.setState({ settings: { ...settings, views: [elsewhere] } })
    expect((await viewsActions.saveView(base, { ...base, name: 'Mine' })).ok).toBe(false)
    expect(main.views).toEqual([elsewhere])
    main.views = [base]
    expect((await viewsActions.saveView(base, { ...base, name: 'Mine' })).ok).toBe(true)
    expect(main.views[0]?.name).toBe('Mine')
  })

  it('makes, copies and moves Views within their scope (DEV-3)', async () => {
    const main = installFakeMain([view('a'), view('b'), view('p')], 'a', ['p'])
    await viewsActions.createView('Own', undefined, undefined, 'personal')
    expect(storeActive()?.name).toBe('Own')
    expect(useAppStore.getState().personalViewIds).toHaveLength(2)
    await viewsActions.copyView('a', 'personal')
    expect(storeActive()?.name).toBe('View a')
    expect(storeActive()?.id).not.toBe('a')
    expect(main.personalViewIds).toHaveLength(3)
    await viewsActions.duplicateView('p')
    expect(storeViews().map((v) => v.name)).toEqual([
      'View a',
      'View b',
      'View p',
      'View p copy',
      'Own',
      'View a',
    ])
    await viewsActions.copyView('p', 'global')
    expect(storeViews()[2]?.name).toBe('View p')
    main.changeViews.mockClear()
    // Over the border between the two lists: refused here, nothing sent.
    expect((await viewsActions.reorderViews(2, 3)).ok).toBe(false)
    expect(main.changeViews).not.toHaveBeenCalled()
    // To the end of the global list, right before the first personal View.
    expect((await viewsActions.reorderViews(0, 2)).ok).toBe(true)
    expect(storeViews()[2]?.id).toBe('a')
  })

  it('setActiveView sends only the id', async () => {
    const main = installFakeMain([view('a'), view('b')], 'a')
    const result = await viewsActions.setActiveView('b')
    expect(result.ok).toBe(true)
    expect(main.setLastView).toHaveBeenCalledWith({ viewId: 'b', mode: 'protect' })
    expect(main.changeViews).not.toHaveBeenCalled()
    expect(storeActive()?.id).toBe('b')
  })

  it('sends the mode of the list each write was built from (MODE-4)', async () => {
    const main = installFakeMain([view('a'), view('b')], 'a')
    // The renderer is showing RTSP mode's list.
    const settings = useAppStore.getState().settings
    if (settings === null) throw new Error('not loaded')
    useAppStore.setState({ settings: { ...settings, mode: 'rtsp' } })
    expect((await viewsActions.renameView('a', 'Garage')).ok).toBe(true)
    expect(main.changeViews.mock.calls[0]?.[0]).toMatchObject({ mode: 'rtsp' })
    // The answer folded in Protect mode (the fake main's): the next write says so.
    expect((await viewsActions.setActiveView('b')).ok).toBe(true)
    expect(main.setLastView).toHaveBeenCalledWith({ viewId: 'b', mode: 'protect' })
  })

  it('runs mutations one at a time, each on the result of the one before', async () => {
    const main = installFakeMain([view('a'), view('b')], 'a')
    // Fired without awaiting in between, as two quick clicks would be.
    const rename = viewsActions.renameView('a', 'Renamed')
    const reorder = viewsActions.reorderViews(0, 1)
    const remove = viewsActions.deleteView('b')
    const switchTo = viewsActions.setActiveView('b')
    const results = await Promise.all([rename, reorder, remove, switchTo])
    expect(results.map((r) => r.ok)).toEqual([true, true, true, false])
    // Without the queue the reorder would have saved the old name back over the rename.
    expect(storeViews().map((v) => v.name)).toEqual(['Renamed'])
    expect(main.views.map((v) => v.name)).toEqual(['Renamed'])
  })
})

describe('starterCameraIds (VIEW-4, RTSP-4)', () => {
  const cam = (id: string, name: string | null, model = ''): Camera => ({
    id,
    name,
    model,
    state: 'CONNECTED',
    hasMic: false,
    micEnabled: false,
    hasSpeaker: false,
    smartDetectTypes: [],
    supportsFullHdSnapshot: false,
    hasPackageCamera: false,
  })

  it('uses the streams in name order, ignoring case, in RTSP mode', () => {
    const streams = [
      cam('rtsp-3', 'garage', 'RTSP stream'),
      cam('rtsp-1', 'Porch', 'RTSP stream'),
      cam('rtsp-2', 'Drive', 'RTSP stream'),
    ]
    expect(starterCameraIds(streams, 'rtsp')).toEqual(['rtsp-2', 'rtsp-3', 'rtsp-1'])
  })

  it('compares numbers in stream names as numbers (Cam 2 before Cam 10)', () => {
    const streams = [cam('rtsp-1', 'Cam 10'), cam('rtsp-2', 'Cam 2')]
    expect(starterCameraIds(streams, 'rtsp')).toEqual(['rtsp-2', 'rtsp-1'])
  })

  it('keeps the camera list order in Protect mode', () => {
    const cameras = [cam('c', 'Cam 10'), cam('a', 'Cam 2'), cam('b', null, 'G4 Bullet')]
    // The camera list compares numbers as numbers (Cam 2 before Cam 10), falling back to the model.
    expect(starterCameraIds(cameras, 'protect')).toEqual(['a', 'c', 'b'])
  })

  it('does not change its input', () => {
    const streams = [cam('rtsp-2', 'B'), cam('rtsp-1', 'A')]
    starterCameraIds(streams, 'rtsp')
    expect(streams.map((s) => s.id)).toEqual(['rtsp-2', 'rtsp-1'])
  })
})

describe('the default View (VIEW-9)', () => {
  it('toggles: a View that is not the default becomes it, the default clears', () => {
    expect(defaultAfterToggle(null, 'a')).toBe('a')
    expect(defaultAfterToggle('b', 'a')).toBe('a')
    expect(defaultAfterToggle('a', 'a')).toBeNull()
  })

  it('reads the stored default, null before the first load', () => {
    expect(selectDefaultViewId(useAppStore.getState())).toBeNull()
    installFakeMain([view('a')], 'a')
    expect(selectDefaultViewId(useAppStore.getState())).toBeNull()
  })

  it('setDefaultView sends only the id and the mode, and folds the answer', async () => {
    const main = installFakeMain([view('a'), view('b')], 'a')
    const result = await viewsActions.setDefaultView('b')
    expect(result.ok).toBe(true)
    expect(main.setDefaultView).toHaveBeenCalledWith({ defaultViewId: 'b', mode: 'protect' })
    expect(main.changeViews).not.toHaveBeenCalled()
    expect(selectDefaultViewId(useAppStore.getState())).toBe('b')
    // The active View does not move.
    expect(storeActive()?.id).toBe('a')
    expect((await viewsActions.setDefaultView(null)).ok).toBe(true)
    expect(selectDefaultViewId(useAppStore.getState())).toBeNull()
  })

  it('refuses a View that is not in the list, sending nothing', async () => {
    const main = installFakeMain([view('a')], 'a')
    const result = await viewsActions.setDefaultView('gone')
    expect(result).toMatchObject({ ok: false, error: { kind: 'not-found' } })
    expect(main.setDefaultView).not.toHaveBeenCalled()
  })

  it('is queued behind the mutations before it', async () => {
    const main = installFakeMain([view('a'), view('b')], 'a')
    const remove = viewsActions.deleteView('b')
    const makeDefault = viewsActions.setDefaultView('b')
    const results = await Promise.all([remove, makeDefault])
    expect(results.map((r) => r.ok)).toEqual([true, false])
    expect(main.setDefaultView).not.toHaveBeenCalled()
  })
})
