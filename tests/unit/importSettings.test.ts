// DEV-3: what a server takes from a desktop app's config.json.
import { SettingsSchema, ViewSchema, type View } from '@shared/models'
import { describe, expect, it } from 'vitest'
import { mergeImport, parseImport } from '../../src/core/config/importSettings'
import { CONFIG_SCHEMA_VERSION, ConfigSchema, type Config } from '../../src/core/config/schema'

const view = (id: string, name = id): View =>
  ViewSchema.parse({ id, name, cols: 1, rows: 1, cells: [{ col: 0, row: 0 }] })
const stream = (n: number, name: string) => ({
  id: `rtsp-00000000-0000-4000-8000-00000000000${String(n)}`,
  name,
})
const config = (settings: Record<string, unknown> = {}): Config =>
  ConfigSchema.parse({ schemaVersion: CONFIG_SCHEMA_VERSION, ...settings })

describe('parseImport', () => {
  it('reads a config.json, also an older one and one with a byte order mark', () => {
    const file = config({ views: [view('a')] })
    expect(parseImport(`\uFEFF${JSON.stringify(file)}`)).toEqual({ ok: true, config: file })
    const v1 = {
      schemaVersion: 1,
      views: [{ id: 'a', name: 'a', cols: 1, rows: 1, cells: [{ cameraIds: ['c'] }] }],
    }
    const old = parseImport(JSON.stringify(v1))
    expect(old.ok && old.config.views[0]?.cells[0]).toMatchObject({ col: 0, row: 0, colSpan: 1 })
  })

  it.each([
    'SECRET-TEXT',
    '[]',
    'null',
    '{}',
    '{"schemaVersion":2,"views":[{"id":"SECRET-TEXT"}]}',
  ])('refuses %j in plain words, without quoting it', (text) => {
    const parsed = parseImport(text)
    if (parsed.ok) throw new Error('accepted')
    expect(parsed.reason).toMatch(/not a config\.json/)
    expect(parsed.reason).not.toContain('SECRET-TEXT')
  })

  it('says when the file is newer than this server', () => {
    const text = JSON.stringify({ schemaVersion: CONFIG_SCHEMA_VERSION + 1 })
    const parsed = parseImport(text)
    expect(parsed.ok ? '' : parsed.reason).toMatch(/newer/)
  })
})

describe('mergeImport', () => {
  const file = config({
    console: { host: '192.0.2.99' },
    views: [view('a', 'Theirs'), view('b'), view('b', 'Twice')],
    lastViewId: 'b',
    defaultViewId: 'b',
    mode: 'rtsp',
    doorLinks: { cam1: 'theirs', cam2: 'd2' },
    rtsp: { views: [view('a', 'RTSP')], streams: [stream(1, 'Garage'), stream(2, 'Hall')] },
  })
  const latest = config({
    console: { host: '192.0.2.1' },
    views: [view('a', 'Ours')],
    doorLinks: { cam1: 'ours' },
    rtsp: { streams: [stream(2, 'Hallway'), stream(3, 'garage')] },
  })

  it('adds what is missing, in both modes, and replaces nothing', () => {
    const before = structuredClone(latest)
    const { config: merged, result } = mergeImport(latest, file)
    expect(result).toEqual({ views: 2, streams: 1, doorLinks: 1, skipped: 4 })
    expect(merged.views.map((v) => v.name)).toEqual(['Ours', 'b'])
    expect(merged.rtsp.views.map((v) => v.name)).toEqual(['RTSP'])
    expect(merged.doorLinks).toEqual({ cam1: 'ours', cam2: 'd2' })
    // A View may show it, so it is not dropped for a name that is taken.
    expect(merged.rtsp.streams.map((s) => s.name)).toEqual(['Hallway', 'garage', 'Garage (2)'])
    const { views, doorLinks, rtsp, ...rest } = merged
    expect([views.length, Object.keys(doorLinks).length, rtsp.lastViewId]).toEqual([2, 2, null])
    expect(rest).toEqual({ ...rest, console: latest.console, mode: 'protect', lastViewId: null })
    expect(latest).toEqual(before)
  })

  it('changes nothing the second time', () => {
    const once = mergeImport(latest, file).config
    const twice = mergeImport(once, file)
    expect(twice.config).toEqual(once)
    expect(twice.result).toEqual({ views: 0, streams: 0, doorLinks: 0, skipped: 8 })
  })

  it('keeps a long stream name within its limit', () => {
    const long = 'x'.repeat(64)
    const merged = mergeImport(
      config({ rtsp: { streams: [stream(1, long)] } }),
      config({ rtsp: { streams: [stream(2, long)] } }),
    )
    expect(SettingsSchema.parse(merged.config).rtsp.streams).toHaveLength(2)
    expect(merged.config.rtsp.streams[1]?.name).toBe(`${'x'.repeat(60)} (2)`)
  })
})
