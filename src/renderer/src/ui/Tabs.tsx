// A tab list (the WAI-ARIA tabs pattern): the View editor's View | Cell and, on an OverWatch Server,
// Settings. One tab is in the Tab order (roving `tabIndex`); Left / Right / Home / End move to
// another tab, select it and focus it (`tabForKey`, ./tabKeys). The panels are drawn by the caller,
// as `role="tabpanel"` with the ids below, and all kept mounted (the inactive ones `hidden`) so that
// none loses its local state to a change of tab.
import { useRef, type JSX } from 'react'
import { tabForKey } from './tabKeys'

/** The DOM id of a tab button, from the caller's `useId` prefix. */
export function tabId(idPrefix: string, tab: string): string {
  return `${idPrefix}-tab-${tab}`
}

/** The DOM id of a tab's panel. */
export function tabPanelId(idPrefix: string, tab: string): string {
  return `${idPrefix}-panel-${tab}`
}

export interface TabsProps<T extends string> {
  readonly idPrefix: string
  /** The tab list's accessible name. */
  readonly label: string
  /** The tabs, in the order they are drawn. */
  readonly tabs: readonly T[]
  readonly tabLabels: Readonly<Record<T, string>>
  readonly selected: T
  readonly onChange: (tab: T) => void
  /** `fill` (the default) shares the width equally; `start` keeps the tabs as wide as their text. */
  readonly align?: 'fill' | 'start'
}

export function Tabs<T extends string>({
  idPrefix,
  label,
  tabs,
  tabLabels,
  selected,
  onChange,
  align = 'fill',
}: TabsProps<T>): JSX.Element {
  const buttons = useRef(new Map<T, HTMLButtonElement>())
  return (
    <div
      className={align === 'start' ? 'tabs tabs--start' : 'tabs'}
      role="tablist"
      aria-label={label}
    >
      {tabs.map((id) => (
        <button
          key={id}
          ref={(element) => {
            if (element === null) buttons.current.delete(id)
            else buttons.current.set(id, element)
          }}
          type="button"
          role="tab"
          id={tabId(idPrefix, id)}
          className="tabs__tab"
          aria-selected={id === selected}
          aria-controls={tabPanelId(idPrefix, id)}
          tabIndex={id === selected ? 0 : -1}
          onClick={() => {
            onChange(id)
          }}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
            const next = tabForKey(tabs, id, event.key)
            if (next === null) return
            event.preventDefault()
            onChange(next)
            buttons.current.get(next)?.focus()
          }}
        >
          {tabLabels[id]}
        </button>
      ))}
    </div>
  )
}
