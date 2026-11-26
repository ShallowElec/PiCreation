import { expect, test, type Page } from '@playwright/test'
import { makePicture, newHome, node, startKernel, TWO_RUNS } from './app'

/** The name the browser reaches the kernel by over the network: not a loopback name, so plain HTTP to it is not secure. */
const NETWORK_NAME = 'picreation.test'

// The browser is Chrome, which CI runners have, launched once for the file by Playwright's worker-scoped `browser`,
// whose launch has no timeout of its own. Launched inside a test, Chrome's cold start on a CI runner (21–24 s) left the
// first test too little of its 30 s. The rule maps only NETWORK_NAME, so it leaves tests on loopback addresses alone.
test.use({
  channel: 'chrome',
  launchOptions: { args: [`--host-resolver-rules=MAP ${NETWORK_NAME} 127.0.0.1`] },
  viewport: { width: 1600, height: 1000 },
})

/**
 * The kernel on its own, and the test's page at the address it printed. Over the network, the kernel serves every
 * address and the page reaches it by a name the browser resolves to this machine, as a phone on the same Wi-Fi would by
 * the computer's address: plain HTTP to such an origin gets no clipboard.
 */
async function open(page: Page, { overNetwork = false } = {}): Promise<{ close(): Promise<void> }> {
  const { kernel, url } = await startKernel(newHome(), overNetwork ? ['--host', '0.0.0.0'] : [])
  const address = new URL(url)
  if (overNetwork) address.hostname = NETWORK_NAME
  await page.goto(address.href)
  return {
    close: async () => {
      const exited = new Promise((resolve) => kernel.once('exit', resolve))
      kernel.kill('SIGTERM')
      await exited
    },
  }
}

test('in a browser, the page the kernel serves makes a picture where the user double-clicks and shows it', async ({ page }) => {
  const { close } = await open(page)
  try {
    await makePicture(page, [0.5, 0.5], '雾中灯塔')
    const picture = node(page, '雾中灯塔').locator('img[alt="雾中灯塔"]')
    await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBeGreaterThan(0)
  } finally {
    await close()
  }
})

test('in a browser, opening a project picks its folder in the file browser, which Escape closes', async ({ page }) => {
  const { close } = await open(page)
  try {
    await page.locator('.canvas').waitFor()
    await page.getByRole('button', { name: '菜单' }).click()
    await page.getByRole('button', { name: '所有项目 ⇧P' }).click()
    await page.getByRole('button', { name: '打开其他位置的项目…' }).click()
    const files = page.getByRole('dialog', { name: '打开项目' })
    await expect(files.getByRole('option', { name: /未命名项目/ })).toBeVisible()
    await expect(page.getByRole('button', { name: '在文件夹中显示' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(files).toHaveCount(0)
  } finally {
    await close()
  }
})

test('in a browser, a share link opens the shared pictures, and a viewer’s like stays with the share', async ({ page, browser }) => {
  const { close } = await open(page)
  try {
    await makePicture(page, [0.3, 0.4], '雾中灯塔')
    await makePicture(page, [0.7, 0.4], '海边的小屋')
    await expect(node(page, '海边的小屋')).toBeVisible(TWO_RUNS)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+a')
    await page.getByRole('button', { name: '交付', exact: true }).click()
    await page.getByRole('menuitem', { name: '分享' }).click()
    await page.getByRole('button', { name: '创建链接' }).click()
    const link = await page.getByRole('textbox', { name: '分享链接' }).inputValue()

    // A page in a context of its own, without the owner's cookie: the link alone opens it. Playwright closes only the
    // test's own page, and the browser serves the whole file, so the viewer is closed here.
    const viewer = await browser.newPage()
    try {
      await viewer.goto(link)
      const tile = viewer.getByRole('figure').filter({ hasText: '雾中灯塔' })
      await expect(viewer.getByRole('figure')).toHaveCount(2)
      await tile.getByRole('button', { name: '喜欢' }).click()
      await expect(tile.getByRole('button', { name: '取消喜欢' })).toHaveText('1')
      await viewer.reload()
      await expect(viewer.getByRole('figure').filter({ hasText: '雾中灯塔' }).getByRole('button', { name: '取消喜欢' })).toHaveText('1')
    } finally {
      await viewer.close()
    }
  } finally {
    await close()
  }
})

test('in a browser, the remote access settings explain the command line and offer no switch', async ({ page }) => {
  const { close } = await open(page)
  try {
    await page.locator('.canvas').waitFor()
    await page.getByRole('button', { name: '菜单' }).click()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const card = page.getByRole('dialog', { name: '设置' })
    await card.locator('nav').getByRole('button', { name: '远程访问', exact: true }).click()
    await expect(card.locator('code', { hasText: 'picreation-kernel pair' })).toBeVisible()
    await expect(card.getByText('允许其他设备访问')).toHaveCount(0)
  } finally {
    await close()
  }
})

test('on a plain-HTTP network address, copying a share link selects it for copying by hand', async ({ page }) => {
  const { close } = await open(page, { overNetwork: true })
  try {
    expect(await page.evaluate(() => isSecureContext)).toBe(false)
    await makePicture(page, [0.3, 0.4], '雾中灯塔')
    await makePicture(page, [0.7, 0.4], '海边的小屋')
    await expect(node(page, '海边的小屋')).toBeVisible(TWO_RUNS)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+a')
    await page.getByRole('button', { name: '交付', exact: true }).click()
    await page.getByRole('menuitem', { name: '分享' }).click()
    await page.getByRole('button', { name: '创建链接' }).click()
    const link = page.getByRole('textbox', { name: '分享链接' })
    await page.locator('.deliver-primary', { hasText: '复制链接' }).click()

    await expect(page.getByRole('status')).toContainText('无法写入剪贴板，链接已选中，请按 Ctrl+C 复制')
    await expect(link).toBeFocused()
    const value = await link.inputValue()
    expect(await link.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])).toEqual([0, value.length])
  } finally {
    await close()
  }
})

test('on a plain-HTTP network address, copying the log by hand copies every line, labelled, whatever the filter', async ({ page }) => {
  const { close } = await open(page, { overNetwork: true })
  try {
    await makePicture(page, [0.5, 0.4], '雾中灯塔')
    await expect(node(page, '雾中灯塔')).toBeVisible()
    await page.getByRole('button', { name: '菜单' }).click()
    await page.getByRole('button', { name: /^引擎日志/ }).click()
    await expect(page.getByRole('log').locator('.log-line', { hasText: '雾中灯塔' })).toBeVisible()
    await page.getByRole('radio', { name: '仅错误' }).click()
    await page.getByRole('button', { name: '复制全部' }).click()

    await expect(page.getByRole('status')).toContainText('无法写入剪贴板，请按 Ctrl+C 复制全部')
    // What the user's Ctrl+C would put on the clipboard: the page cannot read the clipboard back over plain HTTP.
    const copied = await page.evaluate(() => {
      const data = new DataTransfer()
      document.activeElement?.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }))
      return data.getData('text/plain')
    })
    expect(copied).toMatch(/^\d\d:\d\d:\d\d INFO \[演示后端\] drew "雾中灯塔" at /m)
  } finally {
    await close()
  }
})

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true })

  test('pinching zooms the canvas around the fingers', async ({ page }) => {
    const { close } = await open(page)
    try {
      await makePicture(page, [0.3, 0.5], '雾中灯塔')
      const picture = node(page, '雾中灯塔').locator('img[alt="雾中灯塔"]')
      await expect(picture).toBeVisible()
      await page.keyboard.press('Escape')
      const before = (await picture.boundingBox())!
      // Two fingers 100 px apart about a point of empty canvas right of the picture, spread to 200 px.
      const mid = { x: 1000, y: 500 }
      const fingers = (apart: number) => [
        { x: mid.x - apart / 2, y: mid.y, id: 0 },
        { x: mid.x + apart / 2, y: mid.y, id: 1 },
      ]
      const touch = await page.context().newCDPSession(page)
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: fingers(100) })
      for (const apart of [120, 140, 160, 180, 200])
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: fingers(apart) })
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })

      // Twice as far apart: the picture is twice the size, and twice as far from the midpoint, which stays where it was.
      await expect.poll(async () => Math.abs((await picture.boundingBox())!.width - 2 * before.width)).toBeLessThan(1.5)
      const after = (await picture.boundingBox())!
      expect(Math.abs(after.x - mid.x - 2 * (before.x - mid.x))).toBeLessThan(1.5)
      expect(Math.abs(after.y - mid.y - 2 * (before.y - mid.y))).toBeLessThan(1.5)
    } finally {
      await close()
    }
  })

  test('double-tapping empty canvas starts a new picture', async ({ page }) => {
    const { close } = await open(page)
    try {
      await page.locator('.canvas').waitFor()
      await page.touchscreen.tap(1200, 300)
      await page.touchscreen.tap(1200, 300)
      await expect(page.locator('.bar .prompt')).toBeFocused()
      await page.keyboard.type('雾中灯塔')
      await page.keyboard.press('Enter')
      await expect(node(page, '雾中灯塔')).toBeVisible()
    } finally {
      await close()
    }
  })
})
