// Settings on an OverWatch Server, Editors only: bring over what the desktop app has, from its
// config.json. The server does the work and only ever adds; the open pages hear of it by `stateChanged`.
import { useRef, useState, type JSX } from 'react'
import type { ViewProtectServerApi } from '@shared/server'
import { StatusLine } from '../../ui/StatusLine'
import { importFileProblem, importOutcomeText } from './deviceText'

interface Outcome {
  readonly kind: 'ok' | 'error'
  readonly text: string
}

export function ImportCard({ server }: { readonly server: ViewProtectServerApi }): JSX.Element {
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<Outcome | null>(null)

  const read = async (file: File): Promise<Outcome> => {
    const problem = importFileProblem(file.size)
    if (problem !== null) return { kind: 'error', text: problem }
    let text: string
    try {
      text = await file.text()
    } catch {
      return { kind: 'error', text: 'That file could not be read.' }
    }
    const result = await server.importConfig({ text })
    return result.ok
      ? { kind: 'ok', text: importOutcomeText(result.value) }
      : { kind: 'error', text: result.error.message }
  }

  const choose = async (file: File): Promise<void> => {
    setBusy(true)
    setOutcome(null)
    const next = await read(file)
    setBusy(false)
    setOutcome(next)
  }

  return (
    <section className="card" aria-labelledby="settings-import-title">
      <h2 className="card__title settings__groupTitle" id="settings-import-title">
        Import from the desktop app
      </h2>
      <p className="card__hint">
        Adds its Views (for everyone), stream names and door links. Nothing here is replaced.
      </p>
      <p className="field__hint">
        Choose <span className="mono">config.json</span> from the “View Protect” folder, in{' '}
        <span className="mono">~/Library/Application Support</span> on a Mac or{' '}
        <span className="mono">%APPDATA%</span> on Windows.
      </p>
      <p className="field__hint">
        Keys and stream addresses are not in it. In Protect mode, enter the keys under Camera
        system; in RTSP mode, enter the addresses on the Streams screen.
      </p>
      <div className="row settings__actions">
        <input
          ref={input}
          type="file"
          accept=".json,application/json"
          hidden
          aria-label="The desktop app’s config.json"
          onChange={(event) => {
            const file = event.target.files?.[0]
            // So that choosing the same file again is a change too.
            event.target.value = ''
            if (file !== undefined) void choose(file)
          }}
        />
        <button
          type="button"
          className="button"
          disabled={busy}
          onClick={() => input.current?.click()}
        >
          Choose file…
        </button>
        {busy ? (
          <StatusLine kind="muted" busy role="status">
            Importing…
          </StatusLine>
        ) : outcome === null ? null : (
          <StatusLine kind={outcome.kind} role={outcome.kind === 'ok' ? 'status' : 'alert'}>
            {outcome.text}
          </StatusLine>
        )}
      </div>
    </section>
  )
}
