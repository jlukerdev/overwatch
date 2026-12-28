// Touch on a cell, as rules (CELL-4, FILL-1): what counts as touch, and which taps are a double-tap.
// A single tap shows or hides the cell's controls; a double-tap fills it or goes back.
//
// Double-taps are counted here, from the taps themselves, because iOS reports neither `click.detail`
// nor `dblclick` dependably. There is no wait on the first tap: it acts at once, and the second one
// then fills, so the controls flicker rather than every tap being late.

/**
 * The longest time between the two clicks of a double-tap, in ms. A little over the usual 300, which
 * is measured from one finger-up to the next finger-down; clicks also include the second press.
 */
export const DOUBLE_TAP_MS = 350
/** How far apart the two taps may land, in px. */
export const DOUBLE_TAP_PX = 30

/** Touch and pen. A mouse or trackpad, or a click with no pointer behind it, is not. */
export function isTouchPointer(pointerType: string): boolean {
  return pointerType === 'touch' || pointerType === 'pen'
}

export interface Tap {
  /** ms on any clock that does not jump (`event.timeStamp`). */
  readonly at: number
  readonly x: number
  readonly y: number
}

export interface TapResult {
  /** The first half of a possible double-tap; `null` after a double, so a third tap starts afresh. */
  readonly last: Tap | null
  readonly double: boolean
}

/** One tap on a cell, after `last` on that same cell. */
export function tapStep(last: Tap | null, tap: Tap): TapResult {
  const double =
    last !== null &&
    tap.at - last.at <= DOUBLE_TAP_MS &&
    Math.hypot(tap.x - last.x, tap.y - last.y) <= DOUBLE_TAP_PX
  return double ? { last: null, double } : { last: tap, double }
}
