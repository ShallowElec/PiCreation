import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'e2e',
  testMatch: '**/*.e2e.ts',
  timeout: 30_000,
  // A failed test keeps its trace.zip (the test's steps, and Chrome's pages in browser.e2e.ts) and the Electron apps'
  // own traces (`launch` in e2e/app.ts); CI uploads the folder when the E2E job fails.
  outputDir: 'test-results',
  preserveOutput: 'failures-only',
  use: { trace: 'retain-on-failure' },
})
