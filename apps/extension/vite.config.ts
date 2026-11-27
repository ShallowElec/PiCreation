// Builds the extension as Chrome and Edge load it unpacked from `dist`: the popup page, its script, and the manifest.
import { defineConfig } from 'vite'
import manifest from './manifest.json' with { type: 'json' }

export default defineConfig({
  root: 'src',
  // The popup's script is loaded from the extension's own files, wherever the browser serves them from.
  base: './',
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    rollupOptions: { input: 'src/popup.html' },
  },
  plugins: [
    {
      name: 'manifest',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'manifest.json', source: JSON.stringify(manifest, null, 2) })
      },
    },
  ],
})
