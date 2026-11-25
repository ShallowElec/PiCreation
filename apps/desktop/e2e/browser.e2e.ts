import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, expect, test, type Page } from '@playwright/test'
import { makePicture, newHome, node } from './app'

const workspace = fileURLToPath(new URL('../../..', import.meta.url))

/** Starts the built kernel from the command line, serving the built page, and resolves with the address it prints. */
function startKernel(home: string, args: string[]): Promise<{ kernel: ChildProcess; url: string }> {
  const kernel = spawn(
    process.execPath,
    [
      join(workspace, 'packages/kernel/dist/cli.js'),
      ...['--data', join(home, 'user-data'), '--projects', join(home, 'projects')],
      ...['--web', join(workspace, 'apps/desktop/out/renderer'), '--builtin-plugins', join(workspace, 'plugins'), '--backend', 'fake'],
      ...args,
    ],
    { env: { ...process.env, PICREATION_MOCK_STEP_MS: '0' }, stdio: ['ignore', 'pipe', 'inherit'] },
  )
  return new Promise((resolve, reject) => {
    kernel.stdout?.on('data', (chunk: Buffer) => {
      const url = chunk.toString().match(/on (http:\/\/\S+\?token=\S+)/)?.[1]
      if (url) resolve({ kernel, url })
    })
    kernel.once('exit', (code) => reject(new Error(`the kernel exited with ${code}`)))
  })
}

/** The name the browser reaches the kernel by over the network: not a loopback name, so plain HTTP to it is not secure. */
const NETWORK_NAME = 'picreation.test'

/**
 * The kernel on its own and a browser at the address it printed; the browser is Chrome, which CI runners have. Over the
 * network, the kernel serves every address and the browser reaches it by a name it resolves to this machine, as a phone
 * on the same Wi-Fi would by the computer's address: plain HTTP to such an origin gets no clipboard.
 */
async function open({ overNetwork = false } = {}): Promise<{ page: Page; close(): Promise<void> }> {
  const { kernel, url } = await startKernel(newHome(), overNetwork ? ['--host', '0.0.0.0'] : [])
  const browser = await chromium.launch({
    channel: 'chrome',
    args: overNetwork ? [`--host-resolver-rules=MAP ${NETWORK_NAME} 127.0.0.1`] : [],
  })
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
  const address = new URL(url)
  if (overNetwork) address.hostname = NETWORK_NAME
  await page.goto(address.href)
  return {
    page,
    close: async () => {
      await browser.close()
      const exited = new Promise((resolve) => kernel.once('exit', resolve))
      kernel.kill('SIGTERM')
      await exited
    },
  }
}

test('in a browser, the page the kernel serves makes a picture where the user double-clicks and shows it', async () => {
  const { page, close } = await open()
  try {
    await makePicture(page, [0.5, 0.5], '雾中灯塔')
    const picture = node(page, '雾中灯塔').locator('img[alt="雾中灯塔"]')
    await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBeGreaterThan(0)
  } finally {
    await close()
  }
})

test('in a browser, opening a project picks its folder in the file browser, which Escape closes', async () => {
  const { page, close } = await open()
  try {
    await page.locator('.canvas').waitFor()
    await page.getByRole('button', { name: '菜单' }).click()
    await page.getByRole('button', { name: '项目', exact: true }).click()
    await page.getByRole('button', { name: '打开项目…' }).click()
    const files = page.getByRole('dialog', { name: '打开项目' })
    await expect(files.getByRole('option', { name: /未命名项目/ })).toBeVisible()
    await expect(page.getByRole('button', { name: '在文件夹中显示' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(files).toHaveCount(0)
  } finally {
    await close()
  }
})

test('in a browser, a share link opens the shared pictures, and a viewer’s like stays with the share', async () => {
  const { page, close } = await open()
  try {
    await makePicture(page, [0.3, 0.4], '雾中灯塔')
    await makePicture(page, [0.7, 0.4], '海边的小屋')
    await expect(node(page, '海边的小屋')).toBeVisible()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+a')
    await page.getByRole('button', { name: '交付', exact: true }).click()
    await page.getByRole('menuitem', { name: '分享' }).click()
    await page.getByRole('button', { name: '创建链接' }).click()
    const link = await page.getByRole('textbox', { name: '分享链接' }).inputValue()

    // Another browser, without the owner's cookie: the link alone opens it.
    const viewer = await page.context().browser()!.newPage()
    await viewer.goto(link)
    const tile = viewer.getByRole('figure').filter({ hasText: '雾中灯塔' })
    await expect(viewer.getByRole('figure')).toHaveCount(2)
    await tile.getByRole('button', { name: '喜欢' }).click()
    await expect(tile.getByRole('button', { name: '取消喜欢' })).toHaveText('1')
    await viewer.reload()
    await expect(viewer.getByRole('figure').filter({ hasText: '雾中灯塔' }).getByRole('button', { name: '取消喜欢' })).toHaveText('1')
  } finally {
    await close()
  }
})

test('on a plain-HTTP network address, copying a share link selects it for copying by hand', async () => {
  const { page, close } = await open({ overNetwork: true })
  try {
    expect(await page.evaluate(() => isSecureContext)).toBe(false)
    await makePicture(page, [0.3, 0.4], '雾中灯塔')
    await makePicture(page, [0.7, 0.4], '海边的小屋')
    await expect(node(page, '海边的小屋')).toBeVisible()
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

test('on a plain-HTTP network address, copying the log by hand copies every line, labelled, whatever the filter', async () => {
  const { page, close } = await open({ overNetwork: true })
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
