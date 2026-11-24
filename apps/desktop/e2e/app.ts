import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from '@playwright/test'

const appDir = fileURLToPath(new URL('..', import.meta.url))

const homes: string[] = []
process.on('exit', () => homes.forEach((home) => rmSync(home, { recursive: true, force: true })))

/** A fresh folder for the app's projects and preferences, so tests never touch the user's own; removed at exit. */
export function newHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'picreation-e2e-'))
  homes.push(home)
  return home
}

/** Launches the built app with its own home; the mock backend finishes runs at once unless `env` says otherwise. */
export function launch(home = newHome(), env: Record<string, string> = {}) {
  return electron.launch({ args: [appDir], env: { ...process.env, PICREATION_HOME: home, PICREATION_MOCK_STEP_MS: '0', ...env } })
}
