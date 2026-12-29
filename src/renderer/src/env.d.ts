import type { ViewProtectApi } from '@shared/ipc'
import type { ViewProtectServerApi } from '@shared/server'

declare global {
  interface Window {
    readonly viewProtect: ViewProtectApi
    /** Only in a browser on an OverWatch Server (state/access.ts). */
    readonly viewProtectServer?: ViewProtectServerApi
  }
}

export {}
