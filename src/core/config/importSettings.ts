// What an OverWatch Server takes over from a desktop app's config.json (DEV-3): Views of both modes,
// RTSP stream names and door links. The file has no key and no stream address, and nothing else in it
// is meant for another machine.
//
// It only adds. Ids are kept, because Views name streams by id and because that is what makes a second
// import of the same file harmless: whatever is there already is skipped, never replaced.
//
// The file is parsed like the app's own (migrations, then the schema), but a bad one is only refused:
// the store's recovery is for the app's own file. Messages quote nothing from it.
import { MAX_RTSP_STREAM_NAME_LENGTH, type RtspStream } from '@shared/models'
import { validateRtspStreamName } from '@shared/rtsp'
import type { ImportResult } from '@shared/server'
import { migrateConfig } from './migrations'
import { ConfigSchema, type Config } from './schema'

export type ParsedImport =
  { readonly ok: true; readonly config: Config } | { readonly ok: false; readonly reason: string }

const NOT_A_CONFIG =
  'This is not a config.json from the OverWatch app, or it is damaged. Nothing was imported.'
const NEWER =
  'This file is from a newer OverWatch than this server. Update the server first. Nothing was imported.'

export function parseImport(text: string): ParsedImport {
  let raw: unknown
  try {
    // Windows editors put a byte order mark in front.
    raw = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    return { ok: false, reason: NOT_A_CONFIG }
  }
  const migrated = migrateConfig(raw)
  if (!migrated.ok) {
    return { ok: false, reason: migrated.reason === 'newer-version' ? NEWER : NOT_A_CONFIG }
  }
  const parsed = ConfigSchema.safeParse(migrated.config)
  return parsed.success ? { ok: true, config: parsed.data } : { ok: false, reason: NOT_A_CONFIG }
}

/** `latest` with what `file` adds to it. Neither is changed. */
export function mergeImport(
  latest: Config,
  file: Config,
): { readonly config: Config; readonly result: ImportResult } {
  let skipped = 0

  function missing<T extends { readonly id: string }>(have: readonly T[], add: readonly T[]): T[] {
    const ids = new Set(have.map(({ id }) => id))
    const added = add.filter(({ id }) => !ids.has(id) && ids.add(id))
    skipped += add.length - added.length
    return added
  }

  const views = missing(latest.views, file.views)
  const rtspViews = missing(latest.rtsp.views, file.rtsp.views)
  const streams: RtspStream[] = []
  for (const stream of missing(latest.rtsp.streams, file.rtsp.streams)) {
    streams.push({ ...stream, name: freeName(stream.name, [...latest.rtsp.streams, ...streams]) })
  }
  const links = Object.entries(file.doorLinks)
  const newLinks = links.filter(([camera]) => !Object.hasOwn(latest.doorLinks, camera))
  skipped += links.length - newLinks.length

  return {
    config: {
      ...latest,
      views: [...latest.views, ...views],
      doorLinks: Object.fromEntries([...Object.entries(latest.doorLinks), ...newLinks]),
      rtsp: {
        ...latest.rtsp,
        views: [...latest.rtsp.views, ...rtspViews],
        streams: [...latest.rtsp.streams, ...streams],
      },
    },
    result: {
      views: views.length + rtspViews.length,
      streams: streams.length,
      doorLinks: newLinks.length,
      skipped,
    },
  }
}

/** RTSP-1: names are unique. Another stream with the same name gets a number, not dropped: Views show it. */
function freeName(name: string, streams: readonly RtspStream[]): string {
  for (let n = 1; ; n += 1) {
    const suffix = n === 1 ? '' : ` (${String(n)})`
    const candidate = name.slice(0, MAX_RTSP_STREAM_NAME_LENGTH - suffix.length).trimEnd() + suffix
    if (validateRtspStreamName(candidate, streams).ok) return candidate
  }
}

export interface ImportTarget {
  readonly config: { update(mutate: (latest: Config) => Config): Promise<Config> }
  current: Config
}

/** One write for all of it, then the live config. */
export async function saveImport(services: ImportTarget, file: Config): Promise<ImportResult> {
  let result: ImportResult = { views: 0, streams: 0, doorLinks: 0, skipped: 0 }
  const saved = await services.config.update((latest) => {
    const merged = mergeImport(latest, file)
    result = merged.result
    return merged.config
  })
  // Only what was written, as every writer does: `current` can be ahead of `saved` in other fields.
  services.current = {
    ...services.current,
    views: saved.views,
    doorLinks: saved.doorLinks,
    rtsp: { ...services.current.rtsp, views: saved.rtsp.views, streams: saved.rtsp.streams },
  }
  return result
}
