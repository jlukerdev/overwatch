// Which tab a key moves to: the pure half of ./Tabs (tests/renderer/tabs.test.ts).

/**
 * The tab a key pressed on the tab list moves to (the WAI-ARIA tabs pattern, horizontal, with
 * automatic activation): Left / Right step and wrap around, Home / End jump to the first / last.
 * `null` for every other key, which the tab list then leaves alone.
 */
export function tabForKey<T extends string>(tabs: readonly T[], current: T, key: string): T | null {
  const index = tabs.indexOf(current)
  const count = tabs.length
  const at = (i: number): T => tabs[(i + count) % count] ?? current
  switch (key) {
    case 'ArrowRight':
      return at(index + 1)
    case 'ArrowLeft':
      return at(index - 1)
    case 'Home':
      return at(0)
    case 'End':
      return at(count - 1)
    default:
      return null
  }
}
