// WIN-2 in a browser: the Fullscreen API in place of main's window. Older WebKit has only the
// `webkit` names, and an iPhone has none for a page, which is answered as a plain failure.
import { ipcFail, ipcOk, type IpcResult, type WindowState } from '@shared/ipc'

interface PrefixedDocument {
  readonly documentElement: {
    requestFullscreen?: () => Promise<void>
    webkitRequestFullscreen?: () => unknown
  }
  readonly fullscreenElement?: unknown
  readonly webkitFullscreenElement?: unknown
  exitFullscreen?: () => Promise<void>
  webkitExitFullscreen?: () => unknown
  addEventListener(type: string, listener: () => void): void
}

export interface FullScreen {
  state(): WindowState
  set(on: boolean): Promise<IpcResult<null>>
  onChange(listener: () => void): void
}

export function createFullScreen(page: PrefixedDocument): FullScreen {
  const state = (): WindowState => ({
    fullScreen: Boolean(page.fullscreenElement ?? page.webkitFullscreenElement),
  })
  return {
    state,
    set: async (on) => {
      if (state().fullScreen === on) return ipcOk(null)
      const root = page.documentElement
      // Called before anything is awaited: the browser wants it inside the press itself.
      const change = on
        ? (root.requestFullscreen ?? root.webkitRequestFullscreen)?.bind(root)
        : (page.exitFullscreen ?? page.webkitExitFullscreen)?.bind(page)
      if (change === undefined) {
        return ipcFail('disabled', 'This browser has no full screen for web pages.')
      }
      try {
        await change()
        return ipcOk(null)
      } catch {
        return ipcFail('internal', 'The browser refused to change full screen.')
      }
    },
    onChange: (listener) => {
      page.addEventListener('fullscreenchange', listener)
      page.addEventListener('webkitfullscreenchange', listener)
    },
  }
}
