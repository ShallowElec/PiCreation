import { spawnSync } from 'node:child_process'
import { createServer, type AddressInfo } from 'node:net'
import { isAbsolute } from 'node:path'
import { expect, type Browser, type ElectronApplication, type Page } from '@playwright/test'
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
  const card = window.getByRole('region', { name: '设置' })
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

/** Opens 插件 › 外部 Agent in the app's window. */
async function openExternalAgents(window: Page) {
  await window.getByRole('button', { name: '菜单' }).click()
  await window.locator('.unfold').getByRole('button', { name: '插件', exact: true }).click()
  const card = window.getByRole('region', { name: '插件' })
  await card.locator('nav').getByRole('button', { name: '外部 Agent', exact: true }).click()
  return card
}

type StdioConfig = { command: string; args: string[]; env: Record<string, string> }

/** Runs a stdio config's command, as a client would, with one `initialize` line; the line it answers. */
function initializeOverStdio({ command, args, env }: StdioConfig) {
  const initialize = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } },
  }
  const ran = spawnSync(command, args, {
    input: `${JSON.stringify(initialize)}\n`,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    // The proxy exits once its input ends; one that does not fails here rather than holding the worker.
    timeout: 20_000,
  })
  return JSON.parse(ran.stdout.split('\n')[0] ?? '') as { result?: unknown; error?: { message: string } }
}

test('an agent token made in 外部 Agent is shown once with a stdio config that reaches the kernel until it is revoked', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    const card = await openExternalAgents(window)
    await card.getByLabel('令牌名字').fill('测试 Agent')

    await answerDialogs(app, 1)
    await card.getByRole('button', { name: '创建令牌' }).click()
    await expect.poll(() => asked(app)).toBe(1)
    await expect(card.getByText('尚无令牌')).toBeVisible()

    await answerDialogs(app, 0)
    await card.getByRole('button', { name: '创建令牌' }).click()
    const stdio = card.locator('.pref', { hasText: 'stdio 配置' }).locator('.mcp-config')
    const config = (JSON.parse((await stdio.textContent()) ?? '') as { mcpServers: { picreation: StdioConfig } }).mcpServers.picreation
    expect([config.command, config.args[0], config.args[3]].every((path) => path !== undefined && isAbsolute(path))).toBe(true)
    expect(initializeOverStdio(config).result).toBeDefined()

    await card.getByRole('button', { name: '完成' }).click()
    await expect(card.locator('.mcp-config')).toHaveCount(0)
    const agent = card.locator('.library-item', { hasText: '测试 Agent' })
    await expect(agent.locator('.ui-chip', { hasText: '可以修改' })).toBeVisible()
    await agent.getByRole('button', { name: '撤销' }).click()
    await expect(agent).toHaveCount(0)
    expect(initializeOverStdio(config).error?.message).toContain('401')
  } finally {
    await app.close()
  }
})
