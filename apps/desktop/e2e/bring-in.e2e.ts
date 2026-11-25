import { expect, test, type Page } from '@playwright/test'
import { launch, makePicture, node } from './app'

const overlap = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

/**
 * A picture's box once it has stopped moving. A picture that lands out of sight takes the camera along for a moment, so
 * a box read as soon as the picture shows is somewhere along the way; the camera moves on every frame until it is there.
 */
async function boxOf(window: Page, name: string) {
  const picture = node(window, name)
  await picture.evaluate(
    (el) =>
      new Promise<void>((resolve) => {
        let at = ''
        let still = 0
        const frame = () => {
          const { x, y } = el.getBoundingClientRect()
          still = `${x},${y}` === at ? still + 1 : 0
          at = `${x},${y}`
          if (still >= 3) resolve()
          else requestAnimationFrame(frame)
        }
        frame()
      }),
  )
  const box = await picture.boundingBox()
  if (!box) throw new Error(`no picture ${name}`)
  return box
}

test('an image pasted from the system clipboard lands where the pointer is', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await app.evaluate(async ({ clipboard, ClipboardItem, nativeImage }) => {
      const png = nativeImage.createFromBitmap(Buffer.alloc(120 * 80 * 4, 0x90), { width: 120, height: 80 }).toPNG()
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(png)], { type: 'image/png' }) })])
    })
    await window.mouse.move(420, 360)
    await window.keyboard.press('Control+v')
    const box = await boxOf(window, '导入的图')
    expect(Math.abs(box.x + box.width / 2 - 420)).toBeLessThan(4)
    expect(Math.abs(box.y + box.height / 2 - 360)).toBeLessThan(4)
  } finally {
    await app.close()
  }
})

test('text pasted onto the canvas starts a new picture with it as the description', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await app.evaluate(({ clipboard }) => clipboard.writeText('雨后的竹林，薄雾'))
    await window.mouse.move(500, 300)
    await window.keyboard.press('Control+v')
    await expect(window.locator('.bar .prompt')).toHaveValue('雨后的竹林，薄雾')
    await window.keyboard.press('Enter')
    await expect(node(window, '雨后的竹林')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('two image files dragged over the canvas glow where they will land, and land there clear of the picture under them', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '原图')
    const under = await boxOf(window, '原图')
    const dataTransfer = await window.evaluateHandle(async () => {
      const data = new DataTransfer()
      for (const [name, colour] of [
        ['红', '#c33'],
        ['蓝', '#33c'],
      ] as const) {
        const canvas = new OffscreenCanvas(160, 120)
        const context = canvas.getContext('2d')
        if (!context) throw new Error('no 2d context')
        context.fillStyle = colour
        context.fillRect(0, 0, 160, 120)
        data.items.add(new File([await canvas.convertToBlob({ type: 'image/png' })], `${name}.png`, { type: 'image/png' }))
      }
      return data
    })
    const at = { clientX: under.x + under.width / 2, clientY: under.y + under.height / 2 }
    const canvas = window.locator('.canvas')
    await canvas.dispatchEvent('dragover', { dataTransfer, ...at })
    await expect(window.locator('.drop-glow')).toHaveCount(2)
    const glows = await window.locator('.drop-glow').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON() as DOMRect))
    expect(glows.some((g) => overlap(g, under))).toBe(false)
    await canvas.dispatchEvent('drop', { dataTransfer, ...at })
    await expect(window.locator('.drop-glow')).toHaveCount(0)
    // The camera may have moved to bring them in, so the picture under them is measured again with the camera where it ends.
    const [red, blue, still] = [await boxOf(window, '红'), await boxOf(window, '蓝'), await boxOf(window, '原图')]
    expect([overlap(red, blue), overlap(red, still), overlap(blue, still)]).toEqual([false, false, false])
    expect(Math.abs(red.y + red.height / 2 - (blue.y + blue.height / 2))).toBeLessThan(2)
  } finally {
    await app.close()
  }
})

test('copying a picture puts its image on the system clipboard beside the pictures for pasting back', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '灯塔')
    await node(window, '灯塔').click()
    await window.keyboard.press('Control+c')
    const types = () => app.evaluate(async ({ clipboard }) => (await clipboard.read()).flatMap((item) => item.types))
    await expect.poll(types).toContain('image/png')
    expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toContain('picreation/pictures')
    await window.mouse.move(200, 200)
    await window.keyboard.press('Control+v')
    await expect(node(window, '灯塔')).toHaveCount(2)
  } finally {
    await app.close()
  }
})
