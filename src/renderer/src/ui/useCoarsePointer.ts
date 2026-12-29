// Whether the device is worked mainly by finger (`pointer: coarse`: an iPad, a phone), for words and
// controls that differ there. Sizes that differ belong in CSS, under the same media query.
import { useSyncExternalStore } from 'react'

const query = window.matchMedia('(pointer: coarse)')

function subscribe(onChange: () => void): () => void {
  query.addEventListener('change', onChange)
  return () => {
    query.removeEventListener('change', onChange)
  }
}

export function useCoarsePointer(): boolean {
  return useSyncExternalStore(subscribe, () => query.matches)
}
