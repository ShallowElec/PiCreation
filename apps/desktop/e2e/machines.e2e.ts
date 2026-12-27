import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, symlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, type Page } from '@playwright/test'
import { draftAt, launch, newHome, test, unfoldPlaces } from './app'

const workspace = fileURLToPath(new URL('../../..', import.meta.url))
const TOKEN = 'machines-e2e-token'

/** A port nobody listens on now, which the worker is started on each time, so the app finds it again after a restart. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })
}

/**
 * A worker of the built kernel on this machine, as an SSH tunnel would reach one, with only the fake backend, whose
 * runs need no GPU and take `stepMs` a sampling step; resolves once it listens.
 */
function startWorker(data: string, plugins: string, port: number, stepMs = 0): Promise<ChildProcess> {
  const worker = spawn(
    process.execPath,
    [
      join(workspace, 'packages/kernel/dist/cli.js'),
      ...['--worker', '--data', data, '--port', String(port), '--plugins', plugins, '--fake-backend'],
    ],
    { env: { ...process.env, PICREATION_TOKEN: TOKEN, PICREATION_MOCK_STEP_MS: String(stepMs) }, stdio: ['ignore', 'pipe', 'inherit'] },
  )
  // A test that times out never reaches its `finally`; the worker still ends with the test's process.
  const orphan = () => worker.kill('SIGKILL')
  process.once('exit', orphan)
  worker.once('exit', () => process.off('exit', orphan))
  return new Promise((resolve, reject) => {
    worker.stdout?.on('data', (chunk: Buffer) => chunk.toString().includes('[kernel] PiCreation') && resolve(worker))
    worker.once('exit', (code) => reject(new Error(`the worker exited with ${code}`)))
  })
}

/** Ends a worker as a stop does, so its lock is free for the next one on the same folder. */
async function stopWorker(worker: ChildProcess) {
  if (worker.exitCode !== null) return
  const exited = new Promise((resolve) => worker.once('exit', resolve))
  worker.kill('SIGINT')
  await exited
}

/** A worker's folder of plugins in `home`, with only the fake backend. */
function workerPlugins(home: string): string {
  const plugins = join(home, 'worker-plugins')
  mkdirSync(plugins)
  symlinkSync(join(workspace, 'plugins/fake-backend'), join(plugins, 'fake-backend'))
  return plugins
}

/**
 * Adds the worker on `port` as machine 测试机 and answers its id. The test reaches its worker directly, as a tunnel the
 * person keeps open would; adding over SSH needs a real host.
 */
function addMachine(window: Page, port: number, rate?: { amount: number; currency: string }): Promise<string> {
  return window.evaluate(
    async ({ url, rate }) => {
      const transport = { kind: 'direct', url, token: 'machines-e2e-token' }
      const machine = { name: '测试机', transport, billed: rate !== undefined, ...(rate ? { rate } : {}) }
      const res = await fetch('/rpc/machinesAdd', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([machine]),
      })
      if (!res.ok) throw new Error(await res.text())
      return ((await res.json()) as { id: string }).id
    },
    { url: `http://127.0.0.1:${port}`, rate },
  )
}

/** Opens 引擎与平台 from the ✦ row, which stays unfolded after coming back from a place, and returns the place. */
async function engines(window: Page) {
  if ((await window.getByRole('button', { name: '页面' }).getAttribute('aria-expanded')) !== 'true') await unfoldPlaces(window)
  await window
    .locator('.unfold')
    .getByRole('button', { name: /^引擎与平台/ })
    .click()
  return window.getByRole('region', { name: '引擎与平台' })
}

test('a machine added with remote machines on shows connected with its engine, lost while its worker is away, and connected again', async () => {
  const home = newHome()
  const plugins = workerPlugins(home)
  const port = await freePort()
  let worker = await startWorker(join(home, 'worker'), plugins, port)
  const app = await launch(home)
  try {
    const window = await app.firstWindow()
    const place = await engines(window)
    await expect(place.getByRole('button', { name: '添加机器' })).toBeVisible()
    await addMachine(window, port)

    const card = place.locator('.machine-card', { hasText: '测试机' })
    await expect(card.locator('.ui-status')).toHaveText('已连接')
    await expect(card.locator('.ui-chip', { hasText: '演示引擎' })).toBeVisible()

    await stopWorker(worker)
    await expect(card.locator('.ui-status')).toContainText('连接中断')
    worker = await startWorker(join(home, 'worker'), plugins, port)
    // The app tries again after 1, 2, then 4 s; the worker is back before the third try.
    await expect(card.locator('.ui-status')).toHaveText('已连接', { timeout: 15_000 })
  } finally {
    await app.close()
    await stopWorker(worker)
  }
})

test('an offline machine still bills until its owner confirms the external stop, including across a restart', async () => {
  const home = newHome()
  const port = await freePort()
  const worker = await startWorker(join(home, 'worker'), workerPlugins(home), port)
  let app = await launch(home)
  try {
    const window = await app.firstWindow()
    const place = await engines(window)
    await addMachine(window, port, { amount: 2, currency: 'CNY' })
    const card = place.locator('.machine-card', { hasText: '测试机' })
    await expect(card).toContainText('计费中')
    const confirm = card.getByRole('button', { name: '已在平台停机/释放' })
    await expect(confirm).toHaveCount(0)
    await card.getByRole('button', { name: '断开', exact: true }).click()
    await confirm.click()
    await expect(card).toContainText('不会操作云平台')
    await card.getByRole('button', { name: '确认结束本地计时' }).click()
    await expect(confirm).toHaveCount(0)
    await expect(window.locator('.billing-pill', { hasText: '测试机' })).toHaveCount(0)
    await app.close()
    // Leave the test worker reachable: any unwanted reconnect would start billing again.
    app = await launch(home)
    const reopened = await engines(await app.firstWindow())
    const saved = reopened.locator('.machine-card', { hasText: '测试机' })
    await expect(saved.locator('.ui-status')).toHaveText('已断开')
    await expect(saved).not.toContainText('计费中')
  } finally {
    await app.close()
    await stopWorker(worker)
  }
})

test('adding a machine reads a pasted ssh command into its host, port and user', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const place = await engines(window)
    await place.getByRole('button', { name: '添加机器' }).click()
    const adding = window.getByRole('region', { name: '添加机器' })
    // Nothing listens on port 9 here, so reading the host keys fails at once without leaving this machine.
    await adding.getByPlaceholder('ssh -p 10309 root@主机').fill('ssh -p 9 root@127.0.0.1')
    await expect(adding.locator('.add-field', { hasText: '主机' })).toContainText('127.0.0.1')
    await expect(adding.locator('.add-field', { hasText: '端口' })).toContainText('9')
    await expect(adding.locator('.add-field', { hasText: '用户' })).toContainText('root')
    await adding.getByPlaceholder('ssh -p 10309 root@主机').fill('scp root@127.0.0.1')
    await expect(adding.getByText('粘贴的应该是一条 ssh 命令')).toBeVisible()
    await expect(adding.locator('.add-field')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a machine’s place in 运行于 connects inline and runs there, and a run whose connection drops says it goes on there', async () => {
  const home = newHome()
  const port = await freePort()
  // Slow enough steps that the run is still going when its worker goes away.
  const worker = await startWorker(join(home, 'worker'), workerPlugins(home), port, 500)
  const app = await launch(home)
  try {
    const window = await app.firstWindow()
    // The machine is added from the page, which must have loaded first.
    await window.locator('.canvas').waitFor()
    const machine = await addMachine(window, port)
    await draftAt(window, [0.5, 0.4])
    const card = window.locator('.draft-card')
    // The 运行于 chip, beside 模型.
    const where = card.locator('.card2d-shared .chip').last()
    await where.click()
    const remote = window.locator('.place-row', { hasText: '测试机' })
    const pick = remote.getByRole('menuitemradio', { name: '演示引擎（测试机）' })
    await expect(pick).toBeEnabled({ timeout: 15_000 })

    await window.evaluate(async (id) => {
      const res = await fetch('/rpc/machinesDisconnect', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([id]),
      })
      if (!res.ok) throw new Error(await res.text())
    }, machine)
    await expect(pick).toBeDisabled()
    await expect(remote).toContainText('已断开')
    await remote.getByRole('button', { name: '连接', exact: true }).click()
    await expect(pick).toBeEnabled({ timeout: 15_000 })
    await pick.click()
    await expect(where).toHaveText('演示引擎（测试机）')

    await card.locator('.card2d-field').click()
    await window.keyboard.type('灯塔')
    await window.keyboard.press('Enter')
    // Progress only the worker gives: the job is on the machine, which is what this test is about.
    await expect(window.locator('.run-status', { hasText: /\b[1-9]\d?%/ }).first()).toBeVisible({ timeout: 15_000 })
    await stopWorker(worker)
    const away = window.locator('.run-away').first()
    await expect(away).toContainText('远程生成中（已断开）')
    await expect(away).toContainText('测试机')
    await expect(away).toContainText('已重试')
  } finally {
    await app.close()
    await stopWorker(worker)
  }
})

test('a machine paid for by the time shows a pill in the header with its cost and idle countdown, kept on from there, leading to its card on a page the row does not cover', async () => {
  const home = newHome()
  const port = await freePort()
  const worker = await startWorker(join(home, 'worker'), workerPlugins(home), port)
  const app = await launch(home)
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    const machine = await addMachine(window, port, { amount: 6, currency: 'CNY' })
    // With idle shutdown on the pill counts down, and quitting the app asks nothing: the worker shuts the machine down.
    await window.evaluate(async (id) => {
      const res = await fetch('/rpc/machineSettings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([id, { idleShutdown: true, idleMinutes: 15 }]),
      })
      if (!res.ok) throw new Error(await res.text())
    }, machine)

    const pill = window.locator('.billing-pill', { hasText: '测试机' })
    await expect(pill).toContainText('¥0.')
    await expect(pill).toContainText('15 分钟')
    // The app's smallest window has room for it too.
    const size = (width: number, height: number) =>
      app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]?.setContentSize(w, h), [width, height] as const)
    await size(1024, 640)
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(1024)
    await pill.getByRole('button', { name: '保持开机 +15 分钟' }).click()
    await expect(pill).toContainText('30 分钟')
    await size(1440, 900)
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(1440)

    await pill.locator('.billing-pill-main').click()
    const place = window.getByRole('region', { name: '引擎与平台' })
    const card = place.locator('.machine-card', { hasText: '测试机' })
    await expect(card).toBeInViewport()
    await expect(card).toContainText('计费中')
    // There the pill stands beside the star, which it is taller than, and the page still ends as far above the row as
    // above the star alone, so the row covers none of it.
    await expect.poll(async () => (await place.boundingBox())?.x).toBe(0)
    const [row, page] = [(await window.locator('.corner').boundingBox())!, (await place.boundingBox())!]
    expect(row.height).toBeGreaterThan(44)
    expect(row.y - (page.y + page.height)).toBeGreaterThanOrEqual(20)
  } finally {
    await app.close()
    await stopWorker(worker)
  }
})
