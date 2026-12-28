// The contextBridge (P1.5): the only path between the renderer and main. It exposes the methods of
// `ViewProtectApi` (src/shared/ipc.ts) and nothing else — no `ipcRenderer`, no channel strings, no
// Node API — so the renderer can only ask for what the contract defines.
//
// The API and all its validation are `createBridge` (src/shared/bridge.ts), shared with the browser
// client of an OverWatch Server. This file is only its Electron transport.
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { createBridge } from '@shared/bridge'
import { BRIDGE_KEY } from '@shared/ipc'

const bridge = createBridge(
  {
    invoke: (channel, payload) => ipcRenderer.invoke(channel, payload),
    subscribe: (channel, listener) => {
      // The Electron `IpcRendererEvent` is deliberately **not** passed on: it carries `sender` and
      // `ports`, which would hand the renderer a way around this bridge.
      const handler = (_event: IpcRendererEvent, payload: unknown): void => {
        listener(payload)
      }
      ipcRenderer.on(channel, handler)
      return () => {
        ipcRenderer.removeListener(channel, handler)
      }
    },
  },
  // Replaced at build time with package.json's version (electron.vite.config.ts).
  __APP_VERSION__,
)

contextBridge.exposeInMainWorld(BRIDGE_KEY, bridge)
