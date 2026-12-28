// A re-read `AppState` is all new objects, most of them saying what the old ones said. Handing the
// old ones back keeps every selector, memo and effect that compares by reference quiet, so another
// device's change to one View does not disturb the rest of the app.

/** `next`, with every part that equals its counterpart in `prev` replaced by that counterpart. */
export function shareEqual<T>(prev: unknown, next: T): T {
  if (Object.is(prev, next)) return next
  if (typeof prev !== 'object' || typeof next !== 'object' || prev === null || next === null) {
    return next
  }
  if (Array.isArray(prev) !== Array.isArray(next)) return next
  const before = prev as Record<string, unknown>
  const after = next as Record<string, unknown>
  const keys = Object.keys(after)
  const shared = keys.map((key): [string, unknown] => [
    key,
    shareEqual(Object.hasOwn(before, key) ? before[key] : undefined, after[key]),
  ])
  const same =
    keys.length === Object.keys(before).length &&
    shared.every(([key, value]) => Object.hasOwn(before, key) && Object.is(before[key], value))
  if (same) return prev as T
  return (Array.isArray(next) ? shared.map(([, value]) => value) : Object.fromEntries(shared)) as T
}
