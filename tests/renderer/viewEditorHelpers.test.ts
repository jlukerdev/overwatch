// P3.3: the View editor's small helpers (src/renderer/src/features/viewEditor/viewEditorHelpers.ts).
//
// What these tests protect: "New View" never reuses a taken name; the draft follows the stored View
// only while it holds no unsaved changes (and adopts a save that has just landed); the loss counts
// and notes the editor shows after a layout change; and a dropped cell index is only trusted when it
// names a cell.
import { describe, expect, it } from 'vitest'
import { ViewSchema, type View } from '@shared/models'
import { uniformCells } from '@shared/viewLayout'
import {
  cellAtPoint,
  layoutLossNote,
  mergeLossNote,
  nextViewName,
  parseCellIndex,
  placeBlocked,
  placeLossNote,
  resizeDropsCameras,
  startDraft,
  swapChoices,
  syncDraft,
} from '../../src/renderer/src/features/viewEditor/viewEditorHelpers'

function view(name = 'Front', cols = 2, rows = 2): View {
  return ViewSchema.parse({ id: 'v1', name, cols, rows, cells: uniformCells(cols, rows) })
}

describe('nextViewName', () => {
  it('starts at View 1', () => {
    expect(nextViewName([])).toBe('View 1')
  })

  it('takes the smallest free number, filling gaps', () => {
    expect(nextViewName([{ name: 'View 1' }, { name: 'View 3' }])).toBe('View 2')
    expect(nextViewName([{ name: 'View 1' }, { name: 'View 2' }])).toBe('View 3')
  })

  it('compares trimmed and case-insensitively, and ignores other names', () => {
    expect(nextViewName([{ name: ' view 1 ' }, { name: 'Garage' }])).toBe('View 2')
  })
})

describe('syncDraft', () => {
  it('returns the same state while the stored View is unchanged', () => {
    const saved = view()
    const state = { base: saved, draft: { ...saved, name: 'Edited' } }
    expect(syncDraft(state, saved)).toBe(state)
  })

  it('follows a stored change while the draft is clean', () => {
    const before = view()
    const after = { ...before, gap: 8 }
    expect(syncDraft(startDraft(before), after)).toEqual({ base: after, draft: after })
  })

  it('keeps unsaved changes, and what they were based on, when the stored View changes', () => {
    const before = view()
    const state = { base: before, draft: { ...before, name: 'Edited' } }
    expect(syncDraft(state, { ...before, gap: 8 })).toBe(state)
  })

  it('takes over a new object that says the same, under unsaved changes', () => {
    const before = view()
    const draft = { ...before, name: 'Edited' }
    const again = structuredClone(before)
    const next = syncDraft({ base: before, draft }, again)
    expect(next.base).toBe(again)
    expect(next.draft).toBe(draft)
  })

  it('adopts a save that has just landed (the stored View now equals the draft)', () => {
    const before = view()
    const draft = { ...before, gap: 4 }
    const stored = structuredClone(draft)
    const next = syncDraft({ base: before, draft }, stored)
    expect(next).toEqual({ base: stored, draft: stored })
    expect(next.draft).toBe(stored)
  })
})

describe('resizeDropsCameras', () => {
  it('counts camera cells whose top-left slot leaves the grid, not empty or clipped ones', () => {
    const v = view('Front', 3, 3)
    const cells = v.cells.map((cell) =>
      (cell.col === 2 && cell.row === 0) || (cell.col === 0 && cell.row === 2)
        ? { ...cell, cameraIds: ['cam'] }
        : cell,
    )
    expect(resizeDropsCameras({ cells }, 2, 3)).toBe(1)
    expect(resizeDropsCameras({ cells }, 2, 2)).toBe(2)
    expect(resizeDropsCameras({ cells }, 3, 3)).toBe(0)
  })
})

describe('parseCellIndex', () => {
  it('accepts a whole number that names a cell', () => {
    expect(parseCellIndex('0', 4)).toBe(0)
    expect(parseCellIndex('3', 4)).toBe(3)
  })

  it('refuses anything else', () => {
    for (const text of ['', '4', '-1', '1.5', ' 1', 'abc', '1e0']) {
      expect(parseCellIndex(text, 4)).toBeNull()
    }
  })
})

describe('notes', () => {
  it('words the merge note for one and several cells', () => {
    expect(mergeLossNote(1)).toBe('1 other cell lost its cameras.')
    expect(mergeLossNote(3)).toBe('3 other cells lost their cameras.')
  })

  it('has no layout note when nothing was lost', () => {
    expect(layoutLossNote(0)).toBeNull()
    expect(layoutLossNote(1)).toContain('1 cell with cameras')
    expect(layoutLossNote(2)).toContain('2 cells with cameras')
  })
})

describe('cellAtPoint', () => {
  const rects = [
    { x: 0, y: 0, width: 100, height: 50 },
    { x: 110, y: 0, width: 100, height: 50 },
  ]

  it('finds the cell under a finger', () => {
    expect(cellAtPoint(rects, 10, 10)).toBe(0)
    expect(cellAtPoint(rects, 110, 49)).toBe(1)
  })

  it('finds none in a gap or outside the canvas', () => {
    expect(cellAtPoint(rects, 105, 10)).toBeNull()
    expect(cellAtPoint(rects, -1, 10)).toBeNull()
    expect(cellAtPoint(rects, 10, 50)).toBeNull()
  })
})

describe('placeBlocked', () => {
  it('needs exactly one selected cell, and says so otherwise', () => {
    expect(placeBlocked(1)).toBeNull()
    expect(placeBlocked(0)).toContain('Tap a cell first')
    expect(placeBlocked(3)).toContain('just one cell')
  })
})

describe('swapChoices', () => {
  const cells = uniformCells(2, 1)
  const make = (first: string[], second: string[]): View =>
    ViewSchema.parse({
      id: 'v1',
      name: 'Front',
      cols: 2,
      rows: 1,
      cells: cells.map((cell, i) => ({ ...cell, cameraIds: i === 0 ? first : second })),
    })

  it('offers the other cells, also to an empty one that has something to gain', () => {
    expect(swapChoices(make(['a'], []), 0, [])).toEqual([{ index: 1, label: 'Cell 2,1: empty' }])
    expect(swapChoices(make([], ['a']), 0, []).map((choice) => choice.index)).toEqual([1])
  })

  it('offers nothing between two empty cells, or for no cell', () => {
    expect(swapChoices(make([], []), 0, [])).toEqual([])
    expect(swapChoices(make(['a'], []), -1, [])).toEqual([])
  })
})

describe('placeLossNote', () => {
  it('speaks up only when a list of cameras was replaced', () => {
    expect(placeLossNote([], 'a')).toBeNull()
    expect(placeLossNote(['b'], 'a')).toBeNull()
    expect(placeLossNote(['a', 'b'], 'a')).toContain('1 other was removed')
    expect(placeLossNote(['b', 'c', 'd'], 'a')).toContain('3 others were removed')
  })
})
