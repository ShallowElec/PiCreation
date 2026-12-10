import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // No test may power off, reboot or suspend the computer it runs on.
    setupFiles: ['tools/no-power/setup.mjs'],
    // A stylesheet imported as text (`?raw`) is read as it is, for a test of its rules; Vitest otherwise hands any CSS
    // over empty.
    css: { include: [/\.css\?raw$/] },
  },
})
