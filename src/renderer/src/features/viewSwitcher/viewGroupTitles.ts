// DEV-3: what the two groups of Views are called, wherever they are listed.
import type { ViewScope } from '@shared/viewChanges'

export const VIEW_GROUP_TITLES: Readonly<Record<ViewScope, string>> = {
  global: 'Global',
  personal: 'Personal',
}
