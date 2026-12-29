// The View editor (P3.3; VIEW-1, VIEW-2, VIEW-3, VIEW-5, VIEW-7; P3.7, QUAL-2/3/5): create, rename,
// duplicate, delete and reorder Views, change a View's layout, aspect, gap, fit and grid / fill
// quality, assign cameras to its cells by drag-and-drop or a picker, and set a cell's quality. The Live screen shows it in place of the switcher and grid
// while editing (`LiveScreen`), so the `1`–`9` shortcuts are off while it is up.
//
// **Editing model.** The editor edits a *draft* copy of one View in React state; every change to
// layout, cells or settings is a pure function on the draft (./editorModel, @shared/viewLayout).
//  - **Save** validates the draft (`validateDraft`: name trimmed, `ViewSchema`) and sends it with
//    `viewsActions.updateView`; a refusal is shown inline (role=alert). **Discard** resets the draft
//    to the stored View.
//  - If the stored View changes while the draft is clean, the draft follows it (`syncDraft`).
//  - Another device (OverWatch Server) can change or delete the View under unsaved changes. The draft
//    then stays on screen with a line saying so, and Save is refused (`saveView`); Discard goes to
//    what is stored now, or, for a deleted View, to the first one.
//  - **Two groups** (DEV-3). On a server the list is "Global" and "Personal", each with its own "+",
//    and "Copy to personal" / "Copy to global" sits under Duplicate. A View-only device gets the
//    Personal group alone: `views` here is only what this device may change.
//  - Leaving the View (another View in the list, New View, Close) with unsaved changes asks first,
//    in the app's own dialog (ui/ConfirmDialog; "Discard changes" / "Keep editing"). The dialog is
//    asynchronous, so the answer is acted on only if this editor is still the one on screen
//    (`alive`: it is keyed by View, so a View that went away meanwhile drops the answer).
//    So does leaving the Live screen: the draft reports its dirty flag to `unsavedGuard`, which the
//    app's nav and a `beforeunload` listener consult (App). Which View is open is App's state
//    (`viewId` / `onOpen`), so coming back to Live reopens the editor on it.
//  - List operations — new, duplicate, delete, reorder — act on the stored Views at once through
//    `viewsActions`. Duplicate is disabled while the draft is dirty (it would copy the stored View,
//    not what is on screen); Delete asks for confirmation (the same dialog), and moves the editor
//    to the neighbour (`neighbourAfterDelete`) as it sends the delete, so it never lands on the
//    first View meanwhile.
//
// Layout (P3.8: each action sits by what it acts on; UX polish 2026-11-17: the canvas is the hero).
// On the left, the list of Views (reorder on each row) with a footer pinned under it: the app-wide
// "Launch in full screen" checkbox (WIN-3), New View, and Duplicate / Delete for the View being
// edited. Make default (VIEW-9) sits on its own row in the header, under the name: a toggle that
// reads "Default" (`aria-pressed`) on the default View, and the default View carries a star in the
// list. The checkbox and Make default act
// at once, like Duplicate, not with the draft's Save. In the middle, only what the canvas needs around
// it: a compact header (the name, the Grid controls — Layout, Columns, Rows — and Close at the far
// right), the canvas, and the save bar under it — the draft's state ("Unsaved changes" / "All
// changes saved") with Discard and Save, and beside the state the last error or, failing that, the
// note of what the last edit cost (cameras lost to a merge or a layout change). The save bar is
// always rendered so the canvas never jumps. It is where every failure is reported — a refused
// Save, a merge or split, and the list footer's New / Duplicate / Delete and the reorder buttons —
// on one line (full text in its tooltip).
// On the right, a tabbed panel over the camera palette. **View** holds the View's Display and
// Quality settings, both folded when the editor opens; **Cell** holds what acts on the selection
// (F1.0.2-2): the count of selected cells, Merge / Split / Clear cameras (./CellActions; a button
// that cannot act says why in its tooltip, `toolbarTitles`), then the cell inspector. Both panels
// stay mounted (the inactive one `hidden`), so a change of tab loses no local state. Every change
// to a non-empty selection brings the Cell tab forward (`tabAfterSelect`, ./editorTabs); the user
// can go back to the View tab, which stays until the selection changes again.
// The palette stays under the tabs in both, since it is the drag source, and scrolls on its own.
// Each cell with a camera shows its head camera's snapshot behind the name (P5.2, VIEW-3), read
// from and fetched into the cache the Cameras tab shares (state/thumbnailsStore); which image and
// what to fetch are ./editorThumbnails.
// So does each palette entry, from the same cache, without fetching anything for it.
// **By finger** (`useCoarsePointer`): a tap on a palette camera puts it in the one selected cell
// (`placeBlocked` says what is missing otherwise), and the inspector offers "Swap with". In portrait
// the canvas is on top with the list and the side panel under it, and the save bar sits above the
// canvas, clear of the on-screen keyboard (viewEditor.css).
// The subcomponents (EditorCanvas, EditorSettings, ui/Tabs, CellInspector, CameraPalette)
// only turn events into calls; the decisions are in ./editorModel, ./editorThumbnails,
// ./editorTabs and ./viewEditorHelpers, pure and tested.
import { useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'
import type { AppState, Camera } from '@shared/ipc'
import type { View } from '@shared/models'
import type { ViewScope } from '@shared/viewChanges'
import { resolveGridQuality } from '@shared/quality'
import { mergeCells, splitCell } from '@shared/viewLayout'
import {
  copyTarget,
  isPersonalView,
  mayEditScope,
  mayEditView,
  serverApi,
} from '../../state/access'
import { useAppStore } from '../../state/appStore'
import {
  forgetFailed,
  requestCameras,
  requestPackages,
  useThumbnails,
} from '../../state/thumbnailsStore'
import { LEAVE_PROMPT, setUnsaved } from '../../state/unsavedGuard'
import {
  defaultAfterToggle,
  neighbourAfterDelete,
  useDefaultViewId,
  useViews,
  usePersonalViewIds,
  viewGroups,
  viewsActions,
  type ViewResult,
} from '../../state/viewsStore'
import { confirmDialog } from '../../ui/ConfirmDialog'
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CopyIcon,
  GridIcon,
  PlusIcon,
  StarIcon,
  TrashIcon,
  UndoIcon,
  XIcon,
} from '../../ui/icons'
import { setCellQuality } from '../quality/qualityChoice'
import { CameraPalette } from './CameraPalette'
import { CellActions } from './CellActions'
import { CellInspector } from './CellInspector'
import { ViewGroupSection } from '../viewSwitcher/ViewGroupSection'
import { viewItemName } from '../viewSwitcher/switcherPrefs'
import { isTextEntryTarget, keyEventTarget } from '../viewSwitcher/viewShortcut'
import { StatusLine } from '../../ui/StatusLine'
import { tabId, tabPanelId, Tabs } from '../../ui/Tabs'
import { useCoarsePointer } from '../../ui/useCoarsePointer'
import { EditorCanvas } from './EditorCanvas'
import {
  EDITOR_TAB_LABELS,
  EDITOR_TABS,
  INITIAL_GROUPS,
  tabAfterSelect,
  toggleGroup,
  type EditorTab,
  type OpenGroups,
  type ViewSettingsGroup,
} from './editorTabs'
import {
  cellCameraIcon,
  cellSnapshot,
  editorRetryPlan,
  editorSnapshotPlan,
  inUseRefs,
  paletteSnapshots,
  snapshotCameras,
} from './editorThumbnails'
import {
  addCellCamera,
  cameraChoices,
  dropCameraOnCell,
  isDraftDirty,
  mergeDropsCameras,
  moveCellCamera,
  removeCellCamera,
  selectionActions,
  selectionRect,
  setCellCameras,
  setCellMotionHold,
  setCellMotionSwitch,
  setCellMotionTriggers,
  setCellRotation,
  setCellSmartDetectTypes,
  swapCellContents,
  validateDraft,
  type Slot,
} from './editorModel'
import { EditorGridSettings, EditorViewSettings } from './EditorSettings'
import {
  layoutLossNote,
  mergeLossNote,
  nextViewName,
  placeBlocked,
  placeLossNote,
  startDraft,
  swapChoices,
  syncDraft,
  toolbarTitles,
  VIEW_CHANGED_ELSEWHERE,
  VIEW_DELETED_ELSEWHERE,
  type DraftState,
} from './viewEditorHelpers'
import './viewEditor.css'

export interface ViewEditorProps {
  /** The View being edited. If it no longer exists, the first View is shown instead. */
  readonly viewId: string
  /** Switch the editor to another View (the id is kept by App, see the header). */
  readonly onOpen: (id: string) => void
  readonly onClose: () => void
}

export function ViewEditor({ viewId, onOpen, onClose }: ViewEditorProps): JSX.Element {
  const allViews = useViews()
  const personalViewIds = usePersonalViewIds()
  const views = useMemo(
    () => allViews.filter((view) => mayEditView(view.id, personalViewIds)),
    [allViews, personalViewIds],
  )
  const cameras = useAppStore((s) => s.cameras)
  // A failed Delete, shown by the editor it moved back to (`initialError`).
  const [deleteError, setDeleteError] = useState<string | null>(null)
  // Which of the View tab's groups are open (P7.1, ./editorTabs). Held here, above the per-View
  // DraftEditor, so it lasts while the editor stays open and starts with both folded when it opens.
  const [openGroups, setOpenGroups] = useState<OpenGroups>(INITIAL_GROUPS)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  // Whether the draft on screen has unsaved changes (DraftEditor says).
  const [dirty, setDirty] = useState(false)
  // A View deleted elsewhere falls back to the first one rather than leaving the editor on nothing.
  // But unsaved changes keep the View they belong to on screen, as it was last seen (`shown`).
  const find = (id: string | undefined): View | undefined => views.find((view) => view.id === id)
  const [shown, setShown] = useState<View | null>(null)
  const saved = find(viewId) ?? (dirty ? (find(shown?.id) ?? shown) : null) ?? views[0] ?? null
  if (saved !== shown) setShown(saved)
  const missing = saved !== null && find(saved.id) === undefined

  const open = (id: string): void => {
    setDeleteError(null)
    onOpen(id)
  }

  /**
   * Deletes `id` (already confirmed). The editor moves to the neighbour first, so the list never
   * briefly falls back to the first View; a refusal moves it back and shows why. Nothing happens
   * after the answer if the editor has gone meanwhile (closed, or the user left Live).
   */
  const remove = (id: string): void => {
    open(neighbourAfterDelete(views, id, personalViewIds) ?? id)
    // Deleted here, on purpose: its unsaved changes are not to be kept.
    setDirty(false)
    void viewsActions.deleteView(id).then((result) => {
      if (!mounted.current || result.ok) return
      setDirty(dirty)
      onOpen(id)
      setDeleteError(result.error.message)
    })
  }

  if (saved === null) {
    return <NoViewsToEdit views={allViews} onOpen={open} onClose={onClose} />
  }
  // Keyed by View: switching Views starts a fresh draft, selection and messages.
  return (
    <DraftEditor
      key={saved.id}
      saved={saved}
      missing={missing}
      onDirtyChange={setDirty}
      views={views}
      allViews={allViews}
      personalViewIds={personalViewIds}
      cameras={cameras}
      initialError={deleteError}
      openGroups={openGroups}
      onToggleGroup={(group) => {
        setOpenGroups((current) => toggleGroup(current, group))
      }}
      onOpen={open}
      onDelete={remove}
      onClose={onClose}
    />
  )
}

/** The editor with no View left to change: only New View and Close make sense. */
function NoViewsToEdit({
  views,
  onOpen,
  onClose,
}: {
  readonly views: readonly View[]
  readonly onOpen: (id: string) => void
  readonly onClose: () => void
}): JSX.Element {
  const [error, setError] = useState<string | null>(null)
  // Guards against a double click making two Views; on success this unmounts (there is a View).
  const [pending, setPending] = useState(false)
  const busy = useRef(false)
  // DEV-3: a View-only device has only its own Views here.
  const scope: ViewScope = mayEditScope('global') ? 'global' : 'personal'
  const create = (): void => {
    if (busy.current) return
    busy.current = true
    setPending(true)
    setError(null)
    const making = viewsActions.createView(nextViewName(views), undefined, undefined, scope)
    void making.then((result) => {
      if (!result.ok) {
        busy.current = false
        setPending(false)
        setError(result.error.message)
        return
      }
      const id = result.value.settings.lastViewId
      if (id !== null) onOpen(id)
    })
  }
  return (
    <section className="viewEditor" aria-label="View editor">
      <div className="emptyState">
        <span className="emptyState__icon" aria-hidden="true">
          <GridIcon />
        </span>
        <h3 className="emptyState__title">No Views</h3>
        <p className="emptyState__hint">
          {scope === 'global'
            ? 'Every View has been deleted. Make a new one to start again, or close the editor.'
            : 'There are no Views just for this device. Make one, or close the editor.'}
        </p>
        <div className="emptyState__actions">
          <button
            type="button"
            className="button button--primary"
            disabled={pending}
            onClick={create}
          >
            <PlusIcon />
            {scope === 'global' ? 'New View' : 'New personal View'}
          </button>
          <button type="button" className="button button--ghost" onClick={onClose}>
            <XIcon />
            Close
          </button>
        </div>
        {error === null ? null : (
          <StatusLine kind="error" role="alert">
            {error}
          </StatusLine>
        )}
      </div>
    </section>
  )
}

interface DraftEditorProps {
  /** The stored View being edited. */
  readonly saved: View
  /** Another device deleted it; `saved` is how it last was. */
  readonly missing: boolean
  /** Told whether the draft has unsaved changes. Stable. */
  readonly onDirtyChange: (dirty: boolean) => void
  /** The Views this device may change: the editor's list. */
  readonly views: readonly View[]
  /** Every View: what a new name must differ from, and what positions count in. */
  readonly allViews: readonly View[]
  /** DEV-3; absent on the desktop. */
  readonly personalViewIds: readonly string[] | undefined
  readonly cameras: readonly Camera[]
  /** An error to open with (a failed Delete of this View). */
  readonly initialError: string | null
  /** Which of the View tab's groups are open, and how to fold one (kept by ViewEditor). */
  readonly openGroups: OpenGroups
  readonly onToggleGroup: (group: ViewSettingsGroup) => void
  /** Switch the editor to another View (no questions asked; the caller already asked). */
  readonly onOpen: (id: string) => void
  /** Delete this View (already confirmed); the caller moves the editor and reports a refusal. */
  readonly onDelete: (id: string) => void
  readonly onClose: () => void
}

/** The anchor and the current corner of a selection, both slots; the rect is `selectionRect`. */
interface Selection {
  readonly anchor: Slot
  readonly focus: Slot
}

function DraftEditor({
  saved,
  missing,
  onDirtyChange,
  views,
  allViews,
  personalViewIds,
  cameras,
  initialError,
  openGroups,
  onToggleGroup,
  onOpen,
  onDelete,
  onClose,
}: DraftEditorProps): JSX.Element {
  const nameId = useId()
  const panelId = useId()
  // Which side panel tab is open (./editorTabs). A fresh editor (another View) starts on View.
  const [tab, setTab] = useState<EditorTab>('view')
  // Whether this editor — keyed by View — is still on screen, for answers that arrive later (the
  // confirm dialog's): the View may have been deleted, or the editor closed, while it was open.
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const [state, setState] = useState<DraftState>(() => startDraft(saved))
  const [selection, setSelection] = useState<Selection | null>(null)
  // The latest selection, also between renders: two pointer enters of a fast drag can arrive before
  // React re-renders, and the second must extend from the first, not from the rendered selection.
  const selectionRef = useRef<Selection | null>(null)
  useEffect(() => {
    selectionRef.current = selection
  }, [selection])
  // `Esc` clears the selection; the tab stays as it is (./editorTabs). Not while typing in a
  // field, and not while a dialog is open: there `Esc` is the field's or the dialog's.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.ctrlKey || event.metaKey || event.altKey) return
      if (isTextEntryTarget(keyEventTarget(event.target))) return
      if (document.querySelector('dialog[open]') !== null) return
      setSelection(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])
  // A non-error remark about the last edit (cameras lost to a merge or a layout change).
  const [note, setNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(initialError)
  // A failed Delete of the only View does not remount this editor (the key stays), so a new
  // `initialError` is picked up here too.
  const [seenInitialError, setSeenInitialError] = useState(initialError)
  if (initialError !== seenInitialError) {
    setSeenInitialError(initialError)
    if (initialError !== null) setError(initialError)
  }
  const [pending, setPending] = useState(false)
  // Bumped whenever the draft goes back to the stored View (Discard, or following it), so the
  // View tab's settings drop local state such as their custom-aspect mode.
  const [resetCount, setResetCount] = useState(0)

  // Follow the stored View while the draft is clean (header). Adjusting state during render, not
  // in an effect, so the stale draft is never painted.
  const synced = syncDraft(state, saved)
  if (synced !== state) {
    setState(synced)
    if (synced.draft === saved) setResetCount((n) => n + 1)
  }
  const draft = synced.draft
  const dirty = useMemo(() => isDraftDirty(saved, draft), [saved, draft])
  const choices = useMemo(() => cameraChoices(cameras), [cameras])
  // VIEW-9 / WIN-3: the list footer's two settings, as stored.
  const defaultViewId = useDefaultViewId()
  const isDefault = defaultViewId === saved.id
  const launchFullScreen = useAppStore((s) => s.settings?.ui.launchFullScreen ?? false)
  const setLaunchFullScreen = useAppStore((s) => s.setLaunchFullScreen)
  const launchFullScreenId = useId()
  const browser = serverApi() !== null
  const coarse = useCoarsePointer()
  // QUAL-1's defaults, for the inspector's "View default (X)". `undefined` before settings load.
  const streams = useAppStore((s) => s.settings?.streams)

  // VIEW-3 (P5.2): each cell's head camera's snapshot, from the cache the Cameras tab shares. The
  // plan is every head camera with no entry yet; it re-runs whenever the cells, the cameras or the
  // cache change (opening a View, a drop, a picker change, a swap, a layout change), and marking
  // the cameras in flight first is what keeps it from asking twice. Nothing on a timer, never
  // `highQuality`, never a stream (QUAL-8).
  // A camera a Cameras-tab load in flight covers is left to it. The editor asks for the snapshot
  // only, never the feed state. Opening the editor tries each failed / unavailable head camera once
  // more (`editorRetryPlan`, computed once per mount, so a draft change never retries).
  // RTSP streams mode has no snapshots (MODE-4, RTSP-3): the rules get no camera, so nothing is
  // asked and every cell stays text-only.
  const appMode = useAppStore((s) => s.settings?.mode)
  const snapshotSources = useMemo(() => snapshotCameras(cameras, appMode), [cameras, appMode])
  const thumbnailEntries = useThumbnails((s) => s.thumbnails.entries)
  const thumbnailLoad = useThumbnails((s) => s.thumbnails.load)
  const packageSnapshots = useThumbnails((s) => s.packages)
  const [retryPlan] = useState(() => {
    const { thumbnails, packages } = useThumbnails.getState()
    return editorRetryPlan(saved.cells, snapshotSources, thumbnails.entries, packages)
  })
  useEffect(() => {
    forgetFailed(retryPlan)
  }, [retryPlan])
  const snapshotPlan = useMemo(
    () =>
      editorSnapshotPlan(
        draft.cells,
        snapshotSources,
        thumbnailEntries,
        packageSnapshots,
        thumbnailLoad,
      ),
    [draft.cells, snapshotSources, thumbnailEntries, packageSnapshots, thumbnailLoad],
  )
  useEffect(() => {
    requestCameras(snapshotPlan.cameraIds, { streams: false })
    requestPackages(snapshotPlan.packageIds)
  }, [snapshotPlan])
  // Palette entries heading a cell are marked with a green check (VIEW-3), live with every draft change.
  const inUse = useMemo(() => inUseRefs(draft.cells), [draft.cells])
  const cellSnapshots = useMemo(
    () =>
      draft.cells.map((cell) =>
        cellSnapshot(cell, snapshotSources, thumbnailEntries, packageSnapshots),
      ),
    [draft.cells, snapshotSources, thumbnailEntries, packageSnapshots],
  )
  // RTSP-4: no snapshots in RTSP mode, so each cell holding a camera draws the camera icon instead.
  const cellCameraIcons = useMemo(
    () => draft.cells.map((cell) => cellCameraIcon(cell, cameras, appMode)),
    [draft.cells, cameras, appMode],
  )
  // The palette's thumbnails: whatever the cache holds already, nothing fetched for them.
  const paletteImages = useMemo(
    () =>
      paletteSnapshots(
        choices.map((choice) => choice.ref),
        snapshotSources,
        thumbnailEntries,
        packageSnapshots,
      ),
    [choices, snapshotSources, thumbnailEntries, packageSnapshots],
  )

  // Tell the app shell, so leaving Live or closing the window asks first (unsavedGuard).
  useEffect(() => {
    setUnsaved(dirty)
    onDirtyChange(dirty)
  }, [dirty, onDirtyChange])
  useEffect(
    () => () => {
      setUnsaved(false)
      onDirtyChange(false)
    },
    [onDirtyChange],
  )

  const rect =
    selection !== null && inGrid(draft, selection.anchor) && inGrid(draft, selection.focus)
      ? selectionRect(draft, selection.anchor, selection.focus)
      : null
  const actions = rect === null ? null : selectionActions(draft, rect)
  const selectedIndexes = actions?.cellIndexes ?? []
  const inspected =
    selectedIndexes.length === 1 ? (draft.cells[selectedIndexes[0] ?? -1] ?? null) : null
  const inspectedIndex = inspected === null ? -1 : (selectedIndexes[0] ?? -1)

  /** Replace the draft. Every edit clears the last note and error: they were about something else. */
  const edit = (next: View): void => {
    setState({ base: synced.base, draft: next })
    setNote(null)
    setError(null)
  }

  /** A layout change: the old selection no longer names the same cells. */
  const editLayout = (next: View, lost: number): void => {
    edit(next)
    setSelection(null)
    setNote(layoutLossNote(lost))
  }

  /** Runs a stored-Views action, showing its failure; `then` gets the new state on success. */
  const run = (action: ViewResult, then?: (state: AppState) => void): void => {
    setPending(true)
    setError(null)
    // The note was about the last edit; a Save or a list action moves on from it.
    setNote(null)
    void action.then((result) => {
      setPending(false)
      if (!result.ok) {
        setError(result.error.message)
        return
      }
      then?.(result.value)
    })
  }

  /**
   * Whether it is fine to leave this draft: clean, or the user agrees to lose the changes. `false`
   * too when this editor went away while the dialog was open (the View was deleted underneath, or
   * something else closed the editor): there is nothing left to leave.
   */
  const mayLeave = async (): Promise<boolean> => {
    if (!dirty) return true
    // The app nav's prompt (state/unsavedGuard.ts), naming the View since here it is known.
    const agreed = await confirmDialog({
      ...LEAVE_PROMPT,
      message: `Your changes to "${saved.name}" have not been saved.`,
    })
    return agreed && alive.current
  }

  /** Runs `then` once it is fine to leave the draft (asking first when it is dirty). */
  const leaveThen = (then: () => void): void => {
    void mayLeave().then((ok) => {
      if (ok) then()
    })
  }

  const openOther = (id: string): void => {
    if (id === saved.id) return
    leaveThen(() => {
      onOpen(id)
    })
  }

  const openNewState = (next: AppState): void => {
    if (next.settings.lastViewId !== null) onOpen(next.settings.lastViewId)
  }

  // Said before Save is tried, while there is no other line to show, and again when it is.
  const elsewhere = missing
    ? VIEW_DELETED_ELSEWHERE
    : synced.base !== saved && !pending
      ? VIEW_CHANGED_ELSEWHERE
      : null

  const save = (): void => {
    const result = validateDraft(draft)
    if (!result.ok) {
      setError(result.reason)
      return
    }
    // The normalised draft, so the store's answer matches it and the draft follows (`syncDraft`).
    setState({ base: synced.base, draft: result.view })
    if (elsewhere !== null) {
      setError(elsewhere)
      return
    }
    run(viewsActions.saveView(synced.base, result.view), (next) => {
      // What was typed while the save was under way is now based on what it stored.
      const stored = next.settings.views.find((view) => view.id === saved.id)
      if (stored !== undefined) setState((now) => syncDraft({ ...now, base: stored }, stored))
    })
  }

  const discard = (): void => {
    setState(startDraft(saved))
    setResetCount((n) => n + 1)
    setSelection(null)
    setNote(null)
    setError(null)
  }

  const remove = (): void => {
    void confirmDialog({
      title: `Delete "${saved.name}"?`,
      message:
        personalViewIds !== undefined && !isPersonalView(saved.id, personalViewIds)
          ? 'It goes from every device. This cannot be undone.'
          : 'This cannot be undone.',
      confirmLabel: 'Delete View',
      danger: true,
    }).then((agreed) => {
      // Still this View's editor: not deleted elsewhere or closed while the dialog was open.
      if (agreed && alive.current) onDelete(saved.id)
    })
  }

  const merge = (): void => {
    if (rect === null) return
    const lost = mergeDropsCameras(draft, rect)
    const result = mergeCells(draft, rect)
    if (!result.ok) {
      setError(result.reason)
      return
    }
    edit(result.view)
    setNote(lost > 0 ? mergeLossNote(lost) : null)
  }

  const split = (): void => {
    const index = selectedIndexes[0]
    if (index === undefined) return
    const result = splitCell(draft, index)
    if (result.ok) edit(result.view)
    else setError(result.reason)
  }

  const clearCameras = (): void => {
    edit(selectedIndexes.reduce((view, index) => setCellCameras(view, index, []), draft))
  }

  const select = (slot: Slot, extend: boolean): void => {
    const current = selectionRef.current
    const before =
      current !== null && inGrid(draft, current.anchor) && inGrid(draft, current.focus)
        ? selectionRect(draft, current.anchor, current.focus)
        : null
    const next: Selection =
      extend && current !== null && inGrid(draft, current.anchor)
        ? { anchor: current.anchor, focus: slot }
        : { anchor: slot, focus: slot }
    const nextRect =
      inGrid(draft, next.anchor) && inGrid(draft, next.focus)
        ? selectionRect(draft, next.anchor, next.focus)
        : null
    // A changed selection brings the Cell tab forward; the same one leaves the tab (./editorTabs).
    setTab((tabNow) => tabAfterSelect(tabNow, before, nextRect))
    selectionRef.current = next
    setSelection(next)
  }

  /** A palette camera was tapped: it goes in the selected cell, as if dropped there. */
  const place = (ref: string): void => {
    const blocked = placeBlocked(selectedIndexes.length)
    if (blocked === null) {
      const before = draft.cells[inspectedIndex]?.cameraIds ?? []
      edit(dropCameraOnCell(draft, inspectedIndex, ref))
      setNote(placeLossNote(before, ref))
      return
    }
    setError(null)
    setNote(blocked)
  }

  const remark = note ?? elsewhere

  const selectedCount = selectedIndexes.length
  const selectionHasCameras = selectedIndexes.some(
    (i) => (draft.cells[i]?.cameraIds.length ?? 0) > 0,
  )
  const titles = toolbarTitles({
    count: selectedCount,
    canMerge: actions?.canMerge === true,
    canSplit: actions?.canSplit === true,
    hasCameras: selectionHasCameras,
  })

  // Only the groups this device may change, as `views`; positions count in the whole list.
  const groups =
    viewGroups(allViews, personalViewIds)?.filter((group) => mayEditScope(group.scope)) ?? null
  const copyTo = copyTarget(saved.id, personalViewIds)
  const create = (scope: ViewScope): void => {
    leaveThen(() => {
      const name = nextViewName(allViews)
      run(viewsActions.createView(name, undefined, undefined, scope), openNewState)
    })
  }

  const row = (view: View, index: number, first: boolean, last: boolean): JSX.Element => (
    <li key={view.id} className="viewEditor__listRow">
      <button
        type="button"
        className="sideItem viewEditor__listItem"
        aria-pressed={view.id === saved.id}
        // VIEW-9: the default View's star is decorative, so its name says it.
        aria-label={
          view.id === defaultViewId
            ? viewItemName(view.id === saved.id && dirty ? `${draft.name} •` : view.name, true)
            : undefined
        }
        title={viewItemName(view.name, view.id === defaultViewId)}
        onClick={() => {
          openOther(view.id)
        }}
      >
        <span className="viewEditor__listItemName">
          {view.id === saved.id && dirty ? `${draft.name} •` : view.name}
        </span>
        {view.id === defaultViewId ? <StarIcon className="viewEditor__listItemDefault" /> : null}
      </button>
      <button
        type="button"
        className="button button--icon button--ghost button--sm"
        aria-label={`Move ${view.name} up`}
        title={`Move ${view.name} up`}
        disabled={first || pending}
        onClick={() => {
          run(viewsActions.reorderViews(index, index - 1))
        }}
      >
        <ChevronUpIcon />
      </button>
      <button
        type="button"
        className="button button--icon button--ghost button--sm"
        aria-label={`Move ${view.name} down`}
        title={`Move ${view.name} down`}
        disabled={last || pending}
        onClick={() => {
          run(viewsActions.reorderViews(index, index + 1))
        }}
      >
        <ChevronDownIcon />
      </button>
    </li>
  )

  return (
    <section className="viewEditor" aria-label="View editor">
      <nav className="viewEditor__list" aria-label="Views to edit">
        <h3 className="viewEditor__panelTitle viewEditor__listTitle">Views</h3>
        {groups === null ? (
          <ol className="viewEditor__listItems">
            {views.map((view, index) => row(view, index, index === 0, index === views.length - 1))}
          </ol>
        ) : (
          <div className="viewEditor__listItems">
            {groups.map((group) => (
              <ViewGroupSection key={group.scope} group={group} busy={pending} onNew={create}>
                <ol className="viewEditor__groupRows">
                  {group.views.map((view, index) =>
                    row(view, group.start + index, index === 0, index === group.views.length - 1),
                  )}
                </ol>
              </ViewGroupSection>
            ))}
          </div>
        )}
        {/* Pinned under the list: the launch setting, making a View, and the two that act on the
            one being edited. */}
        <div className="viewEditor__listFooter">
          {/* WIN-3: written at once, read at the next launch. App-wide on the desktop; on a server it is
              this device's, and a page cannot make itself full screen, so there it is focus mode. */}
          <div
            className="viewEditor__checkRow"
            title={
              browser
                ? 'Open OverWatch in focus mode every time it starts on this device.'
                : 'Open OverWatch full screen, in focus mode, every time it starts.'
            }
          >
            <input
              id={launchFullScreenId}
              type="checkbox"
              checked={launchFullScreen}
              disabled={pending}
              onChange={(event) => {
                run(setLaunchFullScreen(event.target.checked))
              }}
            />
            <label htmlFor={launchFullScreenId}>
              {browser ? 'Launch in focus mode' : 'Launch in full screen'}
            </label>
          </div>
          {groups === null ? (
            <button
              type="button"
              className="button button--primary"
              disabled={pending}
              onClick={() => {
                create('global')
              }}
            >
              <PlusIcon />
              New View
            </button>
          ) : null}
          <p className="viewEditor__listCaption" title={saved.name}>
            This View: <span className="viewEditor__listCaptionName">{saved.name}</span>
          </p>
          <div className="viewEditor__listFooterRow">
            <button
              type="button"
              className="button"
              disabled={dirty || pending}
              title={
                dirty ? 'Save or discard your changes first' : `Make a copy of "${saved.name}"`
              }
              onClick={() => {
                run(viewsActions.duplicateView(saved.id), openNewState)
              }}
            >
              <CopyIcon />
              <span className="viewEditor__listFooterLabel">Duplicate</span>
            </button>
            <button
              type="button"
              className="button button--danger"
              disabled={pending}
              title={`Delete "${saved.name}"`}
              onClick={remove}
            >
              <TrashIcon />
              <span className="viewEditor__listFooterLabel">Delete</span>
            </button>
          </div>
          {copyTo === null ? null : (
            <button
              type="button"
              className="button"
              disabled={dirty || pending}
              title={
                dirty
                  ? 'Save or discard your changes first'
                  : copyTo === 'personal'
                    ? 'Make a copy that only this device shows'
                    : 'Make a copy that every device shows'
              }
              onClick={() => {
                run(viewsActions.copyView(saved.id, copyTo), openNewState)
              }}
            >
              <CopyIcon />
              Copy to {copyTo}
            </button>
          )}
        </div>
      </nav>

      <div className="viewEditor__main">
        <header className="viewEditor__header">
          <div className="viewEditor__nameField">
            <label className="field__label" htmlFor={nameId}>
              Name
            </label>
            <input
              id={nameId}
              className="field__input viewEditor__name"
              value={draft.name}
              onChange={(event) => {
                edit({ ...draft, name: event.target.value })
              }}
            />
          </div>
          <EditorGridSettings draft={draft} onLayout={editLayout} onError={setError} />
          <button
            type="button"
            className="button button--ghost viewEditor__close"
            title="Close the editor"
            onClick={() => {
              leaveThen(onClose)
            }}
          >
            <XIcon />
            Close
          </button>
          {/* VIEW-9: a row of its own under the name, since it acts on the View being edited. */}
          <div className="viewEditor__defaultRow">
            {/* VIEW-9: a toggle. On the default View it reads "Default" and a press clears it. */}
            <button
              type="button"
              className="button button--sm viewEditor__defaultButton"
              aria-pressed={isDefault}
              disabled={pending}
              title={
                isDefault
                  ? `"${saved.name}" opens at every launch. Press to stop.`
                  : `Open "${saved.name}" at every launch`
              }
              onClick={() => {
                run(viewsActions.setDefaultView(defaultAfterToggle(defaultViewId, saved.id)))
              }}
            >
              <StarIcon />
              {isDefault ? 'Default' : 'Make default'}
            </button>
          </div>
        </header>

        <div className="viewEditor__canvasBox">
          <EditorCanvas
            view={draft}
            cameras={cameras}
            snapshots={cellSnapshots}
            cameraIcons={cellCameraIcons}
            selection={rect}
            onSelect={select}
            onExtend={(slot) => {
              select(slot, true)
            }}
            onDropCamera={(index, ref) => {
              edit(dropCameraOnCell(draft, index, ref))
            }}
            onSwapCells={(from, to) => {
              edit(swapCellContents(draft, from, to))
            }}
          />
        </div>

        {/* Always rendered, so the canvas above does not jump when the first edit is made. */}
        <footer className="viewEditor__saveBar">
          <span
            className={
              dirty
                ? 'viewEditor__saveStatus viewEditor__saveStatus--dirty'
                : 'viewEditor__saveStatus'
            }
          >
            <span className="viewEditor__saveDot" aria-hidden="true" />
            {dirty ? 'Unsaved changes' : 'All changes saved'}
          </span>
          {/* One line, so the bar's height never changes; the whole message is in the tooltip. The
              last error, or else what the last edit cost (a merge or a layout change). */}
          {error !== null ? (
            <StatusLine kind="error" role="alert" className="viewEditor__message" title={error}>
              {error}
            </StatusLine>
          ) : remark !== null ? (
            <StatusLine kind="warn" role="status" className="viewEditor__message" title={remark}>
              {remark}
            </StatusLine>
          ) : null}
          <div className="viewEditor__saveActions">
            <button
              type="button"
              className="button button--ghost"
              disabled={!dirty}
              title="Go back to the stored View"
              onClick={discard}
            >
              <UndoIcon />
              Discard
            </button>
            <button
              type="button"
              className="button button--primary"
              disabled={!dirty || pending}
              onClick={save}
            >
              <CheckIcon />
              Save
            </button>
          </div>
        </footer>
      </div>

      <aside className="viewEditor__side">
        <Tabs
          idPrefix={panelId}
          label="View and cell settings"
          tabs={EDITOR_TABS}
          tabLabels={EDITOR_TAB_LABELS}
          selected={tab}
          onChange={setTab}
        />
        <div
          className="viewEditor__tabPanel"
          role="tabpanel"
          id={tabPanelId(panelId, 'view')}
          aria-labelledby={tabId(panelId, 'view')}
          hidden={tab !== 'view'}
        >
          <EditorViewSettings
            key={resetCount}
            draft={draft}
            onEdit={edit}
            openGroups={openGroups}
            onToggleGroup={onToggleGroup}
          />
        </div>
        <div
          className="viewEditor__tabPanel"
          role="tabpanel"
          id={tabPanelId(panelId, 'cell')}
          aria-labelledby={tabId(panelId, 'cell')}
          hidden={tab !== 'cell'}
        >
          <CellActions
            selectedCount={selectedCount}
            canMerge={actions?.canMerge === true}
            canSplit={actions?.canSplit === true}
            canClear={selectionHasCameras}
            titles={titles}
            onMerge={merge}
            onSplit={split}
            onClear={clearCameras}
          />
          <CellInspector
            cell={inspected}
            // RTSP-4: no camera events in RTSP mode, so no Switch on events there.
            events={appMode !== 'rtsp'}
            selectedCount={selectedCount}
            cameras={cameras}
            choices={choices}
            onAdd={(ref) => {
              edit(addCellCamera(draft, inspectedIndex, ref))
            }}
            onRemove={(position) => {
              edit(removeCellCamera(draft, inspectedIndex, position))
            }}
            onMove={(position, delta) => {
              edit(moveCellCamera(draft, inspectedIndex, position, delta))
            }}
            viewDefaultQuality={
              streams === undefined
                ? draft.gridQuality
                : resolveGridQuality({ cell: { quality: null }, view: draft, streams })
            }
            onQualityChange={(quality) => {
              if (inspected !== null)
                edit(setCellQuality(draft, inspected.col, inspected.row, quality))
            }}
            onRotateChange={(sec) => {
              edit(setCellRotation(draft, inspectedIndex, sec))
            }}
            onMotionSwitchChange={(on) => {
              edit(setCellMotionSwitch(draft, inspectedIndex, on))
            }}
            onMotionTriggersChange={(triggers) => {
              edit(setCellMotionTriggers(draft, inspectedIndex, triggers))
            }}
            onSmartDetectTypesChange={(types) => {
              edit(setCellSmartDetectTypes(draft, inspectedIndex, types))
            }}
            onMotionHoldChange={(sec) => {
              edit(setCellMotionHold(draft, inspectedIndex, sec))
            }}
            swapChoices={coarse ? swapChoices(draft, inspectedIndex, cameras) : undefined}
            onSwap={(index) => {
              edit(swapCellContents(draft, inspectedIndex, index))
            }}
          />
        </div>
        <CameraPalette
          choices={choices}
          inUse={inUse}
          snapshots={paletteImages}
          rtsp={appMode === 'rtsp'}
          onPlace={coarse ? place : undefined}
        />
      </aside>
    </section>
  )
}

/** Whether `slot` is inside the draft's grid (a selection taken before a resize may not be). */
function inGrid(view: Pick<View, 'cols' | 'rows'>, slot: Slot): boolean {
  return slot.col < view.cols && slot.row < view.rows
}
