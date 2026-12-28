// F2.0.0-4: taps on a cell (src/renderer/src/features/cells/cellTap.ts, touchStrip.ts).
import { describe, expect, it, vi } from 'vitest'
import {
  DOUBLE_TAP_MS,
  DOUBLE_TAP_PX,
  isTouchPointer,
  tapStep,
  type Tap,
} from '../../src/renderer/src/features/cells/cellTap'
import {
  claimStrip,
  lastPointerWasTouch,
  notePointer,
  releaseStrip,
  takeHandover,
} from '../../src/renderer/src/features/cells/touchStrip'

function doubles(taps: readonly Tap[]): boolean[] {
  let last: Tap | null = null
  return taps.map((tap) => {
    const result = tapStep(last, tap)
    last = result.last
    return result.double
  })
}
const tap = (at: number, x = 50, y = 50): Tap => ({ at, x, y })

describe('tapStep', () => {
  it('two quick taps are one double-tap', () => {
    expect(doubles([tap(0), tap(DOUBLE_TAP_MS)])).toEqual([false, true])
  })

  it('slow taps, or taps far apart, are single ones', () => {
    expect(doubles([tap(0), tap(DOUBLE_TAP_MS + 1)])).toEqual([false, false])
    expect(doubles([tap(0), tap(100, 51 + DOUBLE_TAP_PX)])).toEqual([false, false])
  })

  it('a third tap does not undo the double-tap', () => {
    expect(doubles([tap(0), tap(150), tap(300)])).toEqual([false, true, false])
    expect(doubles([tap(0), tap(150), tap(300), tap(450)])).toEqual([false, true, false, true])
  })

  it('a tap that came too late starts the next pair', () => {
    expect(doubles([tap(0), tap(1000), tap(1200)])).toEqual([false, false, true])
  })
})

describe('touchStrip', () => {
  it('counts touch and pen, not a mouse', () => {
    expect(['touch', 'pen', 'mouse', ''].map(isTouchPointer)).toEqual([true, true, false, false])
    notePointer('touch')
    expect(lastPointerWasTouch()).toBe(true)
    notePointer('mouse')
    expect(lastPointerWasTouch()).toBe(false)
  })

  it('showing one strip hides the other, once', () => {
    const a = vi.fn()
    const b = vi.fn()
    claimStrip(a)
    claimStrip(a)
    expect(a).not.toHaveBeenCalled()
    claimStrip(b)
    expect(a).toHaveBeenCalledOnce()
    releaseStrip(b, 's', false, 0)
    claimStrip(a)
    expect(b).not.toHaveBeenCalled()
  })

  it('hands a shown strip to the next overlay in the same slot only', () => {
    const hide = vi.fn()
    releaseStrip(hide, 's1', true, 1000)
    expect(takeHandover('s1', 1010)).toBe(true)
    expect(takeHandover('s1', 1010)).toBe(false)
    releaseStrip(hide, 's1', true, 1000)
    expect(takeHandover('s2', 1010)).toBe(false)
    releaseStrip(hide, 's1', true, 1000)
    expect(takeHandover('s1', 5000)).toBe(false)
    releaseStrip(hide, 's1', false, 1000)
    expect(takeHandover('s1', 1010)).toBe(false)
  })
})
