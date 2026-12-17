// WIN-2: the full-screen buttons' one way in — the header's (App) and focus mode's "Exit full
// screen" (LiveScreen). The state is main's: `fullScreen` follows its `windowState` pushes
// (state/appStore.ts), so a change made by View → Toggle Full Screen or the OS's own control shows
// here too, and a press only asks. A refused ask is the outcome of an action away from any form,
// so it is a toast.
import { useAppStore } from '../../state/appStore'
import { showToast } from '../../state/toastStore'

/** Whether the window is full screen, and a setter that asks main to change it. */
export function useFullScreen(): readonly [
  fullScreen: boolean,
  setFullScreen: (on: boolean) => void,
] {
  const fullScreen = useAppStore((s) => s.fullScreen)
  const request = useAppStore((s) => s.setFullScreen)
  const setFullScreen = (on: boolean): void => {
    void request(on).then((result) => {
      if (!result.ok) {
        showToast({
          tone: 'error',
          message: on
            ? 'Full screen could not be turned on.'
            : 'Full screen could not be turned off.',
        })
      }
    })
  }
  return [fullScreen, setFullScreen]
}
