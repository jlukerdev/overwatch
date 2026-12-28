// The tabs of the View editor (VIEW-3) and of Settings on an OverWatch Server (F2.0.0-7):
// src/renderer/src/ui/tabKeys.ts `tabForKey`, over each screen's own list of tabs.
//
// What these tests protect: the order of each list, Settings opening on Camera system (its first
// tab), and the arrow keys walking a list of any length and wrapping.
import { describe, expect, it } from 'vitest'
import {
  SETTINGS_TAB_LABELS,
  SETTINGS_TABS,
} from '../../src/renderer/src/features/settings/settingsTabs'
import { EDITOR_TABS } from '../../src/renderer/src/features/viewEditor/editorTabs'
import { tabForKey } from '../../src/renderer/src/ui/tabKeys'

describe('the tab lists', () => {
  it('lists View before Cell', () => {
    expect(EDITOR_TABS).toEqual(['view', 'cell'])
  })

  it('lists Camera system, Devices, Import', () => {
    expect(SETTINGS_TABS.map((tab) => SETTINGS_TAB_LABELS[tab])).toEqual([
      'Camera system',
      'Devices',
      'Import',
    ])
  })
})

describe('tabForKey', () => {
  it('steps right and left, wrapping at both ends', () => {
    expect(tabForKey(EDITOR_TABS, 'view', 'ArrowRight')).toBe('cell')
    expect(tabForKey(EDITOR_TABS, 'cell', 'ArrowRight')).toBe('view')
    expect(tabForKey(EDITOR_TABS, 'cell', 'ArrowLeft')).toBe('view')
    expect(tabForKey(EDITOR_TABS, 'view', 'ArrowLeft')).toBe('cell')
  })

  it('steps through three tabs in order, wrapping at both ends', () => {
    expect(tabForKey(SETTINGS_TABS, 'system', 'ArrowRight')).toBe('devices')
    expect(tabForKey(SETTINGS_TABS, 'devices', 'ArrowRight')).toBe('import')
    expect(tabForKey(SETTINGS_TABS, 'import', 'ArrowRight')).toBe('system')
    expect(tabForKey(SETTINGS_TABS, 'import', 'ArrowLeft')).toBe('devices')
    expect(tabForKey(SETTINGS_TABS, 'devices', 'ArrowLeft')).toBe('system')
    expect(tabForKey(SETTINGS_TABS, 'system', 'ArrowLeft')).toBe('import')
  })

  it('jumps to the first and last tab on Home and End', () => {
    expect(tabForKey(EDITOR_TABS, 'cell', 'Home')).toBe('view')
    expect(tabForKey(EDITOR_TABS, 'view', 'End')).toBe('cell')
    expect(tabForKey(SETTINGS_TABS, 'devices', 'Home')).toBe('system')
    expect(tabForKey(SETTINGS_TABS, 'devices', 'End')).toBe('import')
  })

  it('leaves every other key alone', () => {
    for (const key of ['ArrowDown', 'ArrowUp', 'Enter', ' ', 'Tab', 'a']) {
      expect(tabForKey(EDITOR_TABS, 'view', key)).toBeNull()
    }
  })
})
