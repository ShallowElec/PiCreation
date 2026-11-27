// Builds the extension for Chrome and Edge into `dist/chrome`, which they load unpacked, or with `--mode firefox` for
// Firefox into `dist/firefox` and `dist/picreation-firefox.zip`, the archive Firefox installs and its store takes: the
// popup and options pages, the background script, the icon and the manifest.
import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { ZipWriter } from '@picreation/kernel/zip'
import { defineConfig } from 'vite'
import manifest from './manifest.json' with { type: 'json' }
import firefox from './manifest.firefox.json' with { type: 'json' }

export default defineConfig(({ mode }) => {
  const forFirefox = mode === 'firefox'
  const { minimum_chrome_version: _chromeOnly, ...common } = manifest
  // Firefox has no service worker for extensions: its manifest runs the same script as a background page instead.
  const built = forFirefox ? { ...common, ...firefox } : manifest
  return {
    root: 'src',
    // The pages' scripts are loaded from the extension's own files, wherever the browser serves them from.
    base: './',
    build: {
      outDir: forFirefox ? '../dist/firefox' : '../dist/chrome',
      emptyOutDir: true,
      rollupOptions: {
        input: { popup: 'src/popup.html', options: 'src/options.html', background: 'src/background.ts' },
        // The manifest names the background script, so its name carries no hash.
        output: { entryFileNames: (chunk) => (chunk.name === 'background' ? 'background.js' : 'assets/[name]-[hash].js') },
      },
    },
    plugins: [
      {
        name: 'manifest',
        generateBundle() {
          this.emitFile({ type: 'asset', fileName: 'manifest.json', source: JSON.stringify(built, null, 2) })
          // The app's own icon, which the toolbar and the notifications show.
          const icon = readFileSync(new URL('../desktop/src/renderer/favicon.png', import.meta.url))
          this.emitFile({ type: 'asset', fileName: 'icon.png', source: icon })
        },
        async writeBundle(_options, bundle) {
          if (!forFirefox) return
          const parts: Uint8Array[] = []
          const zip = new ZipWriter(async (part) => void parts.push(part))
          for (const file of Object.values(bundle)) {
            const data = file.type === 'chunk' ? file.code : file.source
            await zip.add(file.fileName, typeof data === 'string' ? Buffer.from(data) : data, true)
          }
          await zip.finish()
          await writeFile(new URL('dist/picreation-firefox.zip', import.meta.url), Buffer.concat(parts))
        },
      },
    ],
  }
})
