// WIN-2: whether to draw the full-screen button. The desktop app always can; a browser may have no
// full screen for pages (an iPhone), and there the focus-mode button already does what is left.
import { serverApi } from '../../state/access'

interface PrefixedDocument {
  readonly fullscreenEnabled?: boolean
  /** Older WebKit. */
  readonly webkitFullscreenEnabled?: boolean
}

export function pageHasFullScreen(page: PrefixedDocument): boolean {
  return page.fullscreenEnabled ?? page.webkitFullscreenEnabled ?? false
}

export function fullScreenOffered(): boolean {
  return serverApi() === null || pageHasFullScreen(document)
}
