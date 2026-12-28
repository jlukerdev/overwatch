/** Where the server's parts write their log lines. The console in the app, which is teed and redacted. */
export interface ServerLog {
  info(line: string): void
  warn(line: string): void
  error(line: string): void
}

/** An unexpected error for the log: its message only, and the redactor still sees the line. */
export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
