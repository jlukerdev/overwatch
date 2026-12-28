// The renderer's View store (P3.1; VIEW-3, VIEW-4, VIEW-6): what the View switcher (P3.2) and the
// View editor (P3.3) read Views through and change them with.
//
// **It holds no Views of its own.** The one copy is `settings.views` / `settings.lastViewId` in the
// app store (appStore.ts), which is folded back from main's `AppState` after every mutation (rule 3
// in src/shared/ipc.ts). A second copy here would be a second truth to drift from the first — after
// a failed save, say, it would show a View main never stored. So this module is three things layered
// on that one copy:
//
//  1. **Pure list rules** (the active-View fallback, the neighbour a deletion moves to, the two
//     groups of a server). Exported, so they are tested in the node environment without a store or
//     a window.
//  2. **Selectors and hooks** over the app store: the View list and the active View.
//  3. **Actions** that send one change (`changeViews`, src/shared/viewChanges.ts) or `setLastView`, and
//     let the app store fold the answer in. Each hands back the `IpcResult`, as the app store's own
//     actions do, so the control the user just used can show a failure next to itself.
//
// Mutations are **queued**, one at a time, and each computes its change from the store as it is when
// its turn comes, not when it was called. Two quick edits (a rename, then a quality) would otherwise
// both start from the same View, and the second would be refused.
import { type AppState, type Camera, type IpcResult, ipcFail } from '@shared/ipc'
import { ViewSchema, type AppMode, type View } from '@shared/models'
import {
  DEFAULT_LAYOUT_PRESET,
  LAYOUT_PRESETS,
  assignCameras,
  presetCells,
  type LayoutPreset,
  type LayoutResult,
} from '@shared/viewLayout'
import { cameraDisplayName, sortCameras } from '@shared/cameraOrder'
import type { ViewChange, ViewScope } from '@shared/viewChanges'
import { sortStreams } from '../features/streams/streamForm'
import { isPersonalView, mayEditView } from './access'
import { useAppStore, type AppStoreState } from './appStore'

// -------------------------------------------------------------------------------------------------
// Pure list operations

/**
 * VIEW-6: the View to show. The one `lastViewId` names, or — when it names nothing (the View was
 * deleted, the file was hand-edited) or is `null` — the first View. `null` only when there are no
 * Views at all.
 */
export function resolveActiveView(views: readonly View[], lastViewId: string | null): View | null {
  return views.find((view) => view.id === lastViewId) ?? views[0] ?? null
}

/**
 * Whether selecting View `id` has to be sent to main (`setLastView`). Compared with the **stored**
 * `lastViewId`, not the resolved active View: with a dangling or `null` id the first View is shown
 * by fallback (VIEW-6), and choosing it must still be stored, or the app would not reopen on it
 * once another View is added in front of it.
 */
export function selectionNeedsStore(lastViewId: string | null, id: string): boolean {
  return lastViewId !== id
}

/**
 * A new View laid out as `preset`, every other field at its schema default — parsed rather than
 * spelled out, so the defaults have one home (`ViewSchema`). Every cell is empty unless `cameraIds`
 * is given, in which case they fill the cells in order (see {@link assignCameras}).
 */
export function createViewFromPreset(
  id: string,
  name: string,
  preset: LayoutPreset,
  cameraIds: readonly string[] = [],
): View {
  const view = ViewSchema.parse({
    id,
    name,
    cols: preset.cols,
    rows: preset.rows,
    cells: presetCells(preset),
  })
  // Assigned after the parse, so the cells are already in canonical order (row, then column) and
  // "in order" means reading order whatever order the preset listed them in. Parsed again so the
  // result is still a View the schema vouches for.
  return ViewSchema.parse({ ...view, cells: assignCameras(view.cells, cameraIds) })
}

/** Presets whose cells are all 1×1, smallest first (by slot count, then list order). */
const UNIFORM_PRESETS: readonly LayoutPreset[] = LAYOUT_PRESETS.filter((preset) =>
  preset.cells.every((cell) => cell.colSpan === 1 && cell.rowSpan === 1),
).toSorted((a, b) => a.cols * a.rows - b.cols * b.rows)

/** The name the "Create a View" button gives the first View. */
export const STARTER_VIEW_NAME = 'View 1'

/**
 * The cameras "Create a View" fills the first View with, in order (VIEW-4): the camera list's order
 * in Protect mode (`sortCameras`), and in RTSP streams mode the streams in name order, the Streams
 * screen's own order (`sortStreams`, RTSP-1/RTSP-4). The inventory is the streams in RTSP mode.
 */
export function starterCameraIds(cameras: readonly Camera[], mode: AppMode | undefined): string[] {
  const ordered =
    mode === 'rtsp'
      ? sortStreams(cameras.map((camera) => ({ id: camera.id, name: cameraDisplayName(camera) })))
      : sortCameras(cameras)
  return ordered.map((camera) => camera.id)
}

/**
 * The layout for a first View showing `cameraCount` cameras: the smallest uniform preset with a slot
 * for each of them, or the largest one (4×4) when there are more cameras than any preset has slots.
 * Spanned presets are left out — a starter View has no camera that matters more than the others.
 */
export function starterPreset(cameraCount: number): LayoutPreset {
  const fits = UNIFORM_PRESETS.find((preset) => preset.cols * preset.rows >= cameraCount)
  // `LAYOUT_PRESETS` always has uniform presets (the unit test checks it); the default is the belt.
  return fits ?? UNIFORM_PRESETS[UNIFORM_PRESETS.length - 1] ?? DEFAULT_LAYOUT_PRESET
}

/**
 * Where the active View goes when View `id` is deleted (VIEW-4/6): the View after it, or the one
 * before it when it was last, or `null` when it was the only one. The neighbour rather than the
 * first View, so deleting from the middle of a long list leaves the user where they were. Within its
 * own group first (DEV-3), then any other View.
 */
export function neighbourAfterDelete(
  views: readonly View[],
  id: string,
  personalViewIds?: readonly string[],
): string | null {
  const personal = isPersonalView(id, personalViewIds)
  const group = views.filter((view) => isPersonalView(view.id, personalViewIds) === personal)
  const index = group.findIndex((view) => view.id === id)
  if (index === -1) return null
  const next = group[index + 1] ?? group[index - 1] ?? views.find((view) => view.id !== id)
  return next?.id ?? null
}

/** DEV-3: one of the two lists a server shows, with where it starts in the whole list. */
export interface ViewGroup {
  readonly scope: ViewScope
  readonly views: readonly View[]
  /** The index of its first View in the whole list: the number keys count through both groups. */
  readonly start: number
}

/** The global Views, then this device's own; `null` on the desktop, which has one plain list. */
export function viewGroups(
  views: readonly View[],
  personalViewIds: readonly string[] | undefined,
): readonly ViewGroup[] | null {
  if (personalViewIds === undefined) return null
  const own = (view: View): boolean => isPersonalView(view.id, personalViewIds)
  const global = views.filter((view) => !own(view))
  return [
    { scope: 'global', views: global, start: 0 },
    { scope: 'personal', views: views.filter(own), start: global.length },
  ]
}

// -------------------------------------------------------------------------------------------------
// Selectors and hooks

/** Stable empty list, so a selector cannot hand React a new `[]` on every render. */
const NO_VIEWS: readonly View[] = []

/** Every View, in the user's order. Empty until the first load. */
export function selectViews(state: Pick<AppStoreState, 'settings'>): readonly View[] {
  return state.settings?.views ?? NO_VIEWS
}

/** The View to show, with the VIEW-6 fallback. `null` before the first load or with no Views. */
export function selectActiveView(state: Pick<AppStoreState, 'settings'>): View | null {
  const settings = state.settings
  return settings === null ? null : resolveActiveView(settings.views, settings.lastViewId)
}

/** The stored `lastViewId`, as is (no fallback). `null` before the first load. */
export function selectLastViewId(state: Pick<AppStoreState, 'settings'>): string | null {
  return state.settings?.lastViewId ?? null
}

/** VIEW-9: the stored `defaultViewId`, as is. `null` before the first load or with no default. */
export function selectDefaultViewId(state: Pick<AppStoreState, 'settings'>): string | null {
  return state.settings?.defaultViewId ?? null
}

/** React hook: the stored `defaultViewId` (see {@link selectDefaultViewId}). */
export function useDefaultViewId(): string | null {
  return useAppStore(selectDefaultViewId)
}

/**
 * VIEW-9: what the View editor's default button sends for View `id`: `null` (clear) when `id` is
 * the default already, `id` otherwise. The button is a toggle ("Make default" / "Default").
 */
export function defaultAfterToggle(defaultViewId: string | null, id: string): string | null {
  return defaultViewId === id ? null : id
}

/** React hook: the stored `lastViewId` (see {@link selectLastViewId}). */
export function useLastViewId(): string | null {
  return useAppStore(selectLastViewId)
}

/** React hook: every View. Re-renders only when the list itself changes. */
export function useViews(): readonly View[] {
  return useAppStore(selectViews)
}

/** React hook: the active View (VIEW-6 fallback applied). */
export function useActiveView(): View | null {
  return useAppStore(selectActiveView)
}

/** React hook: `AppState.personalViewIds`; `undefined` on the desktop (./access.ts). */
export function usePersonalViewIds(): readonly string[] | undefined {
  return useAppStore((state) => state.personalViewIds)
}

/** React hook: whether this device may change View `id`. */
export function useMayEditView(id: string): boolean {
  return useAppStore((state) => mayEditView(id, state.personalViewIds))
}

// -------------------------------------------------------------------------------------------------
// Actions

/** What a View action answers with: the new `AppState`, or why nothing changed. */
export type ViewResult = Promise<IpcResult<AppState>>

/** What `updateView`'s updater may return: the new View, or a layout operation's result as is. */
export type ViewUpdate = View | LayoutResult<View>

const NOT_LOADED = 'Views are not loaded yet.'

let queue: Promise<unknown> = Promise.resolve()

/** Runs `task` after every mutation queued before it (see the header). Never rejects the chain. */
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task)
  queue = run.catch(() => undefined)
  return run
}

interface CurrentViews {
  readonly views: readonly View[]
  readonly lastViewId: string | null
  /** MODE-4: main refuses a change whose mode is no longer the stored one. */
  readonly mode: AppMode
  readonly personalViewIds: readonly string[] | undefined
}

/** The stored Views as they are right now, or `null` before the first load. */
function current(): CurrentViews | null {
  const { settings, personalViewIds } = useAppStore.getState()
  if (settings === null) return null
  const { views, lastViewId, mode } = settings
  return { views, lastViewId, mode, personalViewIds }
}

function notFound(id: string): IpcResult<never> {
  return ipcFail('not-found', `There is no View with id ${JSON.stringify(id)}.`)
}

/** What a mutation sends. `lastViewId` absent leaves the active View as it is. */
interface PlannedChange {
  readonly change: ViewChange
  readonly lastViewId?: string | null
}

/**
 * One queued mutation: read the current Views, let `plan` compute the change (or refuse), send it.
 * `plan` runs inside the queue, so it always sees the result of the mutation before it.
 */
function mutate(plan: (now: CurrentViews) => PlannedChange | IpcResult<never>): ViewResult {
  return enqueue(async () => {
    const now = current()
    if (now === null) return ipcFail('not-ready', NOT_LOADED, { retryable: true })
    const next = plan(now)
    if ('ok' in next) return next
    return useAppStore.getState().changeViews({ ...next, mode: now.mode })
  })
}

/** A mutation of one View that has to exist. */
function mutateView(
  id: string,
  plan: (view: View, now: CurrentViews) => PlannedChange | IpcResult<never>,
): ViewResult {
  return mutate((now) => {
    const view = now.views.find((candidate) => candidate.id === id)
    return view === undefined ? notFound(id) : plan(view, now)
  })
}

/** A deep copy under a new id, so nothing done to the copy can reach the original. */
function addCopy(view: View, name: string, scope: ViewScope, after: string | null): PlannedChange {
  const copy: View = { ...structuredClone(view), id: crypto.randomUUID(), name }
  return { change: { kind: 'add', scope, view: copy, after }, lastViewId: copy.id }
}

export const viewsActions = {
  /**
   * VIEW-3: a new View laid out as `preset` (2×2 by default), last in its scope's list and made
   * active: creating a View is always followed by looking at it, or editing it. Its cells are empty,
   * or filled one camera each from `cameraIds` in order (`assignCameras`); the Live screen's "Create
   * a View" passes the inventory in the camera list's order to make a first View that shows something.
   */
  createView(
    name: string,
    preset?: LayoutPreset,
    cameraIds?: readonly string[],
    scope: ViewScope = 'global',
  ): ViewResult {
    return mutate(() => {
      const view = createViewFromPreset(
        crypto.randomUUID(),
        name.trim(),
        preset ?? DEFAULT_LAYOUT_PRESET,
        cameraIds,
      )
      return { change: { kind: 'add', scope, view, after: null }, lastViewId: view.id }
    })
  },

  /** VIEW-3. The name is trimmed; an empty one is refused at the IPC boundary (`ViewSchema`). */
  renameView(id: string, name: string): ViewResult {
    return mutateView(id, (base) => ({
      change: { kind: 'update', base, view: { ...base, name: name.trim() } },
    }))
  },

  /** VIEW-3: a copy right after the original, made active so the user is looking at the copy. */
  duplicateView(id: string): ViewResult {
    return mutateView(id, (view, { personalViewIds }) =>
      addCopy(
        view,
        `${view.name} copy`,
        isPersonalView(id, personalViewIds) ? 'personal' : 'global',
        id,
      ),
    )
  },

  /** DEV-3: a copy with the same name at the end of the other list, made active. */
  copyView(id: string, scope: ViewScope): ViewResult {
    return mutateView(id, (view) => addCopy(view, view.name, scope, null))
  },

  /** VIEW-3. Deleting the View on screen moves to its neighbour (`neighbourAfterDelete`). */
  deleteView(id: string): ViewResult {
    return mutateView(id, (_view, { views, lastViewId, personalViewIds }) => ({
      change: { kind: 'delete', id },
      ...(resolveActiveView(views, lastViewId)?.id === id
        ? { lastViewId: neighbourAfterDelete(views, id, personalViewIds) }
        : {}),
    }))
  },

  /**
   * VIEW-3: move the View at index `from` to index `to`, both in the whole list and in the same
   * scope (DEV-3). The active View does not change.
   */
  reorderViews(from: number, to: number): ViewResult {
    return mutate(({ views, personalViewIds }) => {
      const moved = views[from]
      const target = views[to]
      const personal = (view: View): boolean => isPersonalView(view.id, personalViewIds)
      if (moved === undefined || target === undefined || personal(moved) !== personal(target)) {
        return ipcFail('bad-request', `Cannot move View ${String(from)} to ${String(to)}.`)
      }
      const next = views.toSpliced(from, 1)[to]
      const before = next !== undefined && personal(next) === personal(moved) ? next.id : null
      return { change: { kind: 'move', id: moved.id, before } }
    })
  },

  /**
   * Any change to one View as stored now: a layout operation, a cell edit, the fit, the gap.
   * `updater` gets a copy of it and returns the new one, or a `LayoutResult` straight from
   * ./viewLayout, so `updateView(id, (v) => mergeCells(v, rect))` works and a refused merge comes
   * back as a `bad-request` carrying the operation's own reason. The id cannot be changed here.
   */
  updateView(id: string, updater: (view: View) => ViewUpdate): ViewResult {
    return mutateView(id, (base) => {
      // A copy: an updater that edits its argument in place must not change the app store's View
      // before main has accepted the result (rule 3 in src/shared/ipc.ts).
      const update = updater(structuredClone(base))
      let next: View
      if ('ok' in update) {
        if (!update.ok) return ipcFail('bad-request', update.reason)
        next = update.view
      } else {
        next = update
      }
      return { change: { kind: 'update', base, view: { ...next, id } } }
    })
  },

  /**
   * The View editor's Save: `view`, made from `base`. Refused when what is stored by then is not
   * `base` any more, so another device's change is never undone.
   */
  saveView(base: View, view: View): ViewResult {
    return mutate(() => ({ change: { kind: 'update', base, view: { ...view, id: base.id } } }))
  },

  /**
   * VIEW-4/6: switch Views. Sends only the id (`setLastView`), not the list. Queued like the rest,
   * so a switch made right after a delete is checked against the list without the deleted View.
   */
  setActiveView(id: string): ViewResult {
    return enqueue(async () => {
      const now = current()
      if (now === null) return ipcFail('not-ready', NOT_LOADED, { retryable: true })
      if (!now.views.some((view) => view.id === id)) return notFound(id)
      return useAppStore.getState().setLastView(id, now.mode)
    })
  },

  /**
   * VIEW-9: make View `id` the default, or clear the default with `null`. Sends only the id
   * (`setDefaultView`) and acts at once, not with the editor's Save. Queued like the rest, so it is
   * checked against the list as the mutations before it left it. Deleting the default View needs
   * nothing from here: main clears the default in the same write (`withViewsOf`).
   */
  setDefaultView(id: string | null): ViewResult {
    return enqueue(async () => {
      const now = current()
      if (now === null) return ipcFail('not-ready', NOT_LOADED, { retryable: true })
      if (id !== null && !now.views.some((view) => view.id === id)) return notFound(id)
      return useAppStore.getState().setDefaultView(id, now.mode)
    })
  },
} as const
