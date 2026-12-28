// The web app's Home Screen files (src/web/public): what the page links to exists, and the server
// serves it with the right type.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadStaticFiles } from '../../src/server/staticFiles'

const WEB = join(import.meta.dirname, '../../src/web')

interface Manifest {
  readonly start_url: string
  readonly scope: string
  readonly display: string
  readonly background_color: string
  readonly icons: readonly { readonly src: string; readonly sizes: string }[]
}

describe('the Home Screen app', () => {
  it('serves the manifest, and its icons at the size it says', async () => {
    const files = await loadStaticFiles(WEB)
    const at = (url: string) => files.get(`/public${url}`)
    const file = at('/manifest.webmanifest')
    expect(file?.type).toBe('application/manifest+json; charset=utf-8')
    const manifest = JSON.parse(file?.body.toString('utf8') ?? '') as Manifest
    expect(manifest).toMatchObject({ start_url: '/', scope: '/', display: 'standalone' })
    const icons = [...manifest.icons, { src: '/icons/apple-touch-icon.png', sizes: '180x180' }]
    for (const icon of icons) {
      const png = at(icon.src)
      expect(png?.type).toBe('image/png')
      expect(`${String(png?.body.readUInt32BE(16))}x${String(png?.body.readUInt32BE(20))}`).toBe(
        icon.sizes,
      )
    }
    const page = files.get('/')?.body.toString('utf8') ?? ''
    for (const url of ['/manifest.webmanifest', '/icons/apple-touch-icon.png']) {
      expect(page).toContain(`href="${url}"`)
    }
    const css = await readFile(join(WEB, '../renderer/src/styles.css'), 'utf8')
    expect(css).toContain(`--bg: ${manifest.background_color};`)
  })
})
