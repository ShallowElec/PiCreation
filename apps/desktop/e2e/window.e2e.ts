import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import { launch, newHome, test } from './app'

test('opens one window titled PiCreation whose star field resizes its canvas', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await expect(window).toHaveTitle('PiCreation')
    expect(app.windows()).toHaveLength(1)
    // A bare canvas keeps its default 300 px backing store; StarField resizes it to the window.
    const sky = window.locator('canvas.sky')
    await expect.poll(() => sky.evaluate((c: HTMLCanvasElement) => c.width)).toBeGreaterThan(300)
  } finally {
    await app.close()
  }
})

test('quitting stops the kernel cleanly, which removes the kernel.json it published', async () => {
  const home = newHome()
  const published = join(home, 'user-data', 'kernel.json')
  const app = await launch(home)
  try {
    await expect(await app.firstWindow()).toHaveTitle('PiCreation')
    expect(existsSync(published)).toBe(true)
  } finally {
    await app.close()
  }
  // Only the kernel's own shutdown removes it; a kernel that dies reading the shell's message leaves it behind.
  expect(existsSync(published)).toBe(false)
})
