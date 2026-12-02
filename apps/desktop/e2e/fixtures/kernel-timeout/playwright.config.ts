import { join } from 'node:path'
import { defineConfig } from '@playwright/test'

// A run of its own for times-out.ts, which fails by design, so the suite's config never picks it up. Its results go to
// the home the calling test made, which is removed with it.
export default defineConfig({ testDir: '.', testMatch: 'times-out.ts', outputDir: join(process.env['KERNEL_TIMEOUT_HOME']!, 'results') })
