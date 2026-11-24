import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron, type Page } from '@playwright/test'

const appDir = fileURLToPath(new URL('..', import.meta.url))

const homes: string[] = []
process.on('exit', () => homes.forEach((home) => rmSync(home, { recursive: true, force: true })))

/** A fresh folder for the app's projects and preferences, so tests never touch the user's own; removed at exit. */
export function newHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'picreation-e2e-'))
  homes.push(home)
  return home
}

/** Launches the built app with its own home and the fake backend, which finishes runs at once unless `env` says otherwise. */
export function launch(home = newHome(), env: Record<string, string> = {}) {
  return electron.launch({
    args: [appDir],
    env: { ...process.env, PICREATION_HOME: home, PICREATION_MOCK_STEP_MS: '0', PICREATION_BACKEND: 'fake', ...env },
  })
}

/** Double-clicks empty canvas at a share of the window and writes a description in the new picture's bar. */
export async function makePicture(window: Page, at: [number, number], prompt: string) {
  await window.locator('.canvas').waitFor()
  const size = await window.evaluate(() => [innerWidth, innerHeight])
  await window.mouse.dblclick((size[0] ?? 0) * at[0], (size[1] ?? 0) * at[1])
  await window.keyboard.type(prompt)
  await window.keyboard.press('Enter')
}

export const node = (window: Page, name: string) => window.locator('.node', { has: window.locator(`img[alt="${name}"]`) })
