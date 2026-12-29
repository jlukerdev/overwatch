/** A View change that is refused, thrown inside the config write to abandon it. Safe to show. */
export class ViewChangeError extends Error {
  readonly kind: 'not-found' | 'bad-request'

  constructor(kind: 'not-found' | 'bad-request', message: string) {
    super(message)
    this.name = 'ViewChangeError'
    this.kind = kind
  }
}
