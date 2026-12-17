// CON-2 on Linux (F1.0.3-4): the `--password-store` switch before `ready`, and the `basic_text`
// fallback after it. Plain Node: both Electron objects are fakes.
import { describe, expect, it, vi } from 'vitest'
import { redactLogText } from '../../src/main/log/redact'
import {
  applyPasswordStoreSwitch,
  describePasswordStoreSwitch,
  PASSWORD_STORE_BASIC,
  PASSWORD_STORE_SWITCH,
  prepareLinuxKeystore,
  type LinuxStorageBackend,
} from '../../src/main/secrets/linuxKeystore'

function fakeCommandLine(existing: readonly string[] = []) {
  return {
    hasSwitch: vi.fn((name: string) => existing.includes(name)),
    appendSwitch: vi.fn(),
  }
}

function fakeSafeStorage(backend: LinuxStorageBackend | (() => string)) {
  return {
    getSelectedStorageBackend: vi.fn(typeof backend === 'function' ? backend : () => backend),
    setUsePlainTextEncryption: vi.fn(),
  }
}

function fakeLog() {
  return { info: vi.fn<(line: string) => void>(), warn: vi.fn<(line: string) => void>() }
}

describe('applyPasswordStoreSwitch (before ready)', () => {
  it('always asks Chromium for its built-in key on Linux, never the keyring', () => {
    const commandLine = fakeCommandLine()
    expect(applyPasswordStoreSwitch('linux', commandLine)).toBe('basic')
    expect(commandLine.appendSwitch).toHaveBeenCalledExactlyOnceWith('password-store', 'basic')
    expect(PASSWORD_STORE_SWITCH).toBe('password-store')
    expect(PASSWORD_STORE_BASIC).toBe('basic')
  })

  it('leaves a --password-store the user passed alone', () => {
    const commandLine = fakeCommandLine(['password-store'])
    expect(applyPasswordStoreSwitch('linux', commandLine)).toBe('user')
    expect(commandLine.appendSwitch).not.toHaveBeenCalled()
  })

  it.each(['darwin', 'win32'] as const)('does nothing on %s', (platform) => {
    const commandLine = fakeCommandLine()
    expect(applyPasswordStoreSwitch(platform, commandLine)).toBe('not-linux')
    expect(commandLine.hasSwitch).not.toHaveBeenCalled()
    expect(commandLine.appendSwitch).not.toHaveBeenCalled()
  })
})

describe('describePasswordStoreSwitch', () => {
  it('says which store was chosen and why', () => {
    expect(describePasswordStoreSwitch('not-linux')).toBeNull()
    expect(describePasswordStoreSwitch('user')).toBe(
      "[secrets] Linux password store: the user's --password-store is kept.",
    )
    expect(describePasswordStoreSwitch('basic')).toBe(
      '[secrets] Linux password store: basic (OverWatch does not use the keyring on Linux).',
    )
  })
})

describe('prepareLinuxKeystore (after ready)', () => {
  it('keeps storing with the built-in key on basic_text, and warns once', () => {
    const safeStorage = fakeSafeStorage('basic_text')
    const log = fakeLog()
    expect(prepareLinuxKeystore({ platform: 'linux', safeStorage, log })).toEqual({
      backend: 'basic_text',
      plainText: true,
    })
    expect(safeStorage.setUsePlainTextEncryption).toHaveBeenCalledExactlyOnceWith(true)
    expect(log.info).toHaveBeenCalledExactlyOnceWith('[secrets] Linux keystore backend: basic_text')
    expect(log.warn).toHaveBeenCalledOnce()
    expect(log.warn.mock.calls[0]?.[0]).toContain('built-in key')
  })

  it('writes log lines the redactor leaves whole (NFR-9 must not eat "basic …")', () => {
    const log = fakeLog()
    prepareLinuxKeystore({ platform: 'linux', safeStorage: fakeSafeStorage('basic_text'), log })
    const lines = [
      ...log.info.mock.calls.map(([line]) => line),
      ...log.warn.mock.calls.map(([line]) => line),
      describePasswordStoreSwitch('basic') ?? '',
      describePasswordStoreSwitch('user') ?? '',
    ]
    for (const line of lines) expect(redactLogText(line)).toBe(line)
  })

  it.each(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'] as const)(
    'uses the keyring as is on %s',
    (backend) => {
      const safeStorage = fakeSafeStorage(backend)
      const log = fakeLog()
      expect(prepareLinuxKeystore({ platform: 'linux', safeStorage, log })).toEqual({
        backend,
        plainText: false,
      })
      expect(safeStorage.setUsePlainTextEncryption).not.toHaveBeenCalled()
      expect(log.info).toHaveBeenCalledExactlyOnceWith(
        `[secrets] Linux keystore backend: ${backend}`,
      )
      expect(log.warn).not.toHaveBeenCalled()
    },
  )

  it('does not weaken storage on an unknown backend: CON-2 stays strict', () => {
    const safeStorage = fakeSafeStorage('unknown')
    expect(prepareLinuxKeystore({ platform: 'linux', safeStorage })).toEqual({
      backend: 'unknown',
      plainText: false,
    })
    expect(safeStorage.setUsePlainTextEncryption).not.toHaveBeenCalled()
  })

  it.each(['darwin', 'win32'] as const)('never calls a Linux API on %s', (platform) => {
    const safeStorage = fakeSafeStorage('basic_text')
    const log = fakeLog()
    expect(prepareLinuxKeystore({ platform, safeStorage, log })).toEqual({
      backend: null,
      plainText: false,
    })
    expect(safeStorage.getSelectedStorageBackend).not.toHaveBeenCalled()
    expect(safeStorage.setUsePlainTextEncryption).not.toHaveBeenCalled()
    expect(log.info).not.toHaveBeenCalled()
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('never throws: a failing backend query stays on the strict path', () => {
    const safeStorage = fakeSafeStorage(() => {
      throw new Error('boom')
    })
    const log = fakeLog()
    expect(prepareLinuxKeystore({ platform: 'linux', safeStorage, log })).toEqual({
      backend: 'unknown',
      plainText: false,
    })
    expect(safeStorage.setUsePlainTextEncryption).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledOnce()
  })

  it('never throws: a refused built-in key is not reported as plain-text storage', () => {
    const safeStorage = fakeSafeStorage('basic_text')
    safeStorage.setUsePlainTextEncryption.mockImplementation(() => {
      throw new Error('boom')
    })
    expect(prepareLinuxKeystore({ platform: 'linux', safeStorage }).plainText).toBe(false)
  })
})
