import { spawn } from 'node:child_process'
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

let xServer: Promise<string> | undefined

/**
 * An X server of this worker's own, on Linux, so no window opens on the desktop. Workers that share one display share
 * its pointer and clipboard: a window another worker maps over ours takes the pointer away (a late `pointerout` that
 * sends the next paste to the middle of the window instead of where the pointer was), and any test's copy replaces the
 * clipboard another is about to read.
 */
function display(): Promise<string> {
  xServer ??= new Promise((resolve, reject) => {
    const server = spawn('Xvfb', ['-displayfd', '1', '-nolisten', 'tcp', '-screen', '0', '640x480x24'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    // The watchdog's stdin closes however this worker ends, killed by a signal included, and it then stops the server.
    spawn('sh', ['-c', 'read -r _; kill "$0"', String(server.pid)], { stdio: ['pipe', 'ignore', 'ignore'] })
    let errors = ''
    server.stderr.on('data', (chunk: Buffer) => (errors += chunk.toString()))
    server.once('error', reject)
    server.once('exit', (code) => reject(new Error(`Xvfb exited with ${code} before it was ready:\n${errors}`)))
    server.stdout.once('data', (chunk: Buffer) => resolve(`:${chunk.toString().trim()}`))
  })
  return xServer
}

/** Electron follows these to a Wayland compositor, which the worker's X server does not provide. */
const WAYLAND = ['XDG_SESSION_TYPE', 'WAYLAND_DISPLAY', 'ELECTRON_OZONE_PLATFORM_HINT']

/** Launches the built app with its own home and the fake backend, which finishes runs at once unless `env` says otherwise. */
export async function launch(home = newHome(), env: Record<string, string> = {}) {
  const base = { ...process.env }
  if (process.platform === 'linux') {
    for (const name of WAYLAND) delete base[name]
    base['DISPLAY'] = await display()
  }
  return electron.launch({
    args: [appDir],
    env: { ...base, PICREATION_HOME: home, PICREATION_MOCK_STEP_MS: '0', PICREATION_BACKEND: 'fake', ...env },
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
