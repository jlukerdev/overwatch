// Whether a page can set how loud a video plays (AUD-3). iPhones and iPads leave that to the volume
// buttons: `video.volume` always reads 1 there, so a slider would do nothing. Some iOS versions show
// the new value until the end of the task, so it is read again in the next one, long before a cell can
// be filled.
let settable = true

if (typeof document !== 'undefined') {
  const probe = document.createElement('video')
  const check = (): void => {
    settable = probe.volume === 0.5
  }
  probe.volume = 0.5
  check()
  setTimeout(check, 0)
}

export function canSetVolume(): boolean {
  return settable
}
