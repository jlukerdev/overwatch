// The web client's entry (F2.0.0-2). It asks the server who this browser is, and only a paired one
// gets the app: the renderer is a separate chunk, imported after `window.viewProtect` and
// `window.viewProtectServer` are in place. An unpaired browser sees the pairing page and no more.
//
// styles.css comes first here too, for the cascade order src/renderer/src/main.tsx describes.
import '../renderer/src/styles.css'
import './web.css'
import type { JSX } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { z } from 'zod'
import { createBridge } from '@shared/bridge'
import { LAUNCH_FOCUS_QUERY_PARAM } from '@shared/ipc'
import { API_PATHS, SessionInfoSchema } from '@shared/server'
import { setUnsaved } from '../renderer/src/state/unsavedGuard'
import { replaceOnReturn } from './comeBack'
import type { SocketLike } from './eventSocket'
import { createFullScreen } from './fullScreen'
import { createPost } from './http'
import { createKeepAwake, type KeepAwake } from './keepAwake'
import { applyLaunch } from './launch'
import { Notice, Starting } from './Notice'
import { PairingPage } from './PairingPage'
import { claimReload, clearReload } from './reloadGuard'
import { callServer, createServerApi } from './serverApi'
import { createWebTransport, type PairedSession } from './transport'

const SESSION_CALL = { path: API_PATHS.session, request: z.object({}), value: SessionInfoSchema }

const post = createPost(window.fetch.bind(window))
let root: Root | null = null
/** The "disconnected" notice is up, for good. */
let disconnected = false
/** Asked after an `await`, where the compiler would still trust an earlier look. */
const isDisconnected = (): boolean => disconnected

function show(page: JSX.Element): void {
  if (root === null) {
    const container = document.getElementById('root')
    if (!container) throw new Error('#root element missing from index.html')
    root = createRoot(container)
  }
  root.render(page)
}

function reload(): void {
  window.location.reload()
}

function sessionStore(): Storage | null {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

/** The server no longer knows this page as it is: start again, once (./reloadGuard.ts). */
function onSessionChanged(): void {
  // Nothing unsaved can be saved any more, so the editor's "leave the page?" has no use.
  setUnsaved(false)
  if (claimReload(sessionStore(), Date.now())) {
    reload()
    return
  }
  // The app owns #root by now, or is about to: without it a late start fails, which `openApp` ignores.
  disconnected = true
  const container = document.createElement('div')
  container.className = 'webRoot'
  document.getElementById('root')?.replaceWith(container)
  root = createRoot(container)
  show(
    <Notice
      title="This device was disconnected"
      message="OverWatch did not accept this device. Try again, or pair it again if that does not help."
      onRetry={reload}
    />,
  )
}

function openEvents(): SocketLike {
  const url = new URL(API_PATHS.events, window.location.href)
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:'
  // Only the handlers' event types are narrower in `SocketLike`.
  return new WebSocket(url) as SocketLike
}

/** The mark Electron's main process puts on the URL; the app takes it off again (focusPrefs.ts). */
function requestFocusMode(): void {
  const url = new URL(window.location.href)
  url.searchParams.set(LAUNCH_FOCUS_QUERY_PARAM, '1')
  window.history.replaceState(window.history.state, '', url)
}

function keepAwake(): KeepAwake {
  // Older browsers have no wake lock, whatever the DOM types say.
  const wakeLock = (navigator as { readonly wakeLock?: WakeLock }).wakeLock
  const isVisible = (): boolean => document.visibilityState === 'visible'
  return createKeepAwake({
    request: wakeLock === undefined ? null : () => wakeLock.request('screen'),
    isVisible,
    onVisible: (listener) => {
      document.addEventListener('visibilitychange', () => {
        if (isVisible()) listener()
      })
    },
    onTap: (listener) => {
      // Capturing: the wall's own gestures may stop the event.
      document.addEventListener('pointerup', listener, { capture: true, passive: true })
    },
  })
}

async function openApp(session: PairedSession): Promise<void> {
  show(<Starting />)
  const transport = createWebTransport({
    session,
    post,
    openSocket: openEvents,
    setTimer: (run, ms) => window.setTimeout(run, ms),
    clearTimer: (timer) => {
      window.clearTimeout(timer as number)
    },
    now: () => performance.now(),
    newId: () => crypto.randomUUID(),
    fullScreen: createFullScreen(document),
    keepAwake: keepAwake(),
    onSteady: () => {
      clearReload(sessionStore())
    },
    onSessionChanged,
  })
  const bridge = createBridge(transport, __APP_VERSION__)
  Object.defineProperties(window, {
    viewProtect: { value: bridge },
    viewProtectServer: {
      value: createServerApi(session, transport.post, transport.sessionChanged),
    },
  })
  window.addEventListener('online', () => {
    transport.wake(true)
  })
  let hiddenAt: number | null = null
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') {
      hiddenAt = Date.now()
      return
    }
    transport.wake(replaceOnReturn(hiddenAt, Date.now()))
    hiddenAt = null
  })
  // Kept whole by the browser and shown again: its connections were closed meanwhile.
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) transport.wake(true)
  })
  await applyLaunch({
    api: bridge,
    storage: sessionStore(),
    wait: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
    requestFocusMode,
  })
  if (isDisconnected()) return
  // The app makes its own root on the same element.
  root?.unmount()
  root = null
  try {
    await import('../renderer/src/main')
    // After the app has subscribed, so it hears the server's greeting.
    transport.start()
  } catch {
    if (disconnected) return
    show(
      <Notice
        title="OverWatch could not start"
        message="Part of the app could not be loaded from the server."
        onRetry={reload}
      />,
    )
  }
}

async function start(): Promise<void> {
  show(<Starting />)
  const result = await callServer(post, SESSION_CALL, {})
  if (!result.ok) {
    show(
      <Notice
        title="OverWatch is not available"
        message={result.error.message}
        onRetry={() => void start()}
      />,
    )
  } else if (result.value.paired) {
    await openApp(result.value)
  } else {
    show(<PairingPage post={post} onPaired={(session) => void openApp(session)} />)
  }
}

void start()
