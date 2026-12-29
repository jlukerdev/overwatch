// The boot page's two other states: starting, and something went wrong with one way on.
import type { JSX } from 'react'
import { AlertIcon, RefreshIcon } from '../renderer/src/ui/icons'

export function Starting(): JSX.Element {
  return (
    <main className="app app--centred">
      <div className="emptyState" role="status">
        <span className="spinner emptyState__spinner" aria-hidden="true" />
        <h1 className="emptyState__title">Starting…</h1>
      </div>
    </main>
  )
}

export function Notice({
  title,
  message,
  onRetry,
}: {
  readonly title: string
  readonly message: string
  readonly onRetry: () => void
}): JSX.Element {
  return (
    <main className="app app--centred">
      <div className="emptyState">
        <span className="emptyState__icon emptyState__icon--error">
          <AlertIcon />
        </span>
        <h1 className="emptyState__title">{title}</h1>
        <p className="emptyState__hint" role="alert">
          {message}
        </p>
        <div className="emptyState__actions">
          <button type="button" className="button button--primary" onClick={onRetry}>
            <RefreshIcon />
            Try again
          </button>
        </div>
      </div>
    </main>
  )
}
