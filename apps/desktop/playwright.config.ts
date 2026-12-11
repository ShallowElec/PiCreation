import { defineConfig } from '@playwright/test'
import { withShims } from '../../tools/no-power/guard.mjs'

// Playwright loads this config in the runner and in every worker, however the run is started. The app, its kernels and
// whatever they start inherit PATH, so the shims keep them all away from the real power programs.
process.env['PATH'] = withShims(process.env['PATH'])

export default defineConfig({
  testDir: 'e2e',
  testMatch: '**/*.e2e.ts',
  timeout: 30_000,
  // One line per test with its time, on CI too, where the default is dots: a slow spec is then found from the job's log.
  reporter: 'list',
  // A failed test keeps its trace.zip (the test's steps, and Chrome's pages in browser.e2e.ts) and the Electron apps'
  // own traces (`launch` in e2e/app.ts); CI uploads the folder when the E2E job fails.
  outputDir: 'test-results',
  preserveOutput: 'failures-only',
  use: { trace: 'retain-on-failure' },
})
