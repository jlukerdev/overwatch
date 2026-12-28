// The tabs of an Editor's Settings on an OverWatch Server. The desktop app has only the first part,
// so it shows no tabs.

/** The tabs, in the order they are drawn; Settings always opens on the first. */
export const SETTINGS_TABS = ['system', 'devices', 'import'] as const

export type SettingsTab = (typeof SETTINGS_TABS)[number]

export const SETTINGS_TAB_LABELS: Readonly<Record<SettingsTab, string>> = {
  system: 'Camera system',
  devices: 'Devices',
  import: 'Import',
}
