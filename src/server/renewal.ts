// When the certificates are looked at again while the server runs, and the new one put in use.
//
// A Raspberry Pi has no battery for its clock, so at power-on the date can be wrong until the network
// has set it. So: at once when the clock is seen to jump, again when it has then been steady for ten
// minutes, and every day after that.
import type { Certificates, ClockState, KeyAndCert } from './certificates'
import { errorText, type ServerLog } from './log'
import type { SleepMonitor } from './sleepMonitor'

export const SETTLED_MS = 10 * 60 * 1000
export const DAY_MS = 24 * 60 * 60 * 1000

export interface RenewalOptions {
  readonly certificates: Pick<Certificates, 'renew' | 'server'>
  readonly use: (pair: KeyAndCert) => void
  readonly monitor: Pick<SleepMonitor, 'onClockJump'>
  readonly log: ServerLog
}

/** Returns what stops it. */
export function startRenewal(options: RenewalOptions): () => void {
  const { certificates, log } = options
  let timer: NodeJS.Timeout | undefined

  function schedule(ms: number): void {
    clearTimeout(timer)
    timer = setTimeout(() => {
      schedule(DAY_MS)
      check('settled')
    }, ms)
    timer.unref()
  }

  function check(clock: ClockState): void {
    certificates
      .renew(clock)
      .then((changed) => {
        if (changed) options.use(certificates.server())
      })
      .catch((err: unknown) => {
        log.error(`[tls] the certificate could not be renewed: ${errorText(err)}`)
      })
  }

  const unsubscribe = options.monitor.onClockJump(() => {
    log.info("[tls] this computer's clock was changed; checking the certificates")
    schedule(SETTLED_MS)
    check('jumped')
  })
  schedule(SETTLED_MS)
  return () => {
    clearTimeout(timer)
    unsubscribe()
  }
}
