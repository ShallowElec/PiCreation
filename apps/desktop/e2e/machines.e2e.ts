import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, symlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, type Page } from '@playwright/test'
import { launch, newHome, test } from './app'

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
 * runs need no GPU; resolves once it listens.
 */
function startWorker(data: string, plugins: string, port: number): Promise<ChildProcess> {
  const worker = spawn(
    process.execPath,
    [
      join(workspace, 'packages/kernel/dist/cli.js'),
      ...['--worker', '--data', data, '--port', String(port), '--plugins', plugins, '--fake-backend'],
    ],
    { env: { ...process.env, PICREATION_TOKEN: TOKEN, PICREATION_MOCK_STEP_MS: '0' }, stdio: ['ignore', 'pipe', 'inherit'] },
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

/** Turns remote machines on in 设置, as a person does, and goes back to the canvas. */
async function turnOnMachines(window: Page) {
  await window.getByRole('button', { name: '菜单' }).click()
  await window.locator('.unfold').getByRole('button', { name: '设置', exact: true }).click()
  const toggle = window.getByRole('switch', { name: '远程机器（试用）' })
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', 'true')
  await window.keyboard.press('Escape')
}

/** Opens 引擎与平台 from the ✦ row, which stays unfolded after coming back from a place, and returns the place. */
async function engines(window: Page) {
  const menu = window.getByRole('button', { name: '菜单' })
  if ((await menu.getAttribute('aria-expanded')) !== 'true') await menu.click()
  await window.locator('.unfold').getByRole('button', { name: '引擎与平台', exact: true }).click()
  return window.getByRole('region', { name: '引擎与平台' })
}

test('a machine added with remote machines on shows connected with its engine, lost while its worker is away, and connected again', async () => {
  const home = newHome()
  const plugins = join(home, 'worker-plugins')
  mkdirSync(plugins)
  symlinkSync(join(workspace, 'plugins/fake-backend'), join(plugins, 'fake-backend'))
  const port = await freePort()
  let worker = await startWorker(join(home, 'worker'), plugins, port)
  const app = await launch(home)
  try {
    const window = await app.firstWindow()
    await turnOnMachines(window)
    const place = await engines(window)
    await expect(place.getByRole('button', { name: '添加机器' })).toBeVisible()
    // The test reaches its worker directly, as a tunnel the person keeps open would; adding over SSH needs a real host.
    const added = await window.evaluate(async (url) => {
      const machine = { name: '测试机', transport: { kind: 'direct', url, token: 'machines-e2e-token' }, billed: false }
      const res = await fetch('/rpc/machinesAdd', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([machine]),
      })
      return res.ok
    }, `http://127.0.0.1:${port}`)
    expect(added).toBe(true)

    const card = place.locator('.machine-card', { hasText: '测试机' })
    await expect(card.locator('.ui-status')).toHaveText('已连接')
    await expect(card.locator('.ui-chip', { hasText: '演示后端' })).toBeVisible()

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

test('adding a machine reads a pasted ssh command into its host, port and user', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await turnOnMachines(window)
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
