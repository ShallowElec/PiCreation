import { execFile, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { devices, expect, type Locator, type Page } from '@playwright/test'
import sharp from 'sharp'
import {
  makePicture,
  newHome,
  node,
  openCurrentProject,
  personToken,
  startKernel,
  test,
  TWO_RUNS,
  openSidebar,
  openProjects,
  openParams,
} from './app'

/** The smallest PNG there is: one transparent pixel, in base64. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg=='

async function pixelsAt(png: Buffer, points: readonly [number, number][]): Promise<number[][]> {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return points.map(([x, y]) => {
    const start = (Math.floor(y) * info.width + Math.floor(x)) * info.channels
    return [...data.subarray(start, start + info.channels)]
  })
}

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
async function open(page: Page, { overNetwork = false } = {}): Promise<{ home: string; origin: string; close(): Promise<void> }> {
  const home = newHome()
  const { kernel, url } = await startKernel(home, overNetwork ? ['--host', '0.0.0.0'] : [])
  const address = new URL(url)
  if (overNetwork) address.hostname = NETWORK_NAME
  await page.goto(address.href)
  await openCurrentProject(page)
  return {
    home,
    origin: address.origin,
    close: async () => {
      const exited = new Promise((resolve) => kernel.once('exit', resolve))
      kernel.kill('SIGTERM')
      await exited
    },
  }
}

test('a kernel a test starts is stopped when the test times out before its own close', async () => {
  test.skip(process.platform === 'win32', 'pgrep finds the processes')
  // A run of Playwright's own: a timeout ends the test in the middle, and only that run's worker shows what is left.
  const home = newHome()
  const cli = createRequire(import.meta.url).resolve('@playwright/test/cli')
  const config = fileURLToPath(new URL('fixtures/kernel-timeout/playwright.config.ts', import.meta.url))
  const env = { ...process.env, KERNEL_TIMEOUT_HOME: home }
  try {
    const run = await promisify(execFile)(process.execPath, [cli, 'test', '--config', config], { env }).catch(
      (error: { stdout: string }) => error,
    )
    expect(run.stdout).toContain('Test timeout of 1ms exceeded')
    expect(existsSync(join(home, 'kernel-up'))).toBe(true)
    // The command lines of the kernel and of its plugin hosts name folders in the home, which no other process does.
    expect(spawnSync('pgrep', ['-af', home], { encoding: 'utf8' }).stdout).toBe('')
  } finally {
    spawnSync('pkill', ['-KILL', '-f', home])
  }
})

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

test('in a browser, the sky stays in the window behind a place, whose shade has no bottom seam', async ({ page }) => {
  const { close } = await open(page)
  try {
    await page.locator('.canvas').waitFor()
    await openSidebar(page)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('button', { name: '外观与动画', exact: true }).click()
    await page.getByRole('radio', { name: '星空', exact: true }).click()
    await expect.poll(() => page.getByRole('region', { name: '设置' }).boundingBox()).toMatchObject({ x: 88, y: 48 })
    await expect(page.locator('canvas.sky')).toBeInViewport({ ratio: 1 })
    await page.getByRole('radio', { name: '纯色', exact: true }).click()
    await page.getByLabel('背景颜色', { exact: true }).fill('#ffffff')
    await expect(page.locator('.backdrop.backdrop-solid')).toHaveCSS('background-color', 'rgb(255, 255, 255)')
    const place = (await page.locator('.place').boundingBox())!
    const shot = await page.screenshot({ scale: 'css' })
    const x = page.viewportSize()!.width - 48
    const [above, below] = await pixelsAt(shot, [
      [x, place.y + place.height - 12],
      [x, page.viewportSize()!.height - 12],
    ])
    expect(above).toEqual(below)
  } finally {
    await close()
  }
})

test('in a browser, a chosen background image previews, persists after reload, and can be removed', async ({ page }) => {
  const { close } = await open(page)
  const openBackground = async () => {
    await page.locator('.canvas').waitFor()
    await openSidebar(page)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('button', { name: '外观与动画', exact: true }).click()
    return page.locator('.pref.canvas-background')
  }
  try {
    const background = await openBackground()
    await expect(background.getByRole('radio', { name: '纯色', exact: true })).toHaveAttribute('aria-checked', 'true')
    const selected = page.waitForEvent('filechooser')
    await background.getByRole('radio', { name: '图片', exact: true }).click()
    await (await selected).setFiles({ name: 'night.png', mimeType: 'image/png', buffer: Buffer.from(PNG, 'base64') })
    await expect(background.getByRole('radio', { name: '图片', exact: true })).toHaveAttribute('aria-checked', 'true')
    await expect(background.locator('.backdrop-preview.backdrop-image')).toBeVisible()
    const backdrop = page.locator('.backdrop.backdrop-image')
    await expect(backdrop).toBeVisible()
    await expect(backdrop).toHaveCSS('background-image', /blob:/)
    const brightness = background.getByRole('slider', { name: '背景亮度', exact: true })
    await brightness.focus()
    await brightness.fill('71')
    await brightness.press('ArrowRight')
    await expect(brightness).toHaveValue('72')
    await expect(background.locator('.background-brightness output')).toHaveText('72%')
    await expect(backdrop).toHaveCSS('filter', 'brightness(0.72)')

    await page.reload()
    await openCurrentProject(page)
    const reloaded = await openBackground()
    await expect(reloaded.getByRole('radio', { name: '图片', exact: true })).toHaveAttribute('aria-checked', 'true')
    await expect(reloaded.locator('.backdrop-preview.backdrop-image')).toBeVisible()
    await expect(reloaded.getByRole('slider', { name: '背景亮度', exact: true })).toHaveValue('72')
    await expect(page.locator('.backdrop.backdrop-image')).toHaveCSS('background-image', /blob:/)
    await expect(page.locator('.backdrop.backdrop-image')).toHaveCSS('filter', 'brightness(0.72)')
    await reloaded.getByRole('button', { name: '移除图片', exact: true }).click()
    await expect(reloaded.getByRole('radio', { name: '纯色', exact: true })).toHaveAttribute('aria-checked', 'true')
    await expect(page.locator('.backdrop.backdrop-solid')).toBeVisible()
  } finally {
    await close()
  }
})

test('in a browser, opening a project picks its folder in the file browser, which Escape closes', async ({ page }) => {
  const { close } = await open(page)
  try {
    await page.locator('.canvas').waitFor()
    await openProjects(page)
    await page.getByRole('button', { name: '打开', exact: true }).click()
    await page.getByRole('menuitem', { name: '打开文件夹…' }).click()
    const files = page.getByRole('dialog', { name: '打开项目' })
    await expect(files.getByRole('option', { name: /未命名项目/ })).toBeVisible()
    await expect(page.getByRole('button', { name: '在文件夹中显示' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(files).toHaveCount(0)
  } finally {
    await close()
  }
})

test('in a browser, the project menu’s greyed 在文件夹中显示 says why beside the menu, clear of the row above', async ({ page }) => {
  const { close } = await open(page)
  try {
    await page.locator('.canvas').waitFor()
    await page.locator('button.header-project').click()
    const reveal = page.getByRole('button', { name: '在文件夹中显示' })
    const above = reveal.locator('xpath=preceding-sibling::*[1]')
    await reveal.hover()
    const tip = page.locator('.tip')
    await expect(tip).toBeVisible()
    const [a, b] = [(await tip.boundingBox())!, (await above.boundingBox())!]
    const overlaps = a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
    expect(overlaps).toBe(false)
  } finally {
    await close()
  }
})

test('in a browser, a long chosen folder path ellipsizes in the file browser and leaves 选择 inside it', async ({ page }) => {
  const { home, close } = await open(page)
  try {
    await page.setViewportSize({ width: 1600, height: 971 })
    const long = join(home, 'a-folder-whose-name-alone-runs-to-sixty-characters-in-length')
    mkdirSync(long)
    await page.locator('.canvas').waitFor()
    await openProjects(page)
    await page.getByRole('button', { name: '打开', exact: true }).click()
    await page.getByRole('menuitem', { name: '打开文件夹…' }).click()
    const files = page.getByRole('dialog', { name: '打开项目' })
    await files.getByRole('button', { name: '输入路径' }).click()
    await files.getByRole('textbox', { name: '路径' }).fill(long)
    await page.keyboard.press('Enter')
    await expect(files.locator('.files-chosen')).toHaveText(long)
    const [card, pick] = [
      (await files.locator('.files-card').boundingBox())!,
      (await files.getByRole('button', { name: '选择' }).boundingBox())!,
    ]
    expect(pick.x + pick.width).toBeLessThanOrEqual(card.x + card.width)
  } finally {
    await close()
  }
})

test('a shared project’s card keeps whose it is and 仅查看 whole inside it, however long its name', async ({ page }) => {
  const { close } = await open(page)
  try {
    // The projects as a server lists them to a member, another person's shared to view only: this kernel has no
    // accounts, so the page is told so on the way, its project given a name far wider than its card.
    await page.route('**/rpc/listProjects', async (route) => {
      const listed = (await (await route.fetch()).json()) as Record<string, unknown>[]
      const shared = listed.map((p) => ({ ...p, name: '一个名字长得远远超过卡片宽度的共享项目'.repeat(2), owner: 'xycloud', role: 'view' }))
      await route.fulfill({ json: shared })
    })
    await page.locator('.canvas').waitFor()
    await openProjects(page)
    const shown = page.locator('.home-card').filter({ hasText: 'xycloud' })
    await expect(shown).toBeVisible()
    const card = await shown.boundingBox()
    const chips = shown.locator('.ui-chip').filter({ hasText: /^(xycloud|仅查看)$/ })
    await expect(chips).toHaveCount(2)
    for (const chip of await chips.all()) {
      const cut = await chip.evaluate((e) => e.scrollWidth > e.clientWidth)
      const box = await chip.boundingBox()
      expect({ cut, inside: box!.x + box!.width <= card!.x + card!.width }).toEqual({ cut: false, inside: true })
    }
  } finally {
    await close()
  }
})

test('in a browser, a share link opens the shared pictures, and a viewer’s like stays with the share', async ({ page, browser }) => {
  const { close } = await open(page)
  try {
    await makePicture(page, [0.3, 0.3], '雾中灯塔')
    await makePicture(page, [0.7, 0.3], '海边的小屋')
    await expect(node(page, '海边的小屋')).toBeVisible(TWO_RUNS)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+a')
    await page.getByRole('button', { name: '导出', exact: true }).click()
    await page.getByRole('menuitem', { name: '分享链接' }).click()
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

test('one picture exported in the browser downloads as its own image file, and the card says the download started', async ({ page }) => {
  const { close } = await open(page)
  try {
    await makePicture(page, [0.5, 0.4], '雾中灯塔')
    await expect(node(page, '雾中灯塔')).toBeVisible()
    await page.keyboard.press('Control+e')
    const card = page.getByRole('dialog', { name: '导出图片' })
    const [download] = await Promise.all([page.waitForEvent('download'), card.getByRole('button', { name: '下载', exact: true }).click()])
    expect(download.suggestedFilename()).toBe('雾中灯塔.png')
    await expect(card.getByRole('status')).toContainText('已开始下载')
  } finally {
    await close()
  }
})

/** Waits until picture `name` has a result to show, which is when it can be exported or shared. */
async function made(page: Page, name: string) {
  const picture = node(page, name).locator(`img[alt="${name}"]`)
  await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBeGreaterThan(0)
}

test('in a browser, one picture is shared from its toolbar, and its link stops opening once revoked', async ({ page }) => {
  const { close } = await open(page)
  try {
    await makePicture(page, [0.5, 0.4], '雾中灯塔')
    await made(page, '雾中灯塔')
    await page.locator('.toolbar2d').getByRole('button', { name: '更多', exact: true }).click()
    await page.getByRole('menuitem', { name: '分享链接' }).click()
    const card = page.getByRole('dialog', { name: '分享链接' })
    await expect(card.locator('.deliver-head .ui-chip')).toHaveText('1 张')
    await card.getByRole('button', { name: '创建链接' }).click()
    const link = await card.getByRole('textbox', { name: '分享链接' }).inputValue()
    expect((await page.request.get(link)).status()).toBe(200)

    await card.getByRole('button', { name: '撤销链接' }).click()
    await card.getByRole('button', { name: '确认撤销' }).click()
    await expect(card.getByRole('region', { name: '已分享的链接' })).toHaveCount(0)
    expect((await page.request.get(link)).status()).toBe(404)
  } finally {
    await close()
  }
})

test('in the export card, an option that adds a line leaves the control just pressed where it was', async ({ page }) => {
  const { close } = await open(page)
  try {
    await makePicture(page, [0.5, 0.4], '雾中灯塔')
    await made(page, '雾中灯塔')
    await page.keyboard.press('Control+e')
    const card = page.getByRole('dialog', { name: '导出图片' })
    // Measured once the card has unfolded, which it does by a transform.
    await expect.poll(() => card.evaluate((el) => el.getAnimations().every((a) => a.playState === 'finished'))).toBe(true)
    const jpeg = card.getByRole('radio', { name: 'JPEG' })
    const before = (await jpeg.boundingBox())?.y ?? NaN
    await jpeg.click()
    await expect(card.getByText('质量', { exact: true })).toBeVisible()
    // Within a pixel: the card is held where it is drawn, by its height in whole pixels. A card the line takes past the
    // window's floor rises only as far as it must to show whole, its foot 16 px above the window's edge.
    if (Math.abs(((await jpeg.boundingBox())?.y ?? NaN) - before) >= 1) {
      const shown = await card.boundingBox()
      const floor = (await page.evaluate(() => innerHeight)) - 16
      expect((shown?.y ?? NaN) + (shown?.height ?? NaN)).toBeCloseTo(floor, 0)
    }
  } finally {
    await close()
  }
})

test('a failure in the system’s words shows in Chinese over the card it came from, its own words behind 详情', async ({ page }) => {
  const { close } = await open(page)
  try {
    await makePicture(page, [0.5, 0.4], '雾中灯塔')
    await expect(node(page, '雾中灯塔')).toBeVisible()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+a')
    await page.keyboard.press('Control+e')
    const card = page.getByRole('dialog', { name: '导出图片' })
    const raw = "ENOENT: no such file or directory, open '/no/such/雾中灯塔.png'"
    await page.route('**/rpc/prepareDownload', (route) => route.fulfill({ status: 500, json: { error: raw, code: 'internal' } }))
    await card.getByRole('button', { name: '下载', exact: true }).click()
    const toast = page.locator('.toasts p')
    await expect(toast).toContainText('找不到要用的文件或文件夹')
    await expect(toast).not.toContainText('ENOENT')
    // Over the export card and its scrim: a press on the toast's button reaches the button.
    const details = toast.getByRole('button', { name: '详情' })
    const onTop = await details.evaluate((el) => {
      const box = el.getBoundingClientRect()
      return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === el
    })
    expect(onTop).toBe(true)
    await details.click()
    await expect(toast).toContainText(raw)
  } finally {
    await close()
  }
})

test('a viewer link opens the canvas read-only', async ({ page, browser }) => {
  const { home, origin, close } = await open(page)
  try {
    await makePicture(page, [0.5, 0.4], '雾中灯塔')
    await expect(node(page, '雾中灯塔')).toBeVisible()
    // A context of its own, without the owner's cookie: the viewer's token alone lets it in.
    const viewer = await browser.newPage()
    try {
      await viewer.goto(`${origin}/?token=${personToken(home, 'viewer')}`)
      await node(viewer, '雾中灯塔').click()
      // 更多参数 shows the picture's settings locked; nothing on it, its card or its toolbar makes or changes it.
      // The card keeps its run button in place, greyed with the 仅查看 badge, so the page says why it cannot run.
      const inspector = await openParams(viewer)
      await expect(inspector.getByRole('textbox').first()).toBeDisabled()
      const controls = viewer.locator('.inspector, .toolbar2d, .node')
      await expect(controls.getByRole('button', { name: /生成|喜欢|变体/, disabled: false })).toHaveCount(0)
      await expect(node(viewer, '雾中灯塔').getByRole('button', { name: '生成', exact: true })).toHaveAttribute('aria-disabled', 'true')
      await expect(viewer.locator('.node .card2d-out')).toBeHidden()

      await openSidebar(viewer)
      await expect(viewer.getByRole('button', { name: '设置', exact: true })).toBeVisible()
      await expect(viewer.getByRole('button', { name: /撤销|模型库|引擎与平台|^首页$/ })).toHaveCount(0)

      // A picture dropped in is refused, saying how to get to edit, and nothing new starts where a viewer double-clicks.
      const dataTransfer = await viewer.evaluateHandle((png) => {
        const data = new DataTransfer()
        data.items.add(new File([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], 'dot.png', { type: 'image/png' }))
        return data
      }, PNG)
      await viewer.locator('.canvas').dispatchEvent('dragover', { dataTransfer, clientX: 1300, clientY: 800 })
      await viewer.locator('.canvas').dispatchEvent('drop', { dataTransfer, clientX: 1300, clientY: 800 })
      await expect(viewer.getByRole('status')).toContainText('仅查看：向所有者申请编辑')
      await viewer.mouse.dblclick(1300, 800)
      await expect(viewer.locator('.draft-card')).toHaveCount(0)
    } finally {
      await viewer.close()
    }
  } finally {
    await close()
  }
})

test('in a browser, the remote access switch and pairing show where they would be, unavailable 需桌面版', async ({ page }) => {
  const { close } = await open(page)
  try {
    await page.locator('.canvas').waitFor()
    await openSidebar(page)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const card = page.getByRole('region', { name: '设置' })
    await card.locator('nav').getByRole('button', { name: '通用', exact: true }).click()
    const toggle = card.getByRole('button', { name: '允许其他设备访问' })
    await expect(toggle).toHaveAttribute('aria-disabled', 'true')
    await expect(toggle).toHaveAttribute('data-tip', '需桌面版：在桌面应用里开启')
    await expect(card.getByRole('button', { name: '生成配对码' })).toHaveAttribute('data-tip', '需桌面版：在桌面应用里配对')
    await expect(card.locator('code', { hasText: 'picreation-kernel' })).toHaveCount(0)
  } finally {
    await close()
  }
})

test('on a plain-HTTP network address, copying a share link selects it for copying by hand', async ({ page }) => {
  const { close } = await open(page, { overNetwork: true })
  try {
    expect(await page.evaluate(() => isSecureContext)).toBe(false)
    await makePicture(page, [0.3, 0.3], '雾中灯塔')
    await makePicture(page, [0.7, 0.3], '海边的小屋')
    await expect(node(page, '海边的小屋')).toBeVisible(TWO_RUNS)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+a')
    await page.getByRole('button', { name: '导出', exact: true }).click()
    await page.getByRole('menuitem', { name: '分享链接' }).click()
    await page.getByRole('button', { name: '创建链接' }).click()
    const link = page.getByRole('textbox', { name: '分享链接' })
    await page.locator('.deliver-primary', { hasText: '复制链接' }).click()

    await expect(page.locator('.toasts')).toContainText('无法写入剪贴板，链接已选中，请按 Ctrl+C 复制')
    await expect(link).toBeFocused()
    const value = await link.inputValue()
    expect(await link.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])).toEqual([0, value.length])
  } finally {
    await close()
  }
})

test('on a plain-HTTP network address, copying the log by hand copies the lines shown, labelled', async ({ page }) => {
  const { close } = await open(page, { overNetwork: true })
  try {
    await makePicture(page, [0.5, 0.4], '雾中灯塔')
    await expect(node(page, '雾中灯塔')).toBeVisible()
    await openSidebar(page)
    await page.getByRole('button', { name: /^引擎与平台/ }).click()
    await expect(page.getByRole('log').locator('.log-line', { hasText: '雾中灯塔' })).toBeVisible()
    await page.getByRole('button', { name: /^复制 \d+ 条$/ }).click()

    await expect(page.locator('.toasts')).toContainText(/无法写入剪贴板，请按 Ctrl\+C 复制这 \d+ 条日志/)
    // What the user's Ctrl+C would put on the clipboard: the page cannot read the clipboard back over plain HTTP.
    const copied = await page.evaluate(() => {
      const data = new DataTransfer()
      document.activeElement?.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }))
      return data.getData('text/plain')
    })
    expect(copied).toMatch(/^\d\d:\d\d:\d\d INFO \[演示引擎\] drew "雾中灯塔" at /m)
  } finally {
    await close()
  }
})

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true })

  type Finger = { x: number; y: number; id: number }
  /**
   * Fingers on the page's screen, through the DevTools protocol: Playwright's own touchscreen only taps. The events
   * carry their own clock, one frame apart, so a finger is never held long enough for a long press however long the
   * test takes between them.
   */
  async function touchscreen(page: Page) {
    const cdp = await page.context().newCDPSession(page)
    let seconds = Date.now() / 1000
    const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', touchPoints: Finger[]) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints, timestamp: (seconds += 0.016) })
    return {
      /** Puts the fingers down, or moves them; a finger left out stays where it is. */
      on: (type: 'touchStart' | 'touchMove', touchPoints: Finger[]) => send(type, touchPoints),
      /** Lifts the fingers given, or every finger when none is. */
      lift: (touchPoints: Finger[] = []) => send('touchEnd', touchPoints),
    }
  }
  /** The one finger on the screen, at `from`, moved on by `by` in steps and left on the screen. */
  async function slide(screen: Awaited<ReturnType<typeof touchscreen>>, from: { x: number; y: number }, by: { x: number; y: number }) {
    for (const step of [0.25, 0.5, 0.75, 1]) await screen.on('touchMove', [{ x: from.x + by.x * step, y: from.y + by.y * step, id: 0 }])
  }
  /** How far off, in px, the picture is from `before` moved by `by`. */
  const offBy = async (picture: Locator, before: { x: number; y: number }, by: { x: number; y: number }) => {
    const box = (await picture.boundingBox())!
    return Math.max(Math.abs(box.x - before.x - by.x), Math.abs(box.y - before.y - by.y))
  }
  /** Two frames: whatever the last event changed has been drawn. */
  const drawn = (page: Page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))

  test('pinching zooms the canvas around the fingers', async ({ page }) => {
    const { close } = await open(page)
    try {
      await makePicture(page, [0.3, 0.3], '雾中灯塔')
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
      const screen = await touchscreen(page)
      await screen.on('touchStart', fingers(100))
      for (const apart of [120, 140, 160, 180, 200]) await screen.on('touchMove', fingers(apart))
      await screen.lift()

      // Twice as far apart: the picture is twice the size, and twice as far from the midpoint, which stays where it was.
      await expect.poll(async () => Math.abs((await picture.boundingBox())!.width - 2 * before.width)).toBeLessThan(1.5)
      const after = (await picture.boundingBox())!
      expect(Math.abs(after.x - mid.x - 2 * (before.x - mid.x))).toBeLessThan(1.5)
      expect(Math.abs(after.y - mid.y - 2 * (before.y - mid.y))).toBeLessThan(1.5)
    } finally {
      await close()
    }
  })

  test('one finger on empty canvas moves the canvas with it', async ({ page }) => {
    const { close } = await open(page)
    try {
      await makePicture(page, [0.3, 0.3], '雾中灯塔')
      const picture = node(page, '雾中灯塔').locator('img[alt="雾中灯塔"]')
      await expect(picture).toBeVisible()
      await page.keyboard.press('Escape')
      const before = (await picture.boundingBox())!
      const screen = await touchscreen(page)
      // Still down, so the canvas has not been thrown on: it is where the finger took it.
      await screen.on('touchStart', [{ x: 1000, y: 500, id: 0 }])
      await slide(screen, { x: 1000, y: 500 }, { x: 150, y: 80 })
      await expect.poll(() => offBy(picture, before, { x: 150, y: 80 })).toBeLessThan(1)
      await screen.lift()
    } finally {
      await close()
    }
  })

  test('one finger on a picture selects it, and moves it once it has gone further than a finger wanders', async ({ page }) => {
    const { close } = await open(page)
    try {
      await makePicture(page, [0.3, 0.3], '雾中灯塔')
      const picture = node(page, '雾中灯塔').locator('img[alt="雾中灯塔"]')
      await expect(picture).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(node(page, '雾中灯塔')).not.toHaveClass(/\bselected\b/)
      const before = (await picture.boundingBox())!
      const at = { x: before.x + before.width / 2, y: before.y + before.height / 2 }
      const screen = await touchscreen(page)
      await screen.on('touchStart', [{ ...at, id: 0 }])
      await expect(node(page, '雾中灯塔')).toHaveClass(/\bselected\b/)

      // 6 px is past the mouse's 3 but within a finger's 8: the picture stays put.
      await screen.on('touchMove', [{ x: at.x + 6, y: at.y, id: 0 }])
      await drawn(page)
      expect(await offBy(picture, before, { x: 0, y: 0 })).toBeLessThan(0.5)

      await screen.on('touchMove', [{ x: at.x + 60, y: at.y + 40, id: 0 }])
      await expect.poll(() => offBy(picture, before, { x: 60, y: 40 })).toBeLessThan(1)
      await screen.lift()
      await expect.poll(() => offBy(picture, before, { x: 60, y: 40 })).toBeLessThan(1)
      await expect(node(page, '雾中灯塔')).toHaveClass(/\bselected\b/)
    } finally {
      await close()
    }
  })

  test('lifting one finger out of a pinch leaves the other moving the canvas', async ({ page }) => {
    const { close } = await open(page)
    try {
      await makePicture(page, [0.3, 0.3], '雾中灯塔')
      const picture = node(page, '雾中灯塔').locator('img[alt="雾中灯塔"]')
      await expect(picture).toBeVisible()
      await page.keyboard.press('Escape')
      const before = (await picture.boundingBox())!
      const screen = await touchscreen(page)
      await screen.on('touchStart', [
        { x: 1000, y: 500, id: 0 },
        { x: 1200, y: 500, id: 1 },
      ])
      // Finger 1 is lifted; the canvas has not moved yet, as neither finger has.
      await screen.lift([{ x: 1200, y: 500, id: 1 }])
      await slide(screen, { x: 1000, y: 500 }, { x: 120, y: 60 })
      await expect.poll(() => offBy(picture, before, { x: 120, y: 60 })).toBeLessThan(1)
      await screen.lift()
    } finally {
      await close()
    }
  })

  test('double-tapping empty canvas starts a new picture', async ({ page }) => {
    const { close } = await open(page)
    try {
      await page.locator('.canvas').waitFor()
      // Chrome takes two taps for a double tap within 300 ms, and a page just opened may answer the first later than that.
      await Promise.all([page.touchscreen.tap(1200, 300), page.touchscreen.tap(1200, 300)])
      await expect(page.locator('.draft-card .card2d-field')).toBeFocused()
      await page.keyboard.type('雾中灯塔')
      await page.keyboard.press('Enter')
      await expect(node(page, '雾中灯塔')).toBeVisible()
    } finally {
      await close()
    }
  })
})

test.describe('on a phone', () => {
  // The phone's screen, touch and mobile layout, in this file's Chrome: a device's own browser could only be chosen for
  // the whole file.
  const { defaultBrowserType: _, ...phone } = devices['iPhone 14']
  test.use(phone)

  test('on a phone the inspector sits along the bottom and the picture above it', async ({ page }) => {
    const { close } = await open(page)
    try {
      // Low on the screen, where the sheet along the bottom covers the new picture until the camera brings it up.
      await makePicture(page, [0.5, 0.85], '雾中灯塔')
      const picture = node(page, '雾中灯塔').locator('img[alt="雾中灯塔"]')
      await expect(picture).toBeVisible()
      await expect(node(page, '雾中灯塔')).toHaveClass(/\bselected\b/)
      const screen = page.viewportSize()!
      const sheet = await openParams(page)
      // The sheet slides up from the bottom edge; its box is measured once it is in place.
      await sheet.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)).then(() => undefined))
      await expect.poll(async () => (await sheet.boundingBox())?.y).toBeCloseTo(screen.height * 0.55, 0)
      const bar = (await sheet.boundingBox())!
      expect(bar.x).toBeLessThanOrEqual(8)
      expect(bar.x + bar.width).toBeGreaterThanOrEqual(screen.width - 8)
      expect(bar.y + bar.height).toBeLessThanOrEqual(screen.height)
      await expect
        .poll(async () => {
          const p = (await picture.boundingBox())!
          return p.x >= 0 && p.x + p.width <= screen.width && p.y >= 0 && p.y + p.height <= bar.y
        })
        .toBe(true)
    } finally {
      await close()
    }
  })

  test('on a phone a picture’s settings open in the sheet, and Enter opens no focus view', async ({ page }) => {
    const { close } = await open(page)
    try {
      await makePicture(page, [0.5, 0.4], '雾中灯塔')
      await expect(node(page, '雾中灯塔')).toHaveClass(/\bselected\b/)
      // By its key: pressed, its button would keep the focus, and Enter would press it again.
      await page.keyboard.press('i')
      const sheet = page.getByRole('complementary', { name: '更多参数' })
      // The 3D view is on, as it is by default, and the phone shows the settings in the sheet all the same.
      await expect(sheet.getByRole('button', { name: '高级', exact: true })).toBeVisible()
      await page.keyboard.press('Enter')
      await expect(page.locator('.focus-scene.open')).toHaveCount(0)
      await expect(sheet).toBeVisible()
      await expect(page.getByRole('button', { name: '回到画布' })).toHaveCount(0)
    } finally {
      await close()
    }
  })

  test('on a phone the bar of several pictures keeps 更多参数 on the screen, which opens what they share', async ({ page }) => {
    const { close } = await open(page)
    try {
      await makePicture(page, [0.5, 0.3], '雾中灯塔')
      await expect(node(page, '雾中灯塔')).toHaveClass(/\bselected\b/)
      await page.keyboard.press('Control+d')
      await page.getByRole('dialog', { name: '生成变体' }).getByRole('button', { name: '生成 1 张' }).tap()
      await expect(node(page, '雾中灯塔')).toHaveCount(2)
      await page.keyboard.press('Control+a')
      await expect(page.locator('.selection-bar')).toContainText('已选 2 张')
      const params = page.locator('.toolbar2d').getByRole('button', { name: /^更多参数/ })
      await expect(params).toBeInViewport({ ratio: 1 })
      await params.tap()
      await expect(page.getByRole('complementary', { name: '更多参数' })).toBeVisible()
    } finally {
      await close()
    }
  })

  test('on a phone a chip’s menu in the sheet opens inside the screen', async ({ page }) => {
    const { close } = await open(page)
    try {
      await makePicture(page, [0.5, 0.4], '雾中灯塔')
      await expect(node(page, '雾中灯塔')).toHaveClass(/\bselected\b/)
      const sheet = await openParams(page)
      // The models to compare with, the longest and widest menu there.
      await sheet.getByRole('button', { name: '对比模型', exact: true }).tap()
      await sheet.locator('[data-tip="同时用其他模型生成"]').tap()
      const menu = page.locator('.menu')
      await expect(menu).toBeVisible()
      const screen = page.viewportSize()!
      const m = (await menu.boundingBox())!
      expect(m.x).toBeGreaterThanOrEqual(0)
      expect(m.x + m.width).toBeLessThanOrEqual(screen.width)
      expect(m.y).toBeGreaterThanOrEqual(0)
      expect(m.y + m.height).toBeLessThanOrEqual(screen.height)
    } finally {
      await close()
    }
  })

  test('on a phone every entry of the sidebar is reachable', async ({ page }) => {
    const { close } = await open(page)
    try {
      await page.locator('.canvas').waitFor()
      await openSidebar(page, 'tap')
      for (const item of await page.locator('.sidebar').getByRole('button').all()) {
        await expect(item).toBeInViewport({ ratio: 1 })
        const target = () =>
          item.evaluate((el) => {
            const box = el.getBoundingClientRect()
            // Nothing covers it: a finger on its middle lands on it.
            const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest('button')
            return { big: Math.min(box.width, box.height) >= 44, hit: hit === el }
          })
        await expect.poll(target).toEqual({ big: true, hit: true })
      }
    } finally {
      await close()
    }
  })

  test('on a phone settings fill the screen beside the sidebar, with every section reachable from the list above them', async ({
    page,
  }) => {
    const { close } = await open(page)
    try {
      await page.locator('.canvas').waitFor()
      await openSidebar(page, 'tap')
      await page.getByRole('button', { name: '设置', exact: true }).tap()
      const card = page.getByRole('region', { name: '设置' })
      const screen = page.viewportSize()!
      await expect.poll(() => card.boundingBox()).toEqual({ x: 63, y: 48, width: screen.width - 63, height: screen.height - 48 })
      const sections = card.locator('.place-nav-group').getByRole('button')
      expect(await sections.count()).toBeGreaterThan(1)
      for (const section of await sections.all()) {
        const name = (await section.textContent())!
        await section.tap()
        await expect(card.getByRole('heading', { level: 2, name, exact: true })).toBeVisible()
      }
    } finally {
      await close()
    }
  })
})

test.describe('in a short window', () => {
  // As short as a phone's screen turned sideways, so the inspector cannot show all it holds, while the pointer is a mouse.
  test.use({ viewport: { width: 1200, height: 480 } })

  test('in a short window the wheel scrolls the inspector that does not fit', async ({ page }) => {
    const { close } = await open(page)
    try {
      await makePicture(page, [0.2, 0.4], '雾中灯塔')
      await expect(node(page, '雾中灯塔')).toHaveClass(/\bselected\b/)
      const body = (await openParams(page)).locator('.inspector-body')
      await expect(body).toBeVisible()
      expect(await body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
      const box = (await body.boundingBox())!
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.wheel(0, 100)
      await expect.poll(() => body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
    } finally {
      await close()
    }
  })

  test('in a short window the inspector stays while the canvas is panned', async ({ page }) => {
    const { close } = await open(page)
    try {
      await makePicture(page, [0.2, 0.4], '雾中灯塔')
      await expect(node(page, '雾中灯塔')).toHaveClass(/\bselected\b/)
      const bar = await openParams(page)
      // Marked, the panel tells whether it is the same element afterwards or one mounted again.
      await bar.evaluate((el: HTMLElement) => (el.dataset.seen = 'yes'))
      await page.mouse.move(400, 300)
      await page.mouse.down({ button: 'right' })
      await page.mouse.move(500, 350, { steps: 5 })
      await expect(bar).toHaveAttribute('data-seen', 'yes')
      await page.mouse.up({ button: 'right' })
    } finally {
      await close()
    }
  })
})
