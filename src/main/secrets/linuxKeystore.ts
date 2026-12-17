// Linux's keystore for `safeStorage` (CON-2, F1.0.3-4). macOS and Windows never get here: every
// function below is a no-op on any platform but `linux`, and there CON-2's no-plaintext rule is
// unchanged.
//
// **User decision (F1.0.3-4): on Linux, OverWatch never uses the system keyring.** Raspberry Pi OS
// logs in automatically by default, which leaves gnome-keyring locked after a reboot. A keyring
// backend would then pop an "Unlock login keyring" password prompt at launch, and the cameras would
// not connect until someone typed it: no good for an unattended camera wall. So the secrets are
// always kept with Chromium's built-in key (`basic_text`): obscured, but effectively plain text to
// anyone who can read the user's files, and Settings says so (`AppState.keystorePlainText`). This
// is the **one exception** to CON-2's no-plaintext rule, and it is Linux-only.
//
// Two steps:
//
//  1. **Before `ready`** (`applyPasswordStoreSwitch`): append `--password-store=basic`, so Chromium
//     uses `basic_text` whatever the desktop and whatever keyring is running. A `--password-store`
//     the user passed themselves wins and is left alone: the escape hatch for someone who does want
//     their keyring.
//  2. **After `ready`**, before the secrets store is first used (`prepareLinuxKeystore`): read the
//     backend Chromium actually chose. For `basic_text`, turn on the built-in key
//     (`setUsePlainTextEncryption(true)`, which is what makes `isEncryptionAvailable()` true). Any
//     other backend (only possible through the user's own switch) is used as it is, with no
//     fallback and no banner.
//
// `unknown` is deliberately **not** treated as the fallback: Electron reports it only before `ready`
// or when it cannot tell, and weakening storage on a backend we cannot name would be a guess. It
// stays on the strict CON-2 path (whatever `isEncryptionAvailable()` says; false means nothing is
// saved and Settings says so).
//
// **No Electron import.** `app.commandLine` and `safeStorage` are injected as structural ports, so
// the unit tests (plain Node) drive every platform and backend.

/** The values Electron 45's `safeStorage.getSelectedStorageBackend()` documents. */
export type LinuxStorageBackend =
  'basic_text' | 'gnome_libsecret' | 'kwallet' | 'kwallet5' | 'kwallet6' | 'unknown'

/** Chromium's switch choosing the Linux backend, and the one value this app passes. */
export const PASSWORD_STORE_SWITCH = 'password-store'
export const PASSWORD_STORE_BASIC = 'basic'

/** The slice of Electron's `app.commandLine` this module uses. */
export interface CommandLinePort {
  hasSwitch(name: string): boolean
  appendSwitch(name: string, value?: string): void
}

/** The Linux-only slice of Electron's `safeStorage` this module uses. */
export interface LinuxSafeStoragePort {
  getSelectedStorageBackend(): string
  setUsePlainTextEncryption(usePlainText: boolean): void
}

export type PasswordStoreSwitch =
  /** Not Linux: nothing appended. */
  | 'not-linux'
  /** The user passed `--password-store` themselves; it is left as it is. */
  | 'user'
  /** `--password-store=basic` was appended. */
  | 'basic'

/**
 * Step 1, **before `ready`**: on Linux, appends `--password-store=basic` unless a
 * `--password-store` is already on the command line. Does nothing on any other platform.
 */
export function applyPasswordStoreSwitch(
  platform: NodeJS.Platform,
  commandLine: CommandLinePort,
): PasswordStoreSwitch {
  if (platform !== 'linux') return 'not-linux'
  if (commandLine.hasSwitch(PASSWORD_STORE_SWITCH)) return 'user'
  commandLine.appendSwitch(PASSWORD_STORE_SWITCH, PASSWORD_STORE_BASIC)
  return 'basic'
}

/** One log line saying which store was chosen and why. No secrets: fixed text only. */
export function describePasswordStoreSwitch(choice: PasswordStoreSwitch): string | null {
  switch (choice) {
    case 'not-linux':
      return null
    case 'user':
      return "[secrets] Linux password store: the user's --password-store is kept."
    case 'basic':
      return '[secrets] Linux password store: basic (OverWatch does not use the keyring on Linux).'
  }
}

export interface LinuxKeystore {
  /** The backend Chromium chose, or `null` off Linux (no Linux API was called). */
  readonly backend: string | null
  /**
   * True only on Linux with the `basic_text` backend, after `setUsePlainTextEncryption(true)`: the
   * secrets are kept with Chromium's built-in key rather than a keyring (F1.0.3-4).
   */
  readonly plainText: boolean
}

export interface PrepareLinuxKeystoreOptions {
  readonly platform: NodeJS.Platform
  /** Electron's `safeStorage`. Only touched on Linux. */
  readonly safeStorage: LinuxSafeStoragePort
  /** Receives one info line (the backend) and, for the fallback, one warning. No secrets. */
  readonly log?: { info(line: string): void; warn(line: string): void }
}

/**
 * Step 2, **after `ready`** and before the secrets store is first used. Off Linux it returns at once
 * without touching `safeStorage`. On Linux it logs the chosen backend and, for `basic_text` only,
 * turns on Chromium's built-in key so the keys can be stored (user decision, F1.0.3-4). It never
 * throws.
 */
export function prepareLinuxKeystore(options: PrepareLinuxKeystoreOptions): LinuxKeystore {
  if (options.platform !== 'linux') return { backend: null, plainText: false }
  const { safeStorage, log } = options
  // Never throws: `startServices` must still finish so the user can see Settings. A failure here
  // leaves the strict CON-2 path in place, which is the safe side.
  let backend: string
  try {
    backend = safeStorage.getSelectedStorageBackend()
  } catch {
    log?.warn('[secrets] Could not read the Linux keystore backend; treating it as unknown.')
    return { backend: 'unknown', plainText: false }
  }
  log?.info(`[secrets] Linux keystore backend: ${backend}`)
  if (backend !== 'basic_text') return { backend, plainText: false }
  try {
    safeStorage.setUsePlainTextEncryption(true)
  } catch {
    log?.warn('[secrets] Could not turn on the built-in key, so secrets cannot be stored.')
    return { backend, plainText: false }
  }
  // "weak", not "basic": the log redactor reads "basic <word>" as an HTTP Basic value (NFR-9).
  log?.warn(
    "[secrets] On Linux, secrets are stored with Electron's built-in key (weak protection only), " +
      'not in a system keyring. Anyone who can read the data folder could read them.',
  )
  return { backend, plainText: true }
}
