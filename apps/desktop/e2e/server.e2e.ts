import { fork, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, type Page } from '@playwright/test'
import { emptyCut } from '@picreation/kernel/shared/timeline'
import { catalogIn, newHome, startKernel, test } from './app'

// The browser is Chrome, launched once for the file by Playwright's worker-scoped `browser` (see browser.e2e.ts). The
// gateway's pages are posted by the browser itself here: a test that sends the form with a hand-made `Origin` never sees
// what a page's referrer policy makes the browser send.
test.use({ channel: 'chrome' })

const cli = fileURLToPath(new URL('../../../packages/kernel/dist/cli.js', import.meta.url))
/** The app's own page, for a server whose projects are opened: without it a project's address answers with an error. */
const WEB = ['--web', fileURLToPath(new URL('../out/renderer', import.meta.url))]
/** A person's home: the gateway sends a signed-in browser on to their project's page. */
const HOME = /\/p\/[0-9a-f]{16}\/$/

/**
 * A server's gateway of the built kernel over plain HTTP, on a port of its own, and the owner's invite it prints on its
 * first start. It leads a process group of its own off Windows, so its worker ends with it even when a test that times
 * out never stops it; its project kernels lead groups of their own, and stop as it goes.
 */
function startServer(args: string[] = []): Promise<{
  url: string
  link: string
  code: string
  home: string
  /** Stops it with Ctrl+C, which a terminal gives its whole process group, or kills the gateway alone. */
  stop(signal?: 'SIGINT' | 'SIGKILL'): Promise<void>
}> {
  const home = newHome()
  const gateway: ChildProcess = spawn(
    process.execPath,
    [
      cli,
      ...['serve', '--root', home, '--port', '0', '--tls', 'none', '--name', '测试服务器', '--owner-name', '阿明'],
      ...['--plugin-catalog', catalogIn(home)],
      ...args,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'], detached: process.platform !== 'win32' },
  )
  const orphan = () => (process.platform === 'win32' ? gateway.kill('SIGKILL') : process.kill(-gateway.pid!, 'SIGKILL'))
  process.once('exit', orphan)
  gateway.once('exit', () => process.off('exit', orphan))
  const stop = async (signal: 'SIGINT' | 'SIGKILL' = 'SIGINT') => {
    if (gateway.exitCode !== null || gateway.signalCode !== null) return
    const exited = new Promise((resolve) => gateway.once('exit', resolve))
    if (signal === 'SIGKILL' || process.platform === 'win32') gateway.kill(signal)
    else process.kill(-gateway.pid!, signal)
    await exited
  }
  let printed = ''
  return new Promise((resolve, reject) => {
    gateway.stdout?.on('data', (chunk: Buffer) => {
      printed += chunk.toString()
      const url = / on (http:\/\/\S+\/)/.exec(printed)?.[1]
      const link = /链接\s+(\S+)/.exec(printed)?.[1]
      const code = /邀请码\s+(\d{6})/.exec(printed)?.[1]
      if (url && link && code) resolve({ url, link, code, home, stop })
    })
    gateway.once('exit', (code) => reject(new Error(`the gateway exited with ${code}`)))
  })
}

/** Signs a device in with the owner's invite as the desktop app does, which names its client; gives its cookie. */
async function signIn({ link, code }: { link: string; code: string }): Promise<string> {
  const redeemed = await fetch(link, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-picreation-client': 'e2e' },
    body: JSON.stringify({ code, name: '书房的电脑' }),
  })
  return `picreation=${((await redeemed.json()) as { token: string }).token}`
}

/** Types `code` into a code page's six boxes and `name` as the device's, and presses `button`. */
async function typeCode(page: Page, code: string, name: string, button: string) {
  for (const [i, digit] of [...code].entries()) await page.getByLabel(`第 ${i + 1} 位`).fill(digit)
  await page.getByLabel('设备名称').fill(name)
  await page.getByRole('button', { name: button }).click()
}

/** That the browser of `page` holds the cookie a device is signed in with, out of its pages' reach. */
async function expectSignedIn(page: Page) {
  const cookie = (await page.context().cookies()).find((c) => c.name === 'picreation')
  expect(cookie).toMatchObject({ httpOnly: true, value: expect.stringMatching(/^pd_/) as unknown })
}

/** Calls gateway call `name` as the signed-in device holding `cookie`, as its app's pages do. */
async function callGateway(url: string, cookie: string, name: string, ...args: unknown[]): Promise<unknown> {
  const answer = await fetch(new URL(`/gateway/rpc/${name}`, url), {
    method: 'POST',
    headers: { cookie, 'x-picreation-client': 'e2e' },
    body: JSON.stringify(args),
  })
  if (!answer.ok) throw new Error(await answer.text())
  return answer.json()
}

/** The id of the next device asking to join the account of the device holding `cookie`, from the gateway's events. */
async function nextJoin(url: string, cookie: string): Promise<() => Promise<string>> {
  const reader = (await fetch(new URL('/gateway/events', url), { headers: { cookie } })).body!.getReader()
  return async () => {
    let text = ''
    for (;;) {
      const found = /event: join\ndata: (.*)\n\n/.exec(text)
      if (found) {
        await reader.cancel()
        return (JSON.parse(found[1]!) as { id: string }).id
      }
      const { value, done } = await reader.read()
      if (done) throw new Error('the stream ended')
      text += new TextDecoder().decode(value)
    }
  }
}

test("a browser joins a server named on its invite's form and lands on its person's home, signed in", async ({ browser }) => {
  const server = await startServer()
  try {
    const context = await browser.newContext()
    const page = await context.newPage()
    await page.goto(server.link)
    await expect(page.getByRole('heading', { name: '加入「测试服务器」' })).toBeVisible()
    await typeCode(page, server.code, '书房的电脑', '加入')
    await expect(page).toHaveURL(HOME)
    await expectSignedIn(page)
    await context.close()
  } finally {
    await server.stop()
  }
})

test('a browser joins an account with a code from a signed-in device once that device approves it', async ({ browser }) => {
  const server = await startServer()
  try {
    const cookie = await signIn(server)
    const joined = await nextJoin(server.url, cookie)
    const { code } = (await callGateway(server.url, cookie, 'devices.pairStart')) as { code: string }

    const context = await browser.newContext()
    const page = await context.newPage()
    await page.goto(new URL('/join', server.url).href)
    await typeCode(page, code, '平板', '请求加入')
    await expect(page.getByRole('heading', { name: '等待批准' })).toBeVisible()
    await callGateway(server.url, cookie, 'devices.approve', await joined())
    // The waiting page asks again every 2 s, and is then the person's home.
    await expect(page).toHaveURL(HOME)
    await expectSignedIn(page)
    await context.close()
  } finally {
    await server.stop()
  }
})

test('the name of the server in the header leaves the episode beside it its room in a narrow window', async ({ browser }) => {
  const server = await startServer(WEB)
  try {
    const context = await browser.newContext({ viewport: { width: 1024, height: 720 } })
    const page = await context.newPage()
    await page.goto(server.link)
    await typeCode(page, server.code, '书房的电脑', '加入')
    await expect(page).toHaveURL(HOME)
    await page.locator('button.header-project').click()
    await page.getByRole('button', { name: '新建剧集', exact: true }).click()
    await page.getByLabel('剧集名称').fill('第二集 灯塔亮起的那个夜晚')
    await page.getByRole('button', { name: '创建', exact: true }).click()
    await page.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '剧本', exact: true }).click()
    await expect(page.getByRole('main', { name: '剧本', exact: true })).toBeVisible()
    const chip = (await page.locator('.server-chip .ui-chip').boundingBox())!
    const episode = (await page.locator('.header-episode').boundingBox())!
    expect(episode.x + episode.width).toBeLessThanOrEqual(chip.x)
    await expect(page.locator('button.header-project > span')).toBeVisible()
    await expect(page.getByRole('button', { name: '撤销', exact: true })).toBeVisible()
    await context.close()
  } finally {
    await server.stop()
  }
})

for (const [ended, signal] of [
  ['is stopped with Ctrl+C', 'SIGINT'],
  ['is killed', 'SIGKILL'],
] as const)
  test(`a project's kernel stops in order when its server ${ended}`, async () => {
    const server = await startServer()
    try {
      const headers = { cookie: await signIn(server), 'x-picreation-client': 'e2e' }
      const project = (await fetch(server.url, { headers, redirect: 'manual' })).headers.get('location')!
      // Opening the project's page starts its kernel.
      await fetch(new URL(project, server.url), { headers: { ...headers, accept: 'text/html' } })
      const session = () => fetch(new URL(`${project}rpc/session`, server.url), { method: 'POST', headers, body: '[]' })
      await expect.poll(async () => (await session()).status, { timeout: 15_000 }).toBe(200)
      // It holds its folder until it has stopped after its last save, and one that was killed never lets go of it.
      const lock = join(server.home, 'kernels', /[0-9a-f]{16}/.exec(project)![0], '.lock')
      expect(existsSync(lock)).toBe(true)
      await server.stop(signal)
      await expect.poll(() => existsSync(lock)).toBe(false)
    } finally {
      await server.stop()
    }
  })

test('a kernel exports no film while the disk has less free than its command line names', async () => {
  const { kernel, url } = await startKernel(newHome(), ['--disk-floor', String(2 ** 60)])
  try {
    const { origin, searchParams } = new URL(url)
    // Nothing of this film is saved, which would be the reason if the disk had the room.
    const output = { documentId: 'none', episodeId: 'none', cut: emptyCut('none'), format: 'webm', captions: 'none', mark: false }
    const answer = await fetch(`${origin}/rpc/exportFilm`, {
      method: 'POST',
      headers: { authorization: `Bearer ${searchParams.get('token')}` },
      body: JSON.stringify([output]),
    })
    expect(await answer.json()).toMatchObject({ error: '服务器磁盘空间不足，请所有者腾出空间' })
  } finally {
    const exited = new Promise((resolve) => kernel.once('exit', resolve))
    kernel.kill('SIGTERM')
    await exited
  }
})

test('a kernel stops when what started it died before it listened', async () => {
  const home = newHome()
  const args = ['--data', join(home, 'user-data'), '--projects', join(home, 'projects'), '--plugin-catalog', catalogIn(home)]
  const kernel = fork(cli, [...args, '--port', '0'], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  kernel.disconnect()
  try {
    await expect.poll(() => kernel.exitCode ?? kernel.signalCode, { timeout: 15_000 }).not.toBeNull()
    // It kills itself once it has stopped, so what tells is its folder, which one that failed never lets go of.
    expect(readdirSync(join(home, 'user-data'))).not.toContain('.lock')
  } finally {
    kernel.kill('SIGKILL')
  }
})
