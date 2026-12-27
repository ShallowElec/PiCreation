import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@playwright/test'
import base from '../../playwright.config'

// Keep attempts separate, including successes. The runner and workers load the config independently.
const run = (process.env['PICREATION_EVAL_RUN'] ??= String(Date.now()))
if (!/^\d+$/.test(run)) throw new Error('Invalid creation run id')
// Playwright clears outputDir before reporter startup. A resume selector must run in a fresh directory.
const outputDir = fileURLToPath(new URL(`../../playwright-report/creation/${run}`, import.meta.url))
if (process.env['TEST_WORKER_INDEX'] === undefined && existsSync(outputDir))
  throw new Error('Creation run already exists. Use a new run id and --grep only unstarted trials from its summary.')
export default defineConfig({
  ...base,
  testDir: '.',
  testMatch: 'creation.e2e.ts',
  projects: [{ name: 'live' }, { name: 'replay' }],
  workers: 1,
  retries: 0,
  use: { trace: 'off' },
  outputDir,
  preserveOutput: 'always',
  reporter: [['list'], ['./report.ts']],
})
