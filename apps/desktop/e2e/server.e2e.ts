import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, type Page } from '@playwright/test'
import { catalogIn, newHome, test } from './app'

// The browser is Chrome, launched once for the file by Playwright's worker-scoped `browser` (see browser.e2e.ts). The
// gateway's pages are posted by the browser itself here: a test that sends the form with a hand-made `Origin` never sees
// what a page's referrer policy makes the browser send.
test.use({ channel: 'chrome' })

const workspace = fileURLToPath(new URL('../../..', import.meta.url))
/** A person's home: the gateway sends a signed-in browser on to their project's page. */
const HOME = /\/p\/[0-9a-f]{16}\/$/

/**
 * A server's gateway of the built kernel over plain HTTP, on a port of its own, and the owner's invite it prints on its
 * first start. It leads a process group of its own off Windows, so the project kernels it starts end with it even when
 * a test that times out never stops it.
 */
function startServer(): Promise<{ url: string; link: string; code: string; stop(): Promise<void> }> {
  const home = newHome()
  const gateway: ChildProcess = spawn(
    process.execPath,
    [
      join(workspace, 'packages/kernel/dist/cli.js'),
      ...['serve', '--root', home, '--port', '0', '--tls', 'none', '--name', '测试服务器', '--owner-name', '阿明'],
      ...['--plugin-catalog', catalogIn(home)],
    ],
    { stdio: ['ignore', 'pipe', 'inherit'], detached: process.platform !== 'win32' },
  )
  const orphan = () => (process.platform === 'win32' ? gateway.kill('SIGKILL') : process.kill(-gateway.pid!, 'SIGKILL'))
  process.once('exit', orphan)
  gateway.once('exit', () => process.off('exit', orphan))
  const stop = async () => {
    if (gateway.exitCode !== null) return
    const exited = new Promise((resolve) => gateway.once('exit', resolve))
    gateway.kill('SIGINT')
    await exited
  }
  let printed = ''
  return new Promise((resolve, reject) => {
    gateway.stdout?.on('data', (chunk: Buffer) => {
      printed += chunk.toString()
      const url = / on (http:\/\/\S+\/)/.exec(printed)?.[1]
      const link = /链接\s+(\S+)/.exec(printed)?.[1]
      const code = /邀请码\s+(\d{6})/.exec(printed)?.[1]
      if (url && link && code) resolve({ url, link, code, stop })
    })
    gateway.once('exit', (code) => reject(new Error(`the gateway exited with ${code}`)))
  })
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
    // The device that makes the code is the desktop app's way in, which names its client and takes no page's form.
    const redeemed = await fetch(server.link, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-picreation-client': 'e2e' },
      body: JSON.stringify({ code: server.code, name: '书房的电脑' }),
    })
    const cookie = `picreation=${((await redeemed.json()) as { token: string }).token}`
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
  const server = await startServer()
  try {
    const context = await browser.newContext({ viewport: { width: 1024, height: 720 } })
    const page = await context.newPage()
    await page.goto(server.link)
    await typeCode(page, server.code, '书房的电脑', '加入')
    await expect(page).toHaveURL(HOME)
    await page.locator('button.header-project').click()
    await page.getByRole('button', { name: '新建剧集', exact: true }).click()
    await page.getByRole('button', { name: '创建', exact: true }).click()
    await page.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '剧本', exact: true }).click()
    await expect(page.getByRole('main', { name: '剧本', exact: true })).toBeVisible()
    const chip = (await page.locator('.server-chip .ui-chip').boundingBox())!
    const episode = (await page.locator('.header-episode').boundingBox())!
    expect(chip.x + chip.width).toBeLessThanOrEqual(episode.x)
    await context.close()
  } finally {
    await server.stop()
  }
})
