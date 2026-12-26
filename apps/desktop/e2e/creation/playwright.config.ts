import { defineConfig } from '@playwright/test'
import base from '../../playwright.config'

// Keep attempts separate, including successes. The runner and workers load the config independently.
const run = (process.env['PICREATION_EVAL_RUN'] ??= String(Date.now()))
if (!/^\d+$/.test(run)) throw new Error('Invalid creation run id')
export default defineConfig({
  ...base,
  testDir: '.',
  testMatch: 'creation.e2e.ts',
  projects: [{ name: 'live' }, { name: 'replay' }],
  workers: 1,
  retries: 0,
  use: { trace: 'off' },
  outputDir: `../../playwright-report/creation/${run}`,
  preserveOutput: 'always',
  reporter: [['list'], ['./report.ts']],
})
