import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'
import { sharedModules } from './sharedModules'

// In development the page comes from the dev server, which passes the kernel's routes on to the kernel main starts on
// this port; electron-vite hands its environment to Electron, so main reads the port from there.
const kernelPort = (process.env['PICREATION_DEV_KERNEL_PORT'] ??= '47613')
const kernel = `http://127.0.0.1:${kernelPort}`

export default defineConfig({
  main: {},
  // A sandboxed preload cannot load ES modules, so each is built as one CommonJS file: the app window's on this
  // machine's kernel and on a server, and the model sites' button and bar.
  preload: {
    build: {
      rollupOptions: {
        input: {
          index: 'src/preload/index.ts',
          server: 'src/preload/server.ts',
          site: 'src/preload/site.ts',
          siteBar: 'src/preload/siteBar.ts',
        },
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },
  renderer: {
    plugins: [react(), sharedModules()],
    // The kernel serves pictures under /assets, so the page's own files go elsewhere. The share page is a page of its
    // own, which the kernel serves to share links.
    build: {
      assetsDir: 'static',
      rollupOptions: { input: { index: 'src/renderer/index.html', share: 'src/renderer/share.html' } },
    },
    server: {
      // Plugins' page modules and icons by a pattern (Vite reads a key starting with ^ as one): the dev server serves the page's own
      // sources by their path under src/renderer, so a folder of them named plugins/ is at /plugins/ too.
      proxy: Object.fromEntries(
        [
          '/rpc',
          '/events',
          '/assets',
          '/media',
          '/projects/import',
          '/plugin-archive',
          '/thumbs',
          '/library/',
          '/hello',
          '/export/',
          '/s/',
          '/skills/',
          '^/plugins/[^/]+/ui/',
          '^/plugins/[^/]+/icons/',
        ].map((path) => [path, kernel]),
      ),
    },
  },
})
