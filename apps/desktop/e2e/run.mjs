// Runs the E2E tests. On Linux each worker gives the app an X server of its own (see `launch` in app.ts).
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { withShims } from '../../../tools/no-power/guard.mjs'

const require = createRequire(import.meta.url)
// Electron downloads its binary the first time it is required; do it here, not inside a test's timeout.
require('electron')

const args = [require.resolve('@playwright/test/cli'), 'test', ...process.argv.slice(2)]
// The tests run the built app; a dev server URL left in the shell would point it elsewhere. The app, its kernels and
// whatever they start inherit PATH, so the shims keep them all away from the real power programs.
const env = { ...process.env, ELECTRON_RENDERER_URL: undefined, PATH: withShims(process.env.PATH) }
const result = spawnSync(process.execPath, args, { stdio: 'inherit', env })
if (result.error) throw result.error
process.exit(result.status ?? 1)
