import { crc32 } from 'node:zlib'
import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { launch, makePicture, media, node, test, unfoldPlaces } from './app'

const overlap = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

/**
 * A picture's box, without its card's title and description, once it has stopped moving. A picture that lands out of sight takes the camera along for a moment, so
 * a box read as soon as the picture shows is somewhere along the way; the camera moves on every frame until it is there.
 */
async function boxOf(window: Page, name: string) {
  const picture = media(window, name)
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
    await expect(window.locator('.draft-card .card2d-field')).toHaveValue('雨后的竹林，薄雾')
    await window.keyboard.press('Enter')
    await expect(node(window, '雨后的竹林')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('two files dropped on a picture preview their places and land clear of it as references once chosen', async () => {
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
    const uses = window.getByRole('menu')
    await expect(uses.getByRole('menuitem', { name: /^底图/ })).toBeDisabled()
    await expect(uses.getByRole('menuitem', { name: /^构图/ })).toBeDisabled()
    await expect(node(window, '红')).toHaveCount(0)
    await uses.getByRole('menuitem', { name: '参考图', exact: true }).click()
    // The camera may have moved to bring them in, so the picture under them is measured again with the camera where it ends.
    const [red, blue, still] = [await boxOf(window, '红'), await boxOf(window, '蓝'), await boxOf(window, '原图')]
    expect([overlap(red, blue), overlap(red, still), overlap(blue, still)]).toEqual([false, false, false])
    expect(Math.abs(red.y + red.height / 2 - (blue.y + blue.height / 2))).toBeLessThan(2)
    await expect(node(window, '原图').getByLabel('参考图：已连接 2')).toBeVisible()
  } finally {
    await app.close()
  }
})

/** `png` with a text chunk `keyword` holding `text`, placed after its header as A1111 writes its `parameters`. */
function withText(png: Buffer, keyword: string, text: string): Buffer {
  const data = Buffer.from(`${keyword}\0${text}`, 'latin1')
  const chunk = Buffer.alloc(12 + data.length)
  chunk.writeUInt32BE(data.length, 0)
  chunk.write('tEXt', 4, 'latin1')
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length)
  // The signature (8 bytes) and the IHDR chunk (25) come first.
  return Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)])
}

/** Drops onto the canvas a picture A1111 made of a lighthouse with dreamshaper_8, a model nothing here has. */
async function dropLighthouse(app: ElectronApplication, window: Page) {
  await window.locator('.canvas').waitFor()
  const png = await app.evaluate(({ nativeImage }) =>
    Array.from(nativeImage.createFromBitmap(Buffer.alloc(64 * 64 * 4, 0x80), { width: 64, height: 64 }).toPNG()),
  )
  const parameters = 'lighthouse\nSteps: 20, Seed: 42, Size: 512x512, Model hash: 0123456789, Model: dreamshaper_8'
  const bytes = Array.from(withText(Buffer.from(png), 'parameters', parameters))
  const dataTransfer = await window.evaluateHandle((bytes) => {
    const data = new DataTransfer()
    data.items.add(new File([new Uint8Array(bytes)], 'lighthouse.png', { type: 'image/png' }))
    return data
  }, bytes)
  const at = { clientX: 320, clientY: 240 }
  await window.locator('.canvas').dispatchEvent('dragover', { dataTransfer, ...at })
  await window.locator('.canvas').dispatchEvent('drop', { dataTransfer, ...at })
  await node(window, 'lighthouse').click()
}

test('a picture brought in whose model no site was asked about says what it lacks, with the hash', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await dropLighthouse(app, window)
    const chip = node(window, 'lighthouse').locator('.readiness .chip')
    await expect(chip).toHaveText('缺 1 项')
    await chip.click()
    await expect(window.locator('.need-row')).toContainText(['模型 dreamshaper_8换成默认模型'])
    await expect(window.locator('.need-row > span[data-tip]')).toHaveAttribute('data-tip', 'AutoV2 0123456789')
  } finally {
    await app.close()
  }
})

test('the run button of a picture that lacks its model opens what it lacks, and no run is queued', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await dropLighthouse(app, window)
    const card = node(window, 'lighthouse')
    await expect(card.locator('.readiness .chip')).toHaveText('缺 1 项')
    await card.locator('.card2d-run').click()
    await expect(window.locator('.need-row')).toContainText(['模型 dreamshaper_8换成默认模型'])
    await expect(card).not.toHaveClass(/\b(queued|running|failed)\b/)
    await expect(card.locator('.card2d-state')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

/** Drops the stand-in engine's workflow file 雨夜.json onto the canvas, which sets its 风格 to 油画. */
async function dropWorkflow(window: Page) {
  await window.locator('.canvas').waitFor()
  const workflow = JSON.stringify({ kind: 'fake-workflow', prompt: '雨夜的灯塔', fields: { style: 'oil' } })
  const dataTransfer = await window.evaluateHandle((text) => {
    const data = new DataTransfer()
    data.items.add(new File([text], '雨夜.json', { type: 'application/json' }))
    return data
  }, workflow)
  const at = { clientX: 480, clientY: 320 }
  await window.locator('.canvas').dispatchEvent('dragover', { dataTransfer, ...at })
  await window.locator('.canvas').dispatchEvent('drop', { dataTransfer, ...at })
}

test('a workflow file dropped onto the canvas becomes a card on its model, with the values the file sets', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await dropWorkflow(window)
    const panel = window.getByRole('complementary', { name: '参数面板' })
    const section = panel.locator('.inspector-section', { has: window.locator('.inspector-section-name', { hasText: '演示工作流' }) })
    await expect(section.getByRole('radio', { name: '油画' })).toHaveAttribute('aria-checked', 'true')
  } finally {
    await app.close()
  }
})

test('the card of a dropped workflow offers 在 演示引擎 中打开 in its toolbar’s ⋯, as the engine opens that workflow', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await dropWorkflow(window)
    await expect(window.getByRole('complementary', { name: '参数面板' })).toBeVisible()
    await window.locator('.toolbar2d').getByRole('button', { name: '更多' }).click()
    await expect(window.getByRole('menuitem', { name: '在 演示引擎 中打开' })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('copying a picture puts its image and its prompt on the system clipboard beside the pictures for pasting back', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '灯塔')
    await node(window, '灯塔').click()
    await window.keyboard.press('Control+c')
    const types = () => app.evaluate(async ({ clipboard }) => (await clipboard.read()).flatMap((item) => item.types))
    await expect.poll(types).toContain('image/png')
    expect(await types()).toContain('text/html')
    // Other apps' text fields get the words, not the cards' data.
    expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe('灯塔')
    await window.mouse.move(200, 200)
    await window.keyboard.press('Control+v')
    await expect(node(window, '灯塔')).toHaveCount(2)
  } finally {
    await app.close()
  }
})

test('a picture pasted at the window’s top left lands with its title clear of the header', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '灯塔')
    await node(window, '灯塔').click()
    await window.keyboard.press('Control+c')
    await window.keyboard.press('Escape')
    await window.mouse.move(120, 30)
    await window.keyboard.press('Control+v')
    await expect(node(window, '灯塔')).toHaveCount(2)
    const header = await window.locator('.frame-header').boundingBox()
    if (!header) throw new Error('no header')
    // Pasting selects the copy; the original no longer shows its title.
    const title = node(window, '灯塔').locator('.card2d-title:visible')
    await expect.poll(async () => (await title.boundingBox())?.y ?? 0).toBeGreaterThanOrEqual(header.y + header.height)
  } finally {
    await app.close()
  }
})

test('copying with text selected in the log copies that text, not the selected picture', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '雾中灯塔')
    await node(window, '雾中灯塔').click()
    await unfoldPlaces(window)
    await window.getByRole('button', { name: /^引擎与平台/ }).click()
    const message = window.getByRole('log').locator('.log-message', { hasText: '雾中灯塔' }).first()
    await message.selectText()
    await expect(window.locator('.node.selected')).toHaveCount(1)
    await window.keyboard.press('Control+c')
    await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe(await message.textContent())
  } finally {
    await app.close()
  }
})
