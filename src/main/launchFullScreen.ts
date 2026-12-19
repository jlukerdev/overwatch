// WIN-3: whether this launch opens the window full screen, in focus mode. Pure, no Electron: main
// (src/main/index.ts) reads the inputs and acts on the answer, so the rule is tested on its own.
//
// Two ways in, either is enough:
//  - the "Launch in full screen" setting (`ui.launchFullScreen`, the View editor's checkbox), and
//  - the `--fullscreen` command-line switch, for that launch only. It never writes the setting, so
//    the checkbox keeps showing what the user chose (`overwatch --fullscreen` in a Pi's autostart
//    entry, `open -a OverWatch --args --fullscreen` on macOS, `OverWatch.exe --fullscreen`).
//
// **Never in a perf run** (SPEC §5.4): the harness opens Live by clicking the header's "Live", and
// its summary records the window size, so runs must compare.
//
// Only the **first** window of the process: on macOS the app can stay alive with no window, and the
// one a Dock click opens later is not a launch.

/** The command-line switch, without its dashes, for `app.commandLine.hasSwitch`. */
export const FULL_SCREEN_SWITCH = 'fullscreen'

export interface LaunchFullScreenInputs {
  /** `ui.launchFullScreen` as loaded; `false` when the config could not be read. */
  readonly setting: boolean
  /** Whether `--fullscreen` was on the command line. */
  readonly cliSwitch: boolean
  /** A P2.5 perf run is in progress. */
  readonly perfRun: boolean
  /** This is the process's first window (see the header). */
  readonly firstWindow: boolean
}

/** Whether the window opens full screen and asks the renderer for focus mode (see the header). */
export function launchFullScreenApplies(inputs: LaunchFullScreenInputs): boolean {
  if (inputs.perfRun || !inputs.firstWindow) return false
  return inputs.setting || inputs.cliSwitch
}
