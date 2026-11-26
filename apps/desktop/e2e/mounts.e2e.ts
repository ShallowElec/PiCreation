import { expect } from '@playwright/test'
import { launch, makePicture, node, test } from './app'

test('a piece of the canvas that fails while drawing goes away alone, leaving a mark that opens the log, and the pictures stay', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const errors: string[] = []
    window.on('console', (message) => void (message.type() === 'error' && errors.push(message.text())))
    // The minimap draws into its canvas element once it shows; making that fail breaks the minimap and nothing else.
    await window.evaluate(() => {
      const getContext = HTMLCanvasElement.prototype.getContext
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: Parameters<typeof getContext>) {
        if (this.closest('.minimap')) throw new Error('the minimap cannot draw')
        return getContext.apply(this, args)
      } as typeof getContext
    })
    await makePicture(window, [0.5, 0.5], '雪山')
    await expect(node(window, '雪山')).toBeVisible()
    // The minimap came with the first picture and is gone once it failed; the picture stays.
    await expect(window.locator('.minimap')).toHaveCount(0)
    await expect(node(window, '雪山')).toBeVisible()
    await expect.poll(() => errors.some((e) => e.includes('[mount canvas.screen.corner]'))).toBe(true)
    // It is not gone without a trace: a mark in its place says why and opens the log, where the error is too.
    const mark = window.locator('.mount-failed')
    await expect(mark).toHaveAttribute('data-tip', /the minimap cannot draw/)
    await mark.click()
    await expect(window.locator('.flyout.log')).toContainText('mount canvas.screen.corner: the minimap cannot draw')
  } finally {
    await app.close()
  }
})
