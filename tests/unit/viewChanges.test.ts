// VIEW-3: one change to a View list (src/shared/viewChanges.ts).
import { describe, expect, it } from 'vitest'
import { ViewSchema, type View } from '@shared/models'
import {
  applyViewChange,
  VIEW_CHANGED_REASON,
  ViewChangeSchema,
  type ViewChange,
} from '@shared/viewChanges'

const view = (id: string, name = id): View =>
  ViewSchema.parse({
    id,
    name,
    cols: 1,
    rows: 1,
    cells: [{ col: 0, row: 0, colSpan: 1, rowSpan: 1, cameraIds: [] }],
  })
const list = [view('a'), view('b'), view('c')]
const ids = (change: ViewChange): string => {
  const result = applyViewChange(list, change)
  return result.ok ? result.views.map((v) => v.id).join('') : result.kind
}

describe('applyViewChange', () => {
  it('adds after a View, or last, and refuses an id that is there', () => {
    const add = (after: string | null, id = 'n'): ViewChange => ({
      kind: 'add',
      scope: 'global',
      view: view(id),
      after,
    })
    expect(ids(add('a'))).toBe('anbc')
    expect(ids(add(null))).toBe('abcn')
    expect(ids(add('gone'))).toBe('abcn')
    expect(ids(add(null, 'b'))).toBe('bad-request')
  })

  it('updates only what the change was made from', () => {
    const next = view('b', 'New')
    const done = applyViewChange(list, { kind: 'update', base: view('b'), view: next })
    expect(done).toEqual({ ok: true, views: [list[0], next, list[2]] })
    expect(applyViewChange(list, { kind: 'update', base: view('b', 'Old'), view: next })).toEqual({
      ok: false,
      kind: 'bad-request',
      reason: VIEW_CHANGED_REASON,
    })
    expect(ids({ kind: 'update', base: view('x'), view: view('x') })).toBe('not-found')
  })

  it('does not care about key order in what it compares', () => {
    const base = Object.fromEntries(Object.entries(view('b')).toReversed()) as View
    expect(ids({ kind: 'update', base, view: view('b', 'New') })).toBe('abc')
  })

  it('deletes and moves by id', () => {
    expect(ids({ kind: 'delete', id: 'b' })).toBe('ac')
    expect(ids({ kind: 'delete', id: 'x' })).toBe('not-found')
    expect(ids({ kind: 'move', id: 'c', before: 'a' })).toBe('cab')
    expect(ids({ kind: 'move', id: 'a', before: 'c' })).toBe('bac')
    expect(ids({ kind: 'move', id: 'a', before: null })).toBe('bca')
    expect(ids({ kind: 'move', id: 'b', before: 'b' })).toBe('abc')
    expect(ids({ kind: 'move', id: 'a', before: 'gone' })).toBe('not-found')
    expect(list.map((v) => v.id)).toEqual(['a', 'b', 'c'])
  })

  it('has no update that changes the id', () => {
    const change = { kind: 'update', base: view('a'), view: view('b') }
    expect(ViewChangeSchema.safeParse(change).success).toBe(false)
  })
})
