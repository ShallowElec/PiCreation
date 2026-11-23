import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

export default defineConfig({
  main: {
    build: {
      rollupOptions: { input: { index: 'src/main/index.ts', 'plugin-host': 'src/plugin-host/index.ts' } },
    },
  },
  // A sandboxed preload cannot load ES modules, so it is built as one CommonJS file.
  preload: {
    build: {
      rollupOptions: { input: { index: 'src/preload/index.ts' }, output: { format: 'cjs', entryFileNames: '[name].cjs' } },
    },
  },
  renderer: { plugins: [react()] },
})
