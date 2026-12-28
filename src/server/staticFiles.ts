// The web app's files, read into memory once at start (they are about a megabyte). A request is looked
// up in that list and never turned into a path on disk, so there is no path to escape from.
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { extname, join, relative, sep } from 'node:path'
import { StartupError } from './startupError'

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

export interface StaticFile {
  readonly body: Buffer
  readonly type: string
  readonly etag: string
  readonly cacheControl: string
}

/** Keyed by URL path, `/` included. */
export type StaticFiles = ReadonlyMap<string, StaticFile>

export async function loadStaticFiles(dir: string): Promise<StaticFiles> {
  const files = new Map<string, StaticFile>()
  try {
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      const path = join(entry.parentPath, entry.name)
      const url = `/${relative(dir, path).split(sep).join('/')}`
      const body = await readFile(path)
      files.set(url, {
        body,
        type: TYPES[extname(entry.name).toLowerCase()] ?? 'application/octet-stream',
        etag: `"${createHash('sha256').update(body).digest('base64url')}"`,
        // Vite puts a hash of the content in the names under /assets; nothing else may be kept.
        cacheControl: url.startsWith('/assets/')
          ? 'public, max-age=31536000, immutable'
          : 'no-cache',
      })
    }
  } catch {
    // Reported below: without the page there is nothing to serve.
  }
  const page = files.get('/index.html')
  if (page === undefined) {
    throw new StartupError(`The web app's files were not found in ${dir}. Check OVERWATCH_WEB_DIR.`)
  }
  files.set('/', page)
  return files
}
