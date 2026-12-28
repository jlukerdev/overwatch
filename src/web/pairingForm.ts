// The pairing page's field checks: the contract's own schema, one message per field.
import { PairInputSchema } from '@shared/server'

export interface PairingFieldErrors {
  readonly code?: string | undefined
  readonly name?: string | undefined
}

export function pairingFieldErrors(input: { code: string; name: string }): PairingFieldErrors {
  const checked = PairInputSchema.safeParse(input)
  if (checked.success) return {}
  const code = checked.error.issues.find((issue) => issue.path[0] === 'code')
  const name = checked.error.issues.some((issue) => issue.path[0] === 'name')
  return {
    ...(code === undefined
      ? {}
      : { code: input.code.trim() === '' ? 'Enter the pairing code.' : code.message }),
    ...(name ? { name: 'Enter a name for this device.' } : {}),
  }
}
