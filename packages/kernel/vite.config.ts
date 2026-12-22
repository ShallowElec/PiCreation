// Builds the kernel to plain JavaScript for Node: the CLI and the processes it forks, everything bundled but sharp,
// whose native code is installed beside the bundle.
import { cp } from 'node:fs/promises'
import { join } from 'node:path'
import { SKILLS_DIR } from '@picreation/agent/skills'
import { defineConfig } from 'vite'

export default defineConfig({
  build: {
    ssr: true,
    target: 'node22',
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        cli: 'src/cli.ts',
        'plugin-host/index': 'src/plugin-host/index.ts',
        'materials-indexer/index': 'src/materials-indexer/index.ts',
      },
      external: ['sharp'],
      // Chunks stay beside the CLI, so the path of a process's entry relative to the code that forks it holds in the bundle.
      output: { entryFileNames: '[name].js', chunkFileNames: '[name]-[hash].js' },
    },
  },
  ssr: { noExternal: true, external: ['sharp'] },
  plugins: [
    {
      // The skills MCP serves are read as files at run time, from `skills/` beside the bundled code that names them.
      name: 'copy-skills',
      async writeBundle({ dir }) {
        await cp(SKILLS_DIR, join(dir ?? 'dist', 'skills'), { recursive: true })
      },
    },
  ],
})
