import { createServer, type AddressInfo } from 'node:net'
import { expect, type Browser, type ElectronApplication, type Page } from '@playwright/test'
import type { Shell } from '../src/shared/shell'
import { launch, test } from './app'

// The second device is Chrome, launched once for the file by Playwright's worker-scoped `browser` (see browser.e2e.ts).
test.use({ channel: 'chrome' })

/** A port nothing listens on, for the network listener. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer()
      .once('error', reject)
      .listen(0, '127.0.0.1', () => {
        const { port } = server.address() as AddressInfo
        server.close(() => resolve(port))
      })
  })

/** Answers every native confirmation from now on with button `response` (0 允许, 1 取消), and counts them. */
async function answerDialogs(app: ElectronApplication, response: number) {
  await app.evaluate(({ dialog }, response) => {
    const counted = globalThis as { asked?: number }
    counted.asked = 0
    dialog.showMessageBox = (() => {
      counted.asked = (counted.asked ?? 0) + 1
      return Promise.resolve({ response, checkboxChecked: false })
    }) as typeof dialog.showMessageBox
  }, response)
}

const asked = (app: ElectronApplication) => app.evaluate(() => (globalThis as { asked?: number }).asked ?? 0)

/** Opens settings › 远程访问 in the app's window. */
async function openRemote(window: Page) {
  await window.getByRole('button', { name: '菜单' }).click()
  await window.getByRole('button', { name: '设置', exact: true }).click()
  const card = window.getByRole('dialog', { name: '设置' })
  await card.locator('nav').getByRole('button', { name: '远程访问', exact: true }).click()
  return card
}

/**
 * Turns remote access on in the app's settings, cancelling the confirmation once first, makes a pairing code and types
 * it in a second browser, which lands on the canvas as the device 测试平板.
 */
async function pairSecondBrowser(app: ElectronApplication, browser: Browser) {
  const window = await app.firstWindow()
  await window.locator('.canvas').waitFor()
  const card = await openRemote(window)

  // A port of the test's own, so two workers never meet on the default one; changing it while off asks nothing.
  await answerDialogs(app, 1)
  const port = await freePort()
  await card.getByLabel('端口').fill(String(port))
  await card.getByLabel('端口').press('Enter')
  const enable = card.locator('.pref', { hasText: '允许其他设备访问' })
  await enable.getByRole('radio', { name: '开' }).click()
  await expect.poll(() => asked(app)).toBe(1)
  await expect(enable.getByRole('radio', { name: '关' })).toHaveAttribute('aria-checked', 'true')

  await answerDialogs(app, 0)
  await enable.getByRole('radio', { name: '开' }).click()
  await expect(enable.getByRole('radio', { name: '开' })).toHaveAttribute('aria-checked', 'true')
  await card.getByRole('button', { name: '生成配对码' }).click()
  const code = (await card.getByRole('status', { name: '配对码' }).textContent())?.replace(/\D/g, '') ?? ''
  expect(code).toMatch(/^\d{6}$/)

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const page = await context.newPage()
  await page.goto(`http://127.0.0.1:${port}/`)
  await expect(page.getByRole('heading', { name: '输入配对码' })).toBeVisible()
  for (const [i, digit] of [...code].entries()) await page.getByLabel(`第 ${i + 1} 位`).fill(digit)
  await page.getByLabel('设备名称').fill('测试平板')
  await page.getByRole('button', { name: '连接' }).click()
  await expect(page.locator('.canvas')).toBeVisible()
  return { card, page, context }
}

test('turning on remote access and pairing lets a second browser open the canvas', async ({ browser }) => {
  const app = await launch()
  try {
    const { card, context } = await pairSecondBrowser(app, browser)
    await expect(card.getByText('测试平板 已连接')).toBeVisible()
    await expect(card.locator('.library-item', { hasText: '测试平板' })).toContainText('可编辑')
    await context.close()
  } finally {
    await app.close()
  }
})

test('revoking a device ends its session', async ({ browser }) => {
  const app = await launch()
  try {
    const { card, page, context } = await pairSecondBrowser(app, browser)
    const device = card.locator('.library-item', { hasText: '测试平板' })
    await device.getByRole('button', { name: '撤销' }).click()
    await expect(device).toHaveCount(0)
    await expect(page.getByText('与内核的连接断开了')).toBeVisible()
    await page.reload()
    await expect(page.getByRole('heading', { name: '输入配对码' })).toBeVisible()
    await context.close()
  } finally {
    await app.close()
  }
})

test('an agent token made through the shell is listed with the devices and can be revoked', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await answerDialogs(app, 0)
    await window.evaluate(() =>
      (globalThis as unknown as { picreationShell: Shell }).picreationShell.security.createToken({
        name: '测试 Agent',
        kind: 'agent',
        scopes: ['view'],
        ttlDays: 1,
      }),
    )
    const card = await openRemote(window)
    const agent = card.locator('.library-item', { hasText: '测试 Agent' })
    await expect(agent.locator('.badge', { hasText: 'Agent' })).toBeVisible()
    await agent.getByRole('button', { name: '撤销' }).click()
    await expect(agent).toHaveCount(0)
  } finally {
    await app.close()
  }
})
