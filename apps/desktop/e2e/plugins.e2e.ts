import { fileURLToPath } from 'node:url'
import { expect } from '@playwright/test'
import { launch as launchApp, test } from './app'
const fixtures = (name: string) => fileURLToPath(new URL(`fixtures/${name}`, import.meta.url))

/** Launches the app with extra plugin folders and collects what the main process logs. */
async function launch(pluginDir: string) {
  const app = await launchApp(undefined, { PICREATION_PLUGIN_DIRS: pluginDir })
  const lines: string[] = []
  const collect = (chunk: Buffer) => lines.push(...chunk.toString().split('\n'))
  app.process().stdout?.on('data', collect)
  app.process().stderr?.on('data', collect)
  return { app, lines }
}

/**
 * Waits for the plugin host's restarts one at a time: each wait then covers one host start (about 1 s, at most 1.6 s
 * with eight workers), or the app's start and the first (at most 3.1 s). All of them in one wait come close to or past
 * the poll's 5 s, as app start and four host starts take 5.2 s on the median.
 */
async function restarts(lines: string[], count: number) {
  for (let n = 1; n <= count; n++) await expect.poll(() => lines).toContain(`[kernel] plugin host exited with code 3; restarting (${n}/3)`)
}

test('activates valid plugins in the plugin host and reports the ones that fail, without stopping the app', async () => {
  const { app, lines } = await launch(fixtures('plugins'))
  try {
    await expect.poll(() => lines).toContain('[kernel] activated plugin test.good')
    expect(lines).toContain('[test.good] hello from the plugin host')
    await expect.poll(() => lines).toContain('[kernel] plugin test.throws failed to activate: this plugin always fails')
    expect(lines.some((l) => l.startsWith('[kernel] skipped plugin folder ') && l.includes('broken'))).toBe(true)
    await expect((await app.firstWindow()).locator('canvas.sky')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('turns off a plugin that crashes the host while activating twice, and activates the others after the restarts', async () => {
  const { app, lines } = await launch(fixtures('crashing'))
  try {
    await restarts(lines, 2)
    await expect.poll(() => lines).toContain('[kernel] activated plugin test.good')
    expect(lines).toContain('[kernel] plugin test.crash was activating during 2 host crashes; it stays off')
    expect(lines.filter((l) => l.includes('restarting ('))).toEqual([
      '[kernel] plugin host exited with code 3; restarting (1/3)',
      '[kernel] plugin host exited with code 3; restarting (2/3)',
    ])
  } finally {
    await app.close()
  }
})

test('restarts a host that keeps crashing after activation three times, then leaves it stopped', async () => {
  const { app, lines } = await launch(fixtures('crash-later'))
  try {
    await restarts(lines, 3)
    await expect.poll(() => lines).toContain('[kernel] plugin host exited with code 3; not restarting after 3 restarts')
    expect(lines.filter((l) => l.includes('restarting ('))).toHaveLength(3)
    await expect((await app.firstWindow()).locator('canvas.sky')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('the plugins section shows which plugins run and why one failed, and turning one off stops it', async () => {
  const { app } = await launch(fixtures('plugins'))
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '菜单' }).click()
    await window.getByRole('button', { name: '设置', exact: true }).click()
    await window.getByRole('button', { name: '插件', exact: true }).click()
    const good = window.locator('.plugin', { hasText: 'test.good' })
    await expect(good).toContainText('运行中')
    await expect(window.locator('.plugin', { hasText: 'test.throws' })).toContainText('启动失败 · this plugin always fails')
    await good.getByRole('radio', { name: '停用', exact: true }).click()
    await expect(good).toContainText('已停用')
  } finally {
    await app.close()
  }
})
