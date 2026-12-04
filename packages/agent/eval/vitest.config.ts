// The eval asks a real model, so it has a config of its own and stays out of `pnpm test:unit`.
import { defineConfig } from 'vitest/config'

export default defineConfig({
  // A turn is a few model requests in a row.
  test: { include: ['eval/run.ts'], testTimeout: 180_000, setupFiles: ['../../tools/no-power/setup.mjs'] },
})
