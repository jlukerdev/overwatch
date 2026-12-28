// Settings on an OverWatch Server (DEV-1/2): the paired devices for an Editor, and the one short
// card a View-only device gets instead of the settings. Neither exists in the desktop app.
//
// The server pushes nothing about devices, so the list is read again on a timer, and more often
// while a pairing code is on screen: that is how the card notices that the code was used.
import { useCallback, useEffect, useState, type JSX, type SyntheticEvent } from 'react'
import type { IpcResult } from '@shared/ipc'
import {
  MAX_DEVICE_NAME_LENGTH,
  type Device,
  type DeviceRole,
  type PairingCode,
  type ViewProtectServerApi,
} from '@shared/server'
import { confirmDialog } from '../../ui/ConfirmDialog'
import { CheckIcon, GridIcon, PencilIcon, PlusIcon, TrashIcon } from '../../ui/icons'
import { StatusLine } from '../../ui/StatusLine'
import {
  codeExpiryText,
  isLastEditor,
  lastSeenText,
  newlyPaired,
  ROLE_LABELS,
  sortDevices,
} from './deviceText'

const REFRESH_MS = 30_000
const REFRESH_WITH_CODE_MS = 3000

const LAST_EDITOR_TITLE = 'This is the only Editor. Make another device an Editor first.'

export function ViewerCard({ server }: { readonly server: ViewProtectServerApi }): JSX.Element {
  return (
    <section className="card" aria-labelledby="settings-device-title">
      <h2 className="card__title settings__groupTitle" id="settings-device-title">
        This device
      </h2>
      <dl className="settings__facts">
        <dt className="field__label">Name</dt>
        <dd>{server.deviceName}</dd>
        <dt className="field__label">Role</dt>
        <dd>{ROLE_LABELS[server.role]}</dd>
      </dl>
      <p className="app__muted">Only an Editor device can change settings.</p>
    </section>
  )
}

interface ShownCode {
  readonly pairing: PairingCode
  /** On `performance.now()`'s clock, which nobody can set. */
  readonly expiresAt: number
  /** The devices there were when it was made (`newlyPaired`). */
  readonly before: ReadonlySet<string>
}

/** The time of day, for "last seen", and a clock that only runs forward, for a code's time left. */
function readClocks(): { readonly wall: number; readonly steady: number } {
  return { wall: Date.now(), steady: performance.now() }
}

export function DevicesCard({ server }: { readonly server: ViewProtectServerApi }): JSX.Element {
  const [devices, setDevices] = useState<readonly Device[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(readClocks)
  const [pairingOpen, setPairingOpen] = useState(false)
  const [code, setCode] = useState<ShownCode | null>(null)
  const [paired, setPaired] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const waiting = code !== null
  const refresh = useCallback(async (): Promise<void> => {
    const result = await server.listDevices()
    setNow(readClocks())
    if (result.ok) setDevices(result.value)
    // Shown only while there is no list: a failed re-read keeps the one there is.
    setLoadError(result.ok ? null : result.error.message)
  }, [server])
  useEffect(() => {
    const first = window.setTimeout(() => void refresh(), 0)
    const timer = window.setInterval(
      () => void refresh(),
      waiting ? REFRESH_WITH_CODE_MS : REFRESH_MS,
    )
    return () => {
      window.clearTimeout(first)
      window.clearInterval(timer)
    }
  }, [refresh, waiting])

  // The code was used: say so in its place. Adjusted during render, as the app does elsewhere.
  const joined =
    code === null || devices === null ? null : newlyPaired(code.before, devices, code.pairing.role)
  if (joined !== null) {
    setCode(null)
    setPairingOpen(false)
    setPaired(joined.name)
  }

  /** One change at a time; every one answers with the whole list. */
  const change = async (call: () => Promise<IpcResult<Device[]>>): Promise<boolean> => {
    if (busy) return false
    setBusy(true)
    setError(null)
    setPaired(null)
    const result = await call()
    setBusy(false)
    if (result.ok) setDevices(result.value)
    else {
      setError(result.error.message)
      // A removal can fail to be saved and still have taken effect.
      void refresh()
    }
    return result.ok
  }

  const createCode = async (role: DeviceRole): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    const before = new Set((devices ?? []).map((device) => device.id))
    const result = await server.createPairingCode({ role })
    const answered = readClocks()
    setBusy(false)
    setNow(answered)
    if (result.ok) {
      const expiresAt = answered.steady + result.value.expiresInMs
      setCode({ pairing: result.value, expiresAt, before })
    } else setError(result.error.message)
  }

  const setRole = async (device: Device, role: DeviceRole): Promise<void> => {
    const own = device.id === server.deviceId
    if (
      own &&
      !(await confirmDialog({
        title: 'Make this device View-only?',
        message: 'You will not be able to change settings here. Another Editor can undo this.',
        confirmLabel: 'Make View-only',
      }))
    ) {
      return
    }
    await change(() => server.setDeviceRole({ id: device.id, role }))
  }

  const remove = async (device: Device): Promise<void> => {
    const own = device.id === server.deviceId
    const confirmed = await confirmDialog({
      title: own ? 'Remove this device?' : `Remove "${device.name}"?`,
      message: `${own ? 'It' : 'The device'} is disconnected at once and needs a new code to use OverWatch again.`,
      confirmLabel: 'Remove device',
      danger: true,
    })
    if (confirmed) await change(() => server.revokeDevice({ id: device.id }))
  }

  return (
    <section className="card" aria-labelledby="settings-devices-title">
      <div className="row settings__cardHead">
        <h2 className="card__title settings__groupTitle" id="settings-devices-title">
          Devices
        </h2>
        {pairingOpen ? null : (
          <button
            type="button"
            className="button button--primary settings__push"
            disabled={devices === null}
            onClick={() => {
              setPairingOpen(true)
              setPaired(null)
              setError(null)
            }}
          >
            <PlusIcon />
            Pair a device
          </button>
        )}
      </div>
      <p className="card__hint">The iPads, phones and computers that can open OverWatch.</p>

      {pairingOpen ? (
        <PairPanel
          code={code?.pairing ?? null}
          expiry={code === null ? null : codeExpiryText(code.expiresAt - now.steady)}
          busy={busy}
          onCreate={(role) => void createCode(role)}
          onAnother={() => {
            setCode(null)
          }}
          onClose={() => {
            setPairingOpen(false)
            setCode(null)
          }}
        />
      ) : null}
      {paired === null ? null : (
        <StatusLine kind="ok" role="status" className="settings__outcome">
          {paired} is paired.
        </StatusLine>
      )}
      {error === null ? null : (
        <StatusLine kind="error" role="alert" className="settings__outcome">
          {error}
        </StatusLine>
      )}

      {devices === null ? (
        loadError === null ? (
          <StatusLine kind="muted" busy role="status">
            Reading the devices…
          </StatusLine>
        ) : (
          <StatusLine kind="error" role="alert">
            {loadError}
          </StatusLine>
        )
      ) : (
        <ul className="devices__list">
          {sortDevices(devices, server.deviceId).map((device) => (
            <li key={device.id} className="devices__item">
              {renaming === device.id ? (
                <RenameForm
                  device={device}
                  busy={busy}
                  onCancel={() => {
                    setRenaming(null)
                  }}
                  onSave={(name) => {
                    void change(() => server.renameDevice({ id: device.id, name })).then((ok) => {
                      if (ok) setRenaming(null)
                    })
                  }}
                />
              ) : (
                <DeviceRow
                  device={device}
                  own={device.id === server.deviceId}
                  lastEditor={isLastEditor(devices, device)}
                  now={now.wall}
                  busy={busy}
                  onRename={() => {
                    setRenaming(device.id)
                  }}
                  onRole={(role) => void setRole(device, role)}
                  onRemove={() => void remove(device)}
                />
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function DeviceRow({
  device,
  own,
  lastEditor,
  now,
  busy,
  onRename,
  onRole,
  onRemove,
}: {
  readonly device: Device
  readonly own: boolean
  readonly lastEditor: boolean
  readonly now: number
  readonly busy: boolean
  readonly onRename: () => void
  readonly onRole: (role: DeviceRole) => void
  readonly onRemove: () => void
}): JSX.Element {
  const other: DeviceRole = device.role === 'editor' ? 'viewer' : 'editor'
  const blocked = lastEditor ? LAST_EDITOR_TITLE : undefined
  return (
    <>
      <div className="devices__text">
        <span className="row settings__labelRow">
          <span className="devices__name">{device.name}</span>
          {own ? <span className="settings__chip">This device</span> : null}
        </span>
        <span className="field__hint">
          {ROLE_LABELS[device.role]} · {lastSeenText(device, now)}
        </span>
      </div>
      <div className="row devices__actions">
        <button
          type="button"
          className="button"
          aria-label={`Rename ${device.name}`}
          aria-disabled={busy}
          onClick={onRename}
        >
          <PencilIcon />
          Rename
        </button>
        <button
          type="button"
          className="button"
          aria-label={`Make ${device.name} ${ROLE_LABELS[other]}`}
          disabled={lastEditor}
          aria-disabled={busy}
          title={blocked}
          onClick={() => {
            onRole(other)
          }}
        >
          Make {ROLE_LABELS[other]}
        </button>
        <button
          type="button"
          className="button button--danger"
          aria-label={`Remove ${device.name}`}
          disabled={lastEditor}
          aria-disabled={busy}
          title={blocked}
          onClick={onRemove}
        >
          <TrashIcon />
          Remove
        </button>
      </div>
    </>
  )
}

function RenameForm({
  device,
  busy,
  onSave,
  onCancel,
}: {
  readonly device: Device
  readonly busy: boolean
  readonly onSave: (name: string) => void
  readonly onCancel: () => void
}): JSX.Element {
  const [name, setName] = useState(device.name)
  const submit = (event: SyntheticEvent): void => {
    event.preventDefault()
    if (name.trim() !== '') onSave(name)
  }
  return (
    <form className="row devices__rename" onSubmit={submit}>
      <input
        className="field__input settings__grow"
        type="text"
        autoFocus
        autoComplete="off"
        aria-label={`New name for ${device.name}`}
        maxLength={MAX_DEVICE_NAME_LENGTH}
        value={name}
        onChange={(event) => {
          setName(event.target.value)
        }}
      />
      <button
        type="submit"
        className="button button--primary"
        disabled={name.trim() === ''}
        aria-disabled={busy}
      >
        <CheckIcon />
        Save
      </button>
      <button type="button" className="button button--ghost" onClick={onCancel}>
        Cancel
      </button>
    </form>
  )
}

const ROLE_CHOICES: readonly {
  readonly role: DeviceRole
  readonly hint: string
  readonly icon: JSX.Element
}[] = [
  { role: 'viewer', hint: 'Watches cameras. Changes nothing.', icon: <GridIcon /> },
  {
    role: 'editor',
    hint: 'Also changes Views, cameras and settings, and pairs devices.',
    icon: <PencilIcon />,
  },
]

/** Pair a device: choose the role, then show the code until it is used, expired or closed. */
function PairPanel({
  code,
  expiry,
  busy,
  onCreate,
  onAnother,
  onClose,
}: {
  readonly code: PairingCode | null
  /** How long the code still works, or `null` once it does not. */
  readonly expiry: string | null
  readonly busy: boolean
  readonly onCreate: (role: DeviceRole) => void
  readonly onAnother: () => void
  readonly onClose: () => void
}): JSX.Element {
  const [role, setRole] = useState<DeviceRole>('viewer')

  if (code !== null) {
    return (
      <div className="devices__pair" role="status">
        {expiry === null ? (
          <p className="devices__line">This code has expired.</p>
        ) : (
          <>
            <p className="devices__line">
              Open OverWatch on the new device and enter this code. It becomes{' '}
              {code.role === 'editor' ? 'an Editor' : 'a View-only device'}.
            </p>
            <p className="mono devices__code">{code.code}</p>
            <p className="field__hint devices__line">{expiry}</p>
          </>
        )}
        <div className="row">
          {expiry === null ? (
            <button type="button" className="button button--primary" onClick={onAnother}>
              New code
            </button>
          ) : null}
          <button type="button" className="button" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="devices__pair">
      <div className="choiceCards">
        <h3 className="settings__subhead" id="devices-role-title">
          What can the new device do?
        </h3>
        <div className="choiceCards__list" role="radiogroup" aria-labelledby="devices-role-title">
          {ROLE_CHOICES.map((choice) => (
            <label key={choice.role} className="choiceCard">
              <input
                type="radio"
                className="visuallyHidden"
                name="device-role"
                value={choice.role}
                checked={role === choice.role}
                onChange={() => {
                  setRole(choice.role)
                }}
              />
              <span className="choiceCard__icon">{choice.icon}</span>
              <span className="choiceCard__text">
                <span className="choiceCard__title">{ROLE_LABELS[choice.role]}</span>
                <span className="choiceCard__hint">{choice.hint}</span>
              </span>
              <span className="choiceCard__check" aria-hidden="true">
                <CheckIcon />
              </span>
            </label>
          ))}
        </div>
      </div>
      <div className="row">
        <button
          type="button"
          className="button button--primary"
          aria-disabled={busy}
          onClick={() => {
            onCreate(role)
          }}
        >
          Create code
        </button>
        <button type="button" className="button button--ghost" onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  )
}
