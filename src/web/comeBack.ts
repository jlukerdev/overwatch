// NFR-7: what to do with the event socket when the page is on screen again. The socket's own silence
// check runs on `performance.now()`, which WebKit may stop while an iPad sleeps, so a connection that
// died overnight can look a second old. The time of day keeps going.
import { HEARTBEAT_MS } from '@shared/server'

/**
 * Whether to open a new connection rather than trust the one there is: hidden for longer than a
 * heartbeat. A clock set back meanwhile says nothing, so that counts as long too.
 */
export function replaceOnReturn(hiddenAt: number | null, now: number): boolean {
  if (hiddenAt === null) return false
  const hiddenFor = now - hiddenAt
  return hiddenFor < 0 || hiddenFor > HEARTBEAT_MS
}
