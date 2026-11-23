// Runs the E2E tests so they never open a window on someone's desktop: on Linux under xvfb-run, with the Wayland
// session variables removed, because Electron follows XDG_SESSION_TYPE to a compositor that xvfb does not provide.
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

// Electron downloads its binary the first time it is required; do it here, not inside a test's timeout.
createRequire(import.meta.url)('electron')

const linux = process.platform === 'linux'
const playwright = ['playwright', 'test', ...process.argv.slice(2)]
const [command, ...args] = linux ? ['xvfb-run', '-a', ...playwright] : playwright
const env = { ...process.env }
if (linux) for (const name of ['XDG_SESSION_TYPE', 'WAYLAND_DISPLAY', 'ELECTRON_OZONE_PLATFORM_HINT']) delete env[name]
const result = spawnSync(command, args, { stdio: 'inherit', env, shell: process.platform === 'win32' })
process.exit(result.status ?? 1)
