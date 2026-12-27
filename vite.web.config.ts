// The browser client of the OverWatch Server (F2.0.0-2): src/web → out-server/web, served by
// src/server. It reuses the desktop renderer, so the alias and the React plugin are the same as in
// electron.vite.config.ts. The CSP is in src/web/index.html and is shipped as written: scripts and
// styles are emitted as files, never inline.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const root = import.meta.dirname

const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { version: string }

export default defineConfig({
  root: resolve(root, 'src/web'),
  resolve: { alias: { '@shared': resolve(root, 'src/shared') } },
  plugins: [react()],
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  build: {
    outDir: resolve(root, 'out-server/web'),
    // Outside `root`, so Vite does not empty it unless told to.
    emptyOutDir: true,
  },
})
