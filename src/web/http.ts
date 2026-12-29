// One POST to the OverWatch Server (src/shared/server.ts): same origin, `wireStringify`ed both ways.
// The answer is the raw envelope; the caller validates it against its own schema.
//
// Two failures are thrown, both with a sentence that can be shown as it is: the server did not
// answer (`ServerUnreachableError`), and it does not know this device (`SessionEndedError`, 401).
// Every other status still carries an `IpcResult` envelope, so it is returned, not thrown.
import { wireParse, wireStringify } from '@shared/wire'

export const UNREACHABLE_TEXT =
  'OverWatch can’t be reached. Check that this device is on the same network as the server.'

export class ServerUnreachableError extends Error {
  constructor() {
    super(UNREACHABLE_TEXT)
    this.name = 'ServerUnreachableError'
  }
}

export class SessionEndedError extends Error {
  constructor() {
    super('This device is no longer paired.')
    this.name = 'SessionEndedError'
  }
}

/** Long enough for a console that is slow to answer; short enough that a dead network is noticed. */
export const REQUEST_TIMEOUT_MS = 60_000

export type Post = (path: string, body: unknown, timeoutMs?: number) => Promise<unknown>

export function createPost(fetchFn: typeof fetch): Post {
  return async (path, body, timeoutMs = REQUEST_TIMEOUT_MS) => {
    let status: number
    let text: string
    try {
      const response = await fetchFn(path, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: wireStringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
      status = response.status
      text = await response.text()
    } catch {
      throw new ServerUnreachableError()
    }
    if (status === 401) throw new SessionEndedError()
    try {
      return wireParse(text)
    } catch {
      // Not the server's own answer: something in between, or it is restarting.
      throw new ServerUnreachableError()
    }
  }
}
