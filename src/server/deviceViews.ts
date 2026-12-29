// DEV-3: the Views as one device sees them: the global ones from config.json, then its own from its
// record in devices.json. Also which View it opens on, its default, and whether it opens in focus mode.
//
// **Two Views with one id.** Adding one that the device can see is refused, but an import can bring
// back a global View whose id a device has used since. The global one keeps the id, because the record
// of another device must not decide what an Editor may import. The personal one is shown, and from the
// next change stored, under another id, so both stay reachable.
import type { Settings, View } from '@shared/models'
import type { DeviceRecord } from './devices'

export function personalViews(
  device: DeviceRecord | null,
  mode: Settings['mode'],
  globals: readonly View[],
): View[] {
  const own = device?.personalViews[mode] ?? []
  const taken = new Set([...globals, ...own].map(({ id }) => id))
  const globalIds = new Set(globals.map(({ id }) => id))
  return own.map((view) => {
    if (!globalIds.has(view.id)) return view
    let id = view.id
    while (taken.has(id)) id = `${id}-personal`
    taken.add(id)
    return { ...view, id }
  })
}

/** `settings` has the global Views of the active mode. An id that names no View any more is ignored. */
export function settingsFor(
  device: DeviceRecord | null,
  settings: Settings,
): { readonly settings: Settings; readonly personalViewIds: string[] } {
  const { mode } = settings
  const personal = personalViews(device, mode, settings.views)
  const views = [...settings.views, ...personal]
  const existing = (id: string | null | undefined): string | null =>
    views.find((view) => view.id === id)?.id ?? null
  return {
    settings: {
      ...settings,
      views,
      lastViewId:
        existing(device?.lastViews[mode]) ?? existing(settings.lastViewId) ?? views[0]?.id ?? null,
      defaultViewId: existing(device?.defaultViews[mode]),
      ui: { ...settings.ui, launchFullScreen: device?.launchInFocus ?? false },
    },
    personalViewIds: personal.map(({ id }) => id),
  }
}
