// Runs the E2E tests. On Linux they run under xvfb-run, so no window opens on a desktop, with the Wayland session
// variables removed, because Electron follows XDG_SESSION_TYPE to a compositor that xvfb does not provide.
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
// Electron downloads its binary the first time it is required; do it here, not inside a test's timeout.
require('electron')

const playwright = [process.execPath, require.resolve('@playwright/test/cli'), 'test', ...process.argv.slice(2)]
const linux = process.platform === 'linux'
const [command, ...args] = linux ? ['xvfb-run', '-a', ...playwright] : playwright
// The tests run the built app; a dev server URL left in the shell would point it elsewhere.
const env = { ...process.env, ELECTRON_RENDERER_URL: undefined }
if (linux) for (const name of ['XDG_SESSION_TYPE', 'WAYLAND_DISPLAY', 'ELECTRON_OZONE_PLATFORM_HINT']) delete env[name]
const result = spawnSync(command, args, { stdio: 'inherit', env })
if (result.error) throw result.error
process.exit(result.status ?? 1)
