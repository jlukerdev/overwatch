/** A reason the server cannot start, as one plain sentence for the terminal. Never holds a secret. */
export class StartupError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StartupError'
  }
}
