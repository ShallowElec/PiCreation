import { expect } from '@playwright/test'
import { draftAt, launch, makePicture, node, test } from './app'

test('a piece of the canvas that fails while drawing goes away alone, leaving a mark that opens the log, and the pictures stay', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const errors: string[] = []
    window.on('console', (message) => void (message.type() === 'error' && errors.push(message.text())))
    // The minimap draws into its canvas elements once it unfolds; making that fail breaks the minimap and nothing else.
    await window.evaluate(() => {
      const getContext = HTMLCanvasElement.prototype.getContext
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: Parameters<typeof getContext>) {
        if (this.closest('.minimap')) throw new Error('the minimap cannot draw')
        return getContext.apply(this, args)
      } as typeof getContext
    })
    await makePicture(window, [0.5, 0.5], '雪山')
    await expect(node(window, '雪山')).toBeVisible()
    await window.getByRole('button', { name: /^展开小地图/ }).click()
    // The minimap, unfolded, is gone once it failed, with its button; the picture stays.
    await expect(window.locator('.minimap')).toHaveCount(0)
    await expect(node(window, '雪山')).toBeVisible()
    await expect.poll(() => errors.some((e) => e.includes('[mount canvas.screen.corner]'))).toBe(true)
    // It is not gone without a trace: a mark in its place says so in Chinese and opens the log at the page's lines,
    // where the error's own words are.
    const mark = window.locator('.mount-failed')
    await expect(mark).toHaveAttribute('data-tip', '界面出错：这部分没能显示，点按查看日志')
    await mark.click()
    await expect(window.getByRole('log')).toContainText('mount canvas.screen.corner: the minimap cannot draw')
  } finally {
    await app.close()
  }
})

test('a layer of the world that fails leaves its mark on screen, where moving the camera neither takes it away nor resizes it', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    // React focuses a new picture's description as its card mounts; making that fail breaks the layer it is drawn in.
    await window.evaluate(() => {
      const focus = HTMLElement.prototype.focus
      HTMLElement.prototype.focus = function (this: HTMLElement, ...args: Parameters<typeof focus>) {
        if (this.closest('.draft-card')) throw new Error('the bar cannot take the keys')
        return focus.apply(this, args)
      }
    })
    const [w = 0, h = 0] = await window.evaluate(() => [innerWidth, innerHeight])
    await draftAt(window, [0.5, 0.5])
    const mark = window.locator('.mount-failed[data-mount="canvas.world.bars"]')
    await expect(mark).toHaveAttribute('data-tip', '界面出错：这部分没能显示，点按查看日志')
    const before = await mark.boundingBox()
    expect(before).toMatchObject({ width: 18, height: 18 })
    expect(before && before.x >= 0 && before.y >= 0 && before.x + before.width <= w && before.y + before.height <= h).toBe(true)
    await window.keyboard.press('Escape')
    const camera = () => window.locator('.world').evaluate((world: HTMLElement) => world.style.transform)
    const still = await camera()
    // Beside the empty canvas's start panel, whose parts keep a press to themselves.
    await window.mouse.move(w / 10, h / 2)
    await window.mouse.down({ button: 'right' })
    await window.mouse.move(w / 10 + 200, h / 2 + 150, { steps: 4 })
    await window.mouse.up({ button: 'right' })
    await window.mouse.wheel(0, -100)
    await expect.poll(camera).not.toBe(still)
    expect(await mark.boundingBox()).toEqual(before)
    // Its tip, which says the layer failed and leads to the log, opens inside the window, though the tray is in its corner.
    await mark.hover()
    const tip = window.locator('.tip')
    await expect(tip).toContainText('界面出错：这部分没能显示')
    const inside = () =>
      tip.evaluate((element) => {
        const box = element.getBoundingClientRect()
        return box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight
      })
    await expect.poll(inside).toBe(true)
  } finally {
    await app.close()
  }
})
