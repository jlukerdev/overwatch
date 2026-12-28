// What the cells' overlays share about touch: whether the last pointer on a cell was a finger, and
// which one cell's controls a tap has brought up. Module state, because "one at a time" spans cells
// that otherwise know nothing of each other.
import { isTouchPointer } from './cellTap'

let touch = false
let hideShown: (() => void) | null = null
let handover: { readonly slotKey: string; readonly at: number } | null = null

/** How soon after one overlay goes the next one in its slot must mount to take over its strip. */
const HANDOVER_MS = 250

/** Every pointer event a cell sees comes through here; answers whether it was touch. */
export function notePointer(pointerType: string): boolean {
  touch = isTouchPointer(pointerType)
  return touch
}

export function lastPointerWasTouch(): boolean {
  return touch
}

/** A tap shows this cell's strip: whichever other one was up goes. */
export function claimStrip(hide: () => void): void {
  const previous = hideShown
  hideShown = hide
  if (previous !== hide) previous?.()
}

/** The overlay in `slotKey` is gone; `shown` if a tap had its strip up. */
export function releaseStrip(hide: () => void, slotKey: string, shown: boolean, now: number): void {
  if (hideShown === hide) hideShown = null
  if (shown) handover = { slotKey, at: now }
}

/**
 * Whether a newly mounted overlay takes over a strip that was up in its slot: a step between a camera
 * and a missing one swaps the whole cell, and must not take the step buttons from under the finger.
 */
export function takeHandover(slotKey: string, now: number): boolean {
  const given = handover
  handover = null
  return given?.slotKey === slotKey && now - given.at <= HANDOVER_MS
}
