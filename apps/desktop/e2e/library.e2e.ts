import { expect, type Locator, type Page } from '@playwright/test'
import { launch, makePicture, node, test } from './app'

/** The island of the project named `name`, exactly. */
const island = (window: Page, name: string) =>
  window.locator('.island', { has: window.locator('.island-name').getByText(name, { exact: true }) })

/** The box of `target` once the camera has stopped moving it: the same for three frames in a row. */
async function still(target: Locator) {
  await target.evaluate(
    (el) =>
      new Promise<void>((resolve) => {
        let at = ''
        let same = 0
        const frame = () => {
          const { x, y, width } = el.getBoundingClientRect()
          same = `${x},${y},${width}` === at ? same + 1 : 0
          at = `${x},${y},${width}`
          if (same >= 3) resolve()
          else requestAnimationFrame(frame)
        }
        frame()
      }),
  )
  const box = await target.boundingBox()
  if (!box) throw new Error('nothing to measure')
  return box
}

/**
 * Double-clicks the sky between islands: half a step right and down of the open project's, in the gap the grid keeps
 * between any two places.
 */
async function doubleClickSky(window: Page) {
  const box = await still(window.locator('.island.open'))
  const step = box.width * 1.5
  await window.mouse.dblclick(box.x + box.width / 2 + step * 1.5, box.y + box.height / 2 + step * 0.5)
}

/** Pinches out over the middle of the canvas: in one burst, or `sustained`, one step a frame until the library shows. */
function pinchOut(window: Page, sustained: boolean) {
  return window.locator('.canvas').evaluate(
    (canvas, sustained) =>
      new Promise<void>((resolve) => {
        const step = () =>
          canvas.dispatchEvent(
            new WheelEvent('wheel', {
              deltaY: 40,
              ctrlKey: true,
              clientX: innerWidth / 2,
              clientY: innerHeight / 2,
              bubbles: true,
              cancelable: true,
            }),
          )
        if (!sustained) {
          for (let i = 0; i < 20; i++) step()
          resolve()
          return
        }
        const started = performance.now()
        const frame = () => {
          step()
          if (document.querySelector('.island') || performance.now() - started > 3000) resolve()
          else requestAnimationFrame(frame)
        }
        frame()
      }),
    sustained,
  )
}

test('zooming out to the library and opening another project shows that project’s pictures', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '雾中灯塔')
    await expect(node(window, '雾中灯塔')).toBeVisible()

    // Past the smallest zoom in one burst, as a scroll that overshoots: still the project.
    await pinchOut(window, false)
    await expect(window.locator('.island')).toHaveCount(0)
    await expect(window.locator('.node')).toHaveCount(1)
    // Going on zooming out there takes the canvas up to the library.
    await pinchOut(window, true)
    await expect(island(window, '未命名项目')).toHaveClass(/\bopen\b/)

    await doubleClickSky(window)
    await expect(window.locator('.island')).toHaveCount(0)
    await expect(window.locator('.node')).toHaveCount(0)
    await makePicture(window, [0.5, 0.5], '海边的小屋')
    await expect(node(window, '海边的小屋')).toBeVisible()

    await window.keyboard.press('Escape')
    await window.keyboard.press('Shift+P')
    await still(island(window, '未命名项目'))
    await island(window, '未命名项目').dblclick()
    await expect(node(window, '雾中灯塔')).toBeVisible()
    await expect(node(window, '海边的小屋')).toHaveCount(0)
    // The page starts framed on all the project's pictures: its one picture in the middle.
    const box = await still(node(window, '雾中灯塔'))
    const [w, h] = await window.evaluate(() => [innerWidth, innerHeight])
    expect(Math.abs(box.x + box.width / 2 - (w ?? 0) / 2)).toBeLessThan(2)
    expect(Math.abs(box.y + box.height / 2 - (h ?? 0) / 2)).toBeLessThan(2)
  } finally {
    await app.close()
  }
})

test('double-clicking the sky makes a new project', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '菜单' }).click()
    await window.getByRole('button', { name: '所有项目 ⇧P' }).click()
    await doubleClickSky(window)
    await expect(window.locator('.island')).toHaveCount(0)

    await window.keyboard.press('Shift+P')
    await expect(island(window, '未命名项目 2')).toHaveClass(/\bopen\b/)
    await expect(island(window, '未命名项目')).not.toHaveClass(/\bopen\b/)
  } finally {
    await app.close()
  }
})

test('the library moves with the camera, and Escape flies back to where the project was', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.4, 0.4], '雾中灯塔')
    await window.keyboard.press('Escape')
    const before = await still(node(window, '雾中灯塔'))

    await window.keyboard.press('Shift+P')
    const at = await still(island(window, '未命名项目'))
    await window.mouse.move(at.x - 40, at.y - 40)
    await window.mouse.down({ button: 'right' })
    await window.mouse.move(at.x + 60, at.y - 10, { steps: 4 })
    await window.mouse.up({ button: 'right' })
    const moved = await still(island(window, '未命名项目'))
    expect(moved.x).toBeGreaterThan(at.x + 50)

    await window.keyboard.press('Escape')
    await expect(window.locator('.island')).toHaveCount(0)
    const after = await still(node(window, '雾中灯塔'))
    expect(Math.abs(after.x - before.x)).toBeLessThan(1)
    expect(Math.abs(after.y - before.y)).toBeLessThan(1)
  } finally {
    await app.close()
  }
})

test('asking for the library again on the way back keeps it, and Escape still returns to where the project was', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.4, 0.4], '雾中灯塔')
    await window.keyboard.press('Escape')
    const before = await still(node(window, '雾中灯塔'))

    await window.keyboard.press('Shift+P')
    await still(island(window, '未命名项目'))
    // Pressed one after the other, the second ⇧P comes well inside the flight back.
    await window.keyboard.press('Escape')
    await window.keyboard.press('Shift+P')
    await still(island(window, '未命名项目'))

    await window.keyboard.press('Escape')
    await expect(window.locator('.island')).toHaveCount(0)
    const after = await still(node(window, '雾中灯塔'))
    expect(Math.abs(after.x - before.x)).toBeLessThan(1)
    expect(Math.abs(after.y - before.y)).toBeLessThan(1)
  } finally {
    await app.close()
  }
})
