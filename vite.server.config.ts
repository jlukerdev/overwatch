// The OverWatch Server's backend as one file, out-server/server/index.js, for Node 24. Every npm
// package is bundled, so the image needs no node_modules. The web app is vite.web.config.ts.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'

const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, 'package.json'), 'utf8')) as {
  version: string
}

export default defineConfig({
  resolve: { alias: { '@shared': resolve(import.meta.dirname, 'src/shared') } },
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  // Nothing to copy: `public` would be the web app's.
  publicDir: false,
  ssr: { noExternal: true, target: 'node' },
  build: {
    ssr: resolve(import.meta.dirname, 'src/server/index.ts'),
    target: 'node24',
    outDir: resolve(import.meta.dirname, 'out-server/server'),
    emptyOutDir: true,
    minify: false,
    rolldownOptions: {
      // `ws` looks for these optional native add-ons in a try/catch and works without them.
      external: ['bufferutil', 'utf-8-validate'],
      output: { format: 'es', entryFileNames: 'index.js', codeSplitting: false },
    },
  },
})
