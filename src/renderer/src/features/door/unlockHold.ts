// The unlock control's press-and-hold, as one pure reducer (P5.4; DOOR-3, DOOR-4). `<UnlockButton>`
// feeds it pointer events and timer expiries and acts on its transitions; every rule is here, so it
// is tested in the node environment (CLAUDE.md: no jsdom).
//
//   idle ──press──▶ holding ──holdElapsed (1 s)──▶ requesting ──result──▶ idle
//                     │
//                     └──release / leave / cancel / abort──▶ idle
//
//  - **Only a completed pointer hold unlocks** (DOOR-4). There is no keyboard or click event here at
//    all: Space, Enter and a synthetic `click` reach the button and do nothing. A press must be the
//    primary button of the primary pointer (`primary`); a second pointer while one holds is ignored,
//    and only the holding pointer's release, or its own expiry, counts.
//  - **One request per hold.** `holdElapsed` for the holding pointer moves to `requesting`, which the
//    component turns into exactly one `unlockDoor` call. While requesting every press is ignored, and
//    nothing here ever starts a second request on its own: a failure goes back to idle and the user
//    holds again (no automatic retry, DOOR-3/4).
//  - **The hold knows nothing about the door's lock state** (P5.5, DOOR-6). Every result — a
//    confirmed unlock, a failure, an unknown outcome (main's `outcome: 'unknown'`: no answer, the
//    door may have opened, user decision 2026-11-18) — goes back to idle; the toast tells them apart
//    ({@link unlockResultEvent} keeps which it was). Whether the button is green is the door's real
//    state, pushed by main and drawn from ./doorState: a state push is not an event here, so it can
//    never start a hold or a request, and a hold on an already unlocked door works like any other.
//  - `abort` ends a hold that can no longer be seen through: the window lost focus (a release would
//    never arrive), or the button stopped being available. It never cancels a request in flight,
//    which has already left.
//
// **Identity is meaningful.** An event that changes nothing returns the very same state object.
import type { IpcResult, UnlockResult } from '@shared/ipc'
import type { ToastInput } from '../../state/toastStore'

/** DOOR-3: how long the pointer must be held on the button before the unlock is sent. */
export const HOLD_MS = 1000

export type UnlockHoldState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'holding'; readonly pointerId: number }
  | { readonly phase: 'requesting' }

export type UnlockHoldPhase = UnlockHoldState['phase']

export type UnlockHoldEvent =
  /** `pointerdown`; `primary` = the primary button (`button === 0`) of the primary pointer. */
  | { readonly type: 'press'; readonly pointerId: number; readonly primary: boolean }
  /** `pointerup`, `pointerleave` or `pointercancel` of a pointer. */
  | { readonly type: 'release'; readonly pointerId: number }
  /** The hold's timer for this pointer fired. */
  | { readonly type: 'holdElapsed'; readonly pointerId: number }
  /** The unlock request answered; `ok` = a confirmed unlock ({@link unlockResultEvent}). */
  | { readonly type: 'result'; readonly ok: boolean }
  /** A hold that can no longer be followed (window blur, button no longer available). */
  | { readonly type: 'abort' }

export const INITIAL_UNLOCK_HOLD: UnlockHoldState = { phase: 'idle' }

const IDLE: UnlockHoldState = INITIAL_UNLOCK_HOLD
const REQUESTING: UnlockHoldState = { phase: 'requesting' }

export function reduceUnlockHold(state: UnlockHoldState, event: UnlockHoldEvent): UnlockHoldState {
  switch (event.type) {
    case 'press':
      // Ignored while a hold runs (a second pointer) or a request is in flight.
      if (!event.primary) return state
      return state.phase === 'idle' ? { phase: 'holding', pointerId: event.pointerId } : state
    case 'release':
      return state.phase === 'holding' && state.pointerId === event.pointerId ? IDLE : state
    case 'holdElapsed':
      return state.phase === 'holding' && state.pointerId === event.pointerId ? REQUESTING : state
    case 'result':
      // Whatever the answer: the green look is the door's pushed state, not this request's.
      return state.phase === 'requesting' ? IDLE : state
    case 'abort':
      return state.phase === 'holding' ? IDLE : state
  }
}

/** The toast after a successful unlock (DOOR-3), naming the door by its camera. */
export function unlockSuccessMessage(cameraName: string): string {
  return `Door unlocked for ${cameraName}.`
}

/**
 * The toast after an unlock whose outcome is unknown (main's `outcome: 'unknown'`, user decision
 * 2026-11-18): the request may have reached the console, so the door may be open. A warning, and it
 * asks for a look before another press — a second press is a second door release.
 */
export function unlockUnknownMessage(
  cameraName: string,
  from: 'Access' | 'OverWatch' = 'Access',
): string {
  return `No answer from ${from}. The door for ${cameraName} may have unlocked — check before trying again.`
}

/** The hold's `result` event for main's answer: `ok` only for a confirmed unlock. */
export function unlockResultEvent(
  result: IpcResult<UnlockResult>,
): Extract<UnlockHoldEvent, { type: 'result' }> {
  return { type: 'result', ok: result.ok && result.value.outcome === 'unlocked' }
}

/** The toast for main's answer. `cameraName` is the cell's, for when there is no result to read. */
export function unlockToast(result: IpcResult<UnlockResult>, cameraName: string): ToastInput {
  if (result.ok) {
    return result.value.outcome === 'unknown'
      ? { tone: 'warning', message: unlockUnknownMessage(result.value.cameraName) }
      : { tone: 'success', message: unlockSuccessMessage(result.value.cameraName) }
  }
  const { kind, message } = result.error
  return kind === 'outcome-unknown'
    ? { tone: 'warning', message: unlockUnknownMessage(cameraName, 'OverWatch') }
    : { tone: 'error', message: unlockFailureMessage(cameraName, message) }
}

/** The toast after a failed unlock: the camera the cell shows, then main's safe reason. */
export function unlockFailureMessage(cameraName: string, reason: string): string {
  const trimmed = reason.trim()
  const head = `Couldn't unlock the door for ${cameraName}.`
  return trimmed === '' ? head : `${head} ${trimmed}`
}
