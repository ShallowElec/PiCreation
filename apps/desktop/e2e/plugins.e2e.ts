import { fileURLToPath } from 'node:url'
import { _electron as electron, expect, test } from '@playwright/test'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const fixtures = (name: string) => fileURLToPath(new URL(`fixtures/${name}`, import.meta.url))

/** Launches the app with extra plugin folders and collects what the main process logs. */
async function launch(pluginDir: string) {
  const app = await electron.launch({ args: [appDir], env: { ...process.env, PICREATION_PLUGIN_DIRS: pluginDir } })
  const lines: string[] = []
  const collect = (chunk: Buffer) => lines.push(...chunk.toString().split('\n'))
  app.process().stdout?.on('data', collect)
  app.process().stderr?.on('data', collect)
  return { app, lines }
}

test('activates valid plugins in the plugin host and reports the ones that fail, without stopping the app', async () => {
  const { app, lines } = await launch(fixtures('plugins'))
  try {
    await expect.poll(() => lines).toContain('[plugins] activated test.good')
    expect(lines).toContain('[test.good] hello from the plugin host')
    await expect.poll(() => lines).toContain('[plugins] test.throws failed to activate: this plugin always fails')
    expect(lines.some((l) => l.startsWith('[plugins] skipped ') && l.includes('broken'))).toBe(true)
    await expect((await app.firstWindow()).locator('canvas.sky')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('turns off a plugin that crashes the host while activating twice, and activates the others after the restarts', async () => {
  const { app, lines } = await launch(fixtures('crashing'))
  try {
    await expect.poll(() => lines).toContain('[plugins] activated test.good')
    expect(lines).toContain('[plugins] test.crash was activating during 2 host crashes; it stays off')
    expect(lines.filter((l) => l.includes('restarting ('))).toEqual([
      '[plugins] host exited with code 3; restarting (1/3)',
      '[plugins] host exited with code 3; restarting (2/3)',
    ])
  } finally {
    await app.close()
  }
})

test('restarts a host that keeps crashing after activation three times, then leaves it stopped', async () => {
  const { app, lines } = await launch(fixtures('crash-later'))
  try {
    await expect.poll(() => lines).toContain('[plugins] host exited with code 3; not restarting after 3 restarts')
    expect(lines.filter((l) => l.includes('restarting ('))).toHaveLength(3)
    await expect((await app.firstWindow()).locator('canvas.sky')).toBeVisible()
  } finally {
    await app.close()
  }
})
