// WIN-3: whether a launch opens the window full screen, in focus mode (src/main/launchFullScreen.ts).
import { describe, expect, it } from 'vitest'
import { FULL_SCREEN_SWITCH, launchFullScreenApplies } from '../../src/main/launchFullScreen'

const base = { setting: false, cliSwitch: false, perfRun: false, firstWindow: true }

describe('launchFullScreenApplies', () => {
  it('is off by default', () => {
    expect(launchFullScreenApplies(base)).toBe(false)
  })

  it('is on with the setting, with the switch, or with both', () => {
    expect(launchFullScreenApplies({ ...base, setting: true })).toBe(true)
    expect(launchFullScreenApplies({ ...base, cliSwitch: true })).toBe(true)
    expect(launchFullScreenApplies({ ...base, setting: true, cliSwitch: true })).toBe(true)
  })

  it('is never on in a perf run (SPEC §5.4)', () => {
    expect(launchFullScreenApplies({ ...base, setting: true, perfRun: true })).toBe(false)
    expect(launchFullScreenApplies({ ...base, cliSwitch: true, perfRun: true })).toBe(false)
  })

  it('applies to the process`s first window only', () => {
    expect(launchFullScreenApplies({ ...base, setting: true, firstWindow: false })).toBe(false)
    expect(launchFullScreenApplies({ ...base, cliSwitch: true, firstWindow: false })).toBe(false)
  })

  it('reads the --fullscreen switch', () => {
    expect(FULL_SCREEN_SWITCH).toBe('fullscreen')
  })
})
