// `window.viewProtectServer` (src/shared/server.ts): who this device is, and the Editors' device
// calls. Like the bridge, nothing here rejects: every failure is an `{ ok: false }`.
import type { z } from 'zod'
import { ipcFail, ipcResultSchema, type IpcResult } from '@shared/ipc'
import { DEVICE_CALLS, IMPORT_CALL, type ViewProtectServerApi } from '@shared/server'
import { SessionEndedError, UNREACHABLE_TEXT, type Post } from './http'
import type { PairedSession } from './transport'

/** One validated call: also what the boot page uses for `session` and `pair`. */
export async function callServer<Req, Value>(
  post: Post,
  spec: {
    readonly path: string
    readonly request: z.ZodType<Req>
    readonly value: z.ZodType<Value>
  },
  input: unknown,
): Promise<IpcResult<Value>> {
  const request = spec.request.safeParse(input)
  if (!request.success) {
    return ipcFail('invalid-request', request.error.issues[0]?.message ?? 'That is not valid.')
  }
  try {
    const answer = ipcResultSchema(spec.value).safeParse(await post(spec.path, request.data))
    if (answer.success) return answer.data
    return ipcFail('invalid-response', 'OverWatch gave an answer this page does not understand.')
  } catch (err) {
    return err instanceof SessionEndedError
      ? ipcFail('auth', err.message)
      : ipcFail('network', UNREACHABLE_TEXT, { retryable: true })
  }
}

export function createServerApi(
  session: PairedSession,
  post: Post,
  /** This device changed its own role, or unpaired or deleted itself, so the page no longer fits. */
  onSessionChanged: () => void,
): ViewProtectServerApi {
  return Object.freeze<ViewProtectServerApi>({
    deviceId: session.deviceId,
    deviceName: session.name,
    role: session.role,
    listDevices: () => callServer(post, DEVICE_CALLS.list, {}),
    createPairingCode: (input) => callServer(post, DEVICE_CALLS.createCode, input),
    renameDevice: (input) => callServer(post, DEVICE_CALLS.rename, input),
    setDeviceRole: async (input) => {
      const result = await callServer(post, DEVICE_CALLS.setRole, input)
      if (result.ok && input.id === session.deviceId && input.role !== session.role) {
        onSessionChanged()
      }
      return result
    },
    revokeDevice: async (input) => {
      const result = await callServer(post, DEVICE_CALLS.revoke, input)
      if (result.ok && input.id === session.deviceId) onSessionChanged()
      return result
    },
    deleteDevice: async (input) => {
      const result = await callServer(post, DEVICE_CALLS.remove, input)
      if (result.ok && input.id === session.deviceId) onSessionChanged()
      return result
    },
    importConfig: (input) => callServer(post, IMPORT_CALL, input),
  })
}
