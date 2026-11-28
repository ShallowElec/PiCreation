import { expect, type Page } from '@playwright/test'
import { cameraOf, launch, test } from './app'

/** Each place beside the canvas, by its icon in the ✦ row, with its sections in the order its side list shows them. */
const PLACES: [string, string[]][] = [
  ['模型库', ['模型', '下载', '网站']],
  ['引擎与平台', ['引擎', '运行环境']],
  ['插件', ['插件', '外部 Agent']],
  ['设置', ['通用', '外观与动画', '新建图片', '快捷键', 'Agent', '存储', '分享', '远程访问', '关于与更新']],
]

test('every place opens from its icon, and every section of it from its side list with its heading', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '菜单' }).click()
    for (const [place, sections] of PLACES) {
      await test.step(place, async () => {
        await window.locator('.unfold').getByRole('button', { name: place, exact: true }).click()
        const page = window.getByRole('region', { name: place })
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(place)
        await expect(page.locator('nav').getByRole('button')).toHaveText(sections)
        for (const name of sections) {
          await page.locator('nav').getByRole('button', { name, exact: true }).click()
          await expect(page.getByRole('heading', { level: 2, name, exact: true })).toBeVisible()
        }
      })
    }
  } finally {
    await app.close()
  }
})

test('settings slide the canvas off the window with nothing laid over it, and Escape slides it back as it was', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const canvas = window.locator('.canvas')
    await canvas.waitFor()
    const [w = 0, h = 0] = await window.evaluate(() => [innerWidth, innerHeight])
    await window.mouse.move(w / 2, h / 2)
    await window.mouse.wheel(0, -200)
    // The wheel's zoom eases in over frames; until it has begun, the camera stands still at the zoom it had.
    let camera = { x: 0, y: 0, z: 1 }
    await expect.poll(async () => (camera = await stillCamera(window)).z).not.toBe(1)

    await window.getByRole('button', { name: '菜单' }).click()
    await window.getByRole('button', { name: '设置', exact: true }).click()
    const place = window.getByRole('region', { name: '设置' })
    // The place takes the window but for the band of the ✦ row, so nothing on its page scrolls under the row.
    const row = await window.locator('.corner').boundingBox()
    const top = row?.y ?? 0
    await expect.poll(() => place.boundingBox()).toEqual({ x: 0, y: 0, width: w, height: expect.any(Number) })
    const shown = await place.boundingBox()
    expect(shown && shown.height).toBeLessThanOrEqual(top)
    expect(shown && shown.height).toBeGreaterThan(h - 100)
    const box = await canvas.boundingBox()
    expect(box && box.x + box.width).toBeLessThanOrEqual(0)
    await expect(window.locator('.settings-scrim')).toHaveCount(0)

    await window.keyboard.press('Escape')
    await expect(place).toHaveCount(0)
    await expect.poll(() => canvas.boundingBox()).toEqual({ x: 0, y: 0, width: w, height: h })
    expect(await cameraOf(window)).toEqual(camera)
  } finally {
    await app.close()
  }
})

/**
 * The camera once it stands still: the world's transform the same over two animation frames. Two looks some time apart
 * are not enough, since a busy machine may draw no frame between them, and the zoom moves on only when a frame is drawn.
 */
async function stillCamera(window: Page) {
  await window.locator('.world').evaluate(
    (world: HTMLElement) =>
      new Promise<void>((resolve) => {
        let at = world.style.transform
        let same = 0
        const frame = () => {
          same = world.style.transform === at ? same + 1 : 0
          at = world.style.transform
          if (same >= 2) resolve()
          else requestAnimationFrame(frame)
        }
        requestAnimationFrame(frame)
      }),
  )
  return cameraOf(window)
}
