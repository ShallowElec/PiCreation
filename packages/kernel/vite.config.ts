// Builds the kernel to plain JavaScript for Node: the CLI and the plugin host process, everything bundled but sharp,
// whose native code is installed beside the bundle.
import { defineConfig } from 'vite'

export default defineConfig({
  build: {
    ssr: true,
    target: 'node22',
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: { cli: 'src/cli.ts', 'plugin-host/index': 'src/plugin-host/index.ts' },
      external: ['sharp'],
      // Chunks stay beside the CLI, so the plugin host's path relative to the code that forks it holds in the bundle.
      output: { entryFileNames: '[name].js', chunkFileNames: '[name]-[hash].js' },
    },
  },
  ssr: { noExternal: true, external: ['sharp'] },
})
