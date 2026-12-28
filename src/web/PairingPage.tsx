// DEV-1: all an unpaired browser gets. It asks for the one-time code and a name for this device; the
// server answers with the session cookie and who the device now is.
import { useState, type JSX, type SyntheticEvent } from 'react'
import {
  API_PATHS,
  MAX_DEVICE_NAME_LENGTH,
  PairInputSchema,
  SessionInfoSchema,
} from '@shared/server'
import { AppIcon } from '../renderer/src/ui/icons'
import { StatusLine } from '../renderer/src/ui/StatusLine'
import type { Post } from './http'
import { pairingFieldErrors, type PairingFieldErrors } from './pairingForm'
import { callServer } from './serverApi'
import type { PairedSession } from './transport'

const PAIR_CALL = { path: API_PATHS.pair, request: PairInputSchema, value: SessionInfoSchema }

export function PairingPage({
  post,
  onPaired,
}: {
  readonly post: Post
  readonly onPaired: (session: PairedSession) => void
}): JSX.Element {
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [errors, setErrors] = useState<PairingFieldErrors>({})
  const [failure, setFailure] = useState<string | null>(null)
  const [pairing, setPairing] = useState(false)

  const pair = async (event: SyntheticEvent): Promise<void> => {
    event.preventDefault()
    if (pairing) return
    const found = pairingFieldErrors({ code, name })
    setErrors(found)
    setFailure(null)
    if (found.code !== undefined || found.name !== undefined) return
    setPairing(true)
    const result = await callServer(post, PAIR_CALL, { code, name })
    setPairing(false)
    if (!result.ok) setFailure(result.error.message)
    else if (result.value.paired) onPaired(result.value)
    else setFailure('This device could not be paired. Try again.')
  }

  return (
    <main className="app webPage">
      <form className="webPage__box" noValidate onSubmit={(event) => void pair(event)}>
        <p className="app__brand">
          <AppIcon />
          OverWatch
        </p>
        <div className="card webPage__card">
          <h1 className="card__title webPage__title">Pair this device</h1>
          <p className="card__hint">You only do this once.</p>

          <div className="field">
            <label className="field__label" htmlFor="pair-code">
              Pairing code
            </label>
            <input
              id="pair-code"
              className="field__input webPage__input webPage__code"
              type="text"
              autoComplete="one-time-code"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              maxLength={32}
              placeholder="ABCD-EFGH"
              value={code}
              aria-invalid={errors.code !== undefined}
              aria-describedby={errors.code === undefined ? 'pair-code-hint' : 'pair-code-error'}
              onChange={(event) => {
                setCode(event.target.value)
                setErrors((current) => ({ ...current, code: undefined }))
              }}
            />
            {errors.code === undefined ? null : (
              <p className="field__error webPage__line" id="pair-code-error" role="alert">
                {errors.code}
              </p>
            )}
            <p className="field__hint webPage__line" id="pair-code-hint">
              An Editor device can create one in Settings, under Devices.
            </p>
          </div>

          <div className="field">
            <label className="field__label" htmlFor="pair-name">
              Name for this device
            </label>
            <input
              id="pair-name"
              className="field__input webPage__input"
              type="text"
              autoComplete="off"
              maxLength={MAX_DEVICE_NAME_LENGTH}
              placeholder="Kitchen iPad"
              value={name}
              aria-invalid={errors.name !== undefined}
              aria-describedby={errors.name === undefined ? undefined : 'pair-name-error'}
              onChange={(event) => {
                setName(event.target.value)
                setErrors((current) => ({ ...current, name: undefined }))
              }}
            />
            {errors.name === undefined ? null : (
              <p className="field__error webPage__line" id="pair-name-error" role="alert">
                {errors.name}
              </p>
            )}
          </div>

          <button
            type="submit"
            className="button button--primary webPage__submit"
            aria-disabled={pairing}
          >
            {pairing ? 'Pairing…' : 'Pair'}
          </button>
          {failure === null ? null : (
            <StatusLine kind="error" role="alert" className="webPage__outcome">
              {failure}
            </StatusLine>
          )}
        </div>
      </form>
    </main>
  )
}
