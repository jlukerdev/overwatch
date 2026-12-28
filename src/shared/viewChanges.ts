// VIEW-3: one change to a View list. Both hosts apply it with `applyViewChange` to the list as stored
// at that moment, so two devices that change different Views both keep their change. The whole list is
// never sent: a page that missed another device's change would undo it.
import { z } from 'zod'
import { ViewSchema, type View } from './models'

/** DEV-3: `global` Views are everyone's, `personal` ones one device's. The desktop has only global. */
export const VIEW_SCOPES = ['global', 'personal'] as const
export const ViewScopeSchema = z.enum(VIEW_SCOPES)
export type ViewScope = z.infer<typeof ViewScopeSchema>

const IdSchema = z.string().min(1)

export const ViewChangeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('add'),
    scope: ViewScopeSchema,
    view: ViewSchema,
    /** Goes right after this View of the same scope; last when `null` or when that View is gone. */
    after: IdSchema.nullable(),
  }),
  z
    .object({
      kind: z.literal('update'),
      /** The stored View this one was made from. Refused when what is stored now is different. */
      base: ViewSchema,
      view: ViewSchema,
    })
    .refine(({ base, view }) => base.id === view.id, {
      path: ['view', 'id'],
      message: 'must be the id of `base`',
    }),
  z.object({ kind: z.literal('delete'), id: IdSchema }),
  /** Goes right before `before`, a View of the same scope, or last when that is `null`. */
  z.object({ kind: z.literal('move'), id: IdSchema, before: IdSchema.nullable() }),
])
export type ViewChange = z.infer<typeof ViewChangeSchema>

export type ViewChangeResult =
  | { readonly ok: true; readonly views: View[] }
  | { readonly ok: false; readonly kind: 'not-found' | 'bad-request'; readonly reason: string }

export const VIEW_CHANGED_REASON = 'This View was changed on another device, so it was not saved.'
export const VIEW_GONE_REASON = 'That View no longer exists.'

/** The Views a change names, for finding the list it belongs to. An `add` names its list itself. */
export function changedViewId(change: Exclude<ViewChange, { kind: 'add' }>): string {
  return change.kind === 'update' ? change.view.id : change.id
}

/** Same content. Both are schema output, so their keys are in the same order. */
export function sameView(a: View, b: View): boolean {
  return JSON.stringify(ViewSchema.parse(a)) === JSON.stringify(ViewSchema.parse(b))
}

/** `views` is one scope's list. It is not mutated. */
export function applyViewChange(views: readonly View[], change: ViewChange): ViewChangeResult {
  const gone = { ok: false, kind: 'not-found', reason: VIEW_GONE_REASON } as const
  if (change.kind === 'add') {
    if (views.some((view) => view.id === change.view.id)) {
      return { ok: false, kind: 'bad-request', reason: 'There is already a View with that id.' }
    }
    const after = views.findIndex((view) => view.id === change.after)
    const at = after === -1 ? views.length : after + 1
    return { ok: true, views: views.toSpliced(at, 0, change.view) }
  }

  const index = views.findIndex((view) => view.id === changedViewId(change))
  const stored = views[index]
  if (stored === undefined) return gone
  switch (change.kind) {
    case 'update':
      return sameView(stored, change.base)
        ? { ok: true, views: views.with(index, change.view) }
        : { ok: false, kind: 'bad-request', reason: VIEW_CHANGED_REASON }
    case 'delete':
      return { ok: true, views: views.toSpliced(index, 1) }
    case 'move': {
      if (change.before === change.id) return { ok: true, views: [...views] }
      const rest = views.toSpliced(index, 1)
      const before = rest.findIndex((view) => view.id === change.before)
      if (change.before !== null && before === -1) return gone
      return { ok: true, views: rest.toSpliced(before === -1 ? rest.length : before, 0, stored) }
    }
  }
}
