// The pointer handlers of a cell's element, shared by `<Cell>` and `<MissingCell>`. A mouse click goes
// straight to `onAct`, as `click` / `dblclick` always have (fillMode.ts). A touch or pen click is a tap
// (./cellTap): one tap shows or hides the controls, two are one `doubletap`.
//
// Everything acts on `click`, never on the press, so no control appears under a finger that is still
// down. Clicks on controls do not get here (CellOverlay stops them), nor do the ones that ended a drag
// or a pinch (features/zoom/ZoomPan.tsx).
import { useRef, type MouseEvent, type PointerEvent, type RefObject } from 'react'
import type { FillClickEvent } from '../fill/fillMode'
import { tapStep, type Tap } from './cellTap'
import type { CellOverlayHandle } from './CellOverlay'
import { lastPointerWasTouch, notePointer } from './touchStrip'

export interface CellTapHandlers {
  readonly onPointerDownCapture: (event: PointerEvent) => void
  readonly onClick: (event: MouseEvent) => void
  readonly onDoubleClick: (event: MouseEvent) => void
}

export function useCellTaps(
  overlay: RefObject<CellOverlayHandle | null>,
  onAct: (event: MouseEvent, type: FillClickEvent['type']) => void,
): CellTapHandlers {
  const lastTap = useRef<Tap | null>(null)
  return {
    // Capture, so a press on a control counts too: its `stopPropagation` is for the bubble phase.
    onPointerDownCapture: (event) => {
      notePointer(event.pointerType)
    },
    onClick: (event) => {
      if (!lastPointerWasTouch()) {
        onAct(event, 'click')
        return
      }
      const tap = { at: event.timeStamp, x: event.clientX, y: event.clientY }
      const result = tapStep(lastTap.current, tap)
      lastTap.current = result.last
      if (result.double) onAct(event, 'doubletap')
      else overlay.current?.toggle()
    },
    onDoubleClick: (event) => {
      // After touch it only repeats what the taps already did, on the browsers that send it.
      if (!lastPointerWasTouch()) onAct(event, 'dblclick')
    },
  }
}
