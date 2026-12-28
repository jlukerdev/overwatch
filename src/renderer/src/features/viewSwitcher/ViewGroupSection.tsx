// DEV-3: one of the two groups an OverWatch Server's View lists are split into (the switcher's and the
// View editor's): its heading with its own "+" button, then its Views, or one line saying there are
// none. The desktop app has one plain list and never draws this. Styles: features/grid/grid.css.
import { useId, type JSX, type ReactNode } from 'react'
import type { ViewScope } from '@shared/viewChanges'
import { mayEditScope } from '../../state/access'
import type { ViewGroup } from '../../state/viewsStore'
import { PlusIcon } from '../../ui/icons'
import { VIEW_GROUP_TITLES } from './viewGroupTitles'

const EMPTY: Readonly<Record<ViewScope, string>> = {
  global: 'No Views for everyone yet.',
  personal: 'No Views just for this device yet.',
}

export function ViewGroupSection({
  group,
  busy,
  onNew,
  children,
}: {
  readonly group: ViewGroup
  readonly busy: boolean
  readonly onNew: (scope: ViewScope) => void
  readonly children: ReactNode
}): JSX.Element {
  const titleId = useId()
  const { scope } = group
  const label = `New ${scope} View`
  return (
    <div className="viewGroup" role="group" aria-labelledby={titleId}>
      <div className="viewGroup__head">
        <span className="viewGroup__title" id={titleId}>
          {VIEW_GROUP_TITLES[scope]}
        </span>
        {mayEditScope(scope) ? (
          <button
            type="button"
            className="button button--ghost button--icon button--sm"
            aria-label={label}
            title={label}
            disabled={busy}
            onClick={() => {
              onNew(scope)
            }}
          >
            <PlusIcon />
          </button>
        ) : null}
      </div>
      {group.views.length === 0 ? <p className="viewGroup__empty">{EMPTY[scope]}</p> : children}
    </div>
  )
}
