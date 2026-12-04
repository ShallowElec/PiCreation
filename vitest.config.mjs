import { defineConfig } from 'vitest/config'

export default defineConfig({
  // No test may power off, reboot or suspend the computer it runs on.
  test: { setupFiles: ['tools/no-power/setup.mjs'] },
})
