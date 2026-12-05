import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { takeLock } from '../lock'
import { OWNER_INVITE, startGateway, type Gateway } from './serve'

/** Answers as a project kernel would, echoing each request (see the file). */
const KERNEL = fileURLToPath(new URL('../../test/fake-kernel.mjs', import.meta.url))
const MINUTE = 60_000

let root = ''
let printed: string[] = []
/** How far the gateway's clock is moved ahead of the real one. */
let ahead = 0
const running: Gateway[] = []
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'picreation-gateway-'))
  printed = []
  ahead = 0
})
afterEach(async () => {
  for (const gateway of running.splice(0)) await gateway.close()
  vi.useRealTimers()
  await rm(root, { recursive: true, force: true })
})

async function start({ newOwnerInvite = false, maxProjects = 8 } = {}): Promise<Gateway> {
  const gateway = await startGateway({
    root,
    host: '127.0.0.1',
    port: 0,
    name: '测试服务器',
    ownerName: '阿明',
    newOwnerInvite,
    kernel: KERNEL,
    maxProjects,
    idleProjectMinutes: 15,
    now: () => Date.now() + ahead,
    print: (line) => printed.push(line),
    log: () => undefined,
  })
  running.push(gateway)
  return gateway
}

async function stop(gateway: Gateway): Promise<void> {
  running.splice(running.indexOf(gateway), 1)
  await gateway.close()
}

/** The owner's invite as `owner-invite.txt` gives it: the link and the code. */
async function ownerInvite(): Promise<{ link: string; code: string }> {
  const text = await readFile(join(root, OWNER_INVITE), 'utf8')
  return { link: /链接\s+(\S+)/.exec(text)![1]!, code: /验证码\s+(\d{6})/.exec(text)![1]! }
}

/** Posts the invite page's form, as a browser on the gateway's page does. */
const redeem = (link: string, code: string, headers: Record<string, string> = { origin: new URL(link).origin }) =>
  fetch(link, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html', ...headers },
    body: new URLSearchParams([...[...code].map((digit) => ['code', digit]), ['name', '书房的电脑']]),
  })

const accounts = async () => (JSON.parse(await readFile(join(root, 'accounts.json'), 'utf8')) as { accounts: unknown[] }).accounts

describe('the gateway', () => {
  it('answers /hello without a device', async () => {
    const { url } = await start()
    expect(await (await fetch(new URL('hello', url))).json()).toMatchObject({ server: true, name: '测试服务器' })
  })

  it('makes the owner and an invite on its first start, and neither when started again', async () => {
    await stop(await start())
    const first = await readFile(join(root, OWNER_INVITE), 'utf8')
    expect(printed.join('\n')).toContain((await ownerInvite()).code)
    printed = []
    await start()
    expect(await readFile(join(root, OWNER_INVITE), 'utf8')).toBe(first)
    expect(printed.join('\n')).not.toContain('验证码')
    expect(await accounts()).toHaveLength(1)
  })

  it("lets the owner's invite in once, with the cookie that signs the device in", async () => {
    const { url } = await start()
    const { link, code } = await ownerInvite()
    const answer = await redeem(link, code)
    expect(answer.status).toBe(303)
    const cookie = answer.headers.get('set-cookie')!
    expect(cookie).toMatch(/^picreation=pd_[^;]+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=34560000$/)
    const home = await fetch(url, { headers: { cookie: cookie.split(';')[0]!, accept: 'text/html' }, redirect: 'manual' })
    expect(home.headers.get('location')).toMatch(/^\/p\/[0-9a-f]{16}\/$/)
    expect((await redeem(link, code)).status).toBe(404)
  })

  it('voids an invite at the fifth wrong code', async () => {
    await start()
    const { link, code } = await ownerInvite()
    const wrong = code === '000000' ? '111111' : '000000'
    const statuses = []
    for (let i = 0; i < 5; i++) statuses.push((await redeem(link, wrong)).status)
    expect(statuses).toEqual([400, 400, 400, 400, 404])
    expect((await redeem(link, code)).status).toBe(404)
  })

  it('voids the earlier owner invite when started with --new-owner-invite', async () => {
    await stop(await start())
    const earlier = await ownerInvite()
    const { url } = await start({ newOwnerInvite: true })
    const fresh = await ownerInvite()
    // The earlier gateway listened on another port.
    const earlierLink = new URL(new URL(earlier.link).pathname, url).href
    expect(earlierLink).not.toBe(fresh.link)
    expect((await redeem(earlierLink, earlier.code)).status).toBe(404)
    expect((await redeem(fresh.link, fresh.code)).status).toBe(303)
  })

  it('gives a program its token as JSON, and keeps only its hash', async () => {
    const { url } = await start()
    const { link, code } = await ownerInvite()
    const answer = await fetch(link, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-picreation-client': 'desktop' },
      body: JSON.stringify({ code, name: '笔记本', kind: 'desktop' }),
    })
    const { token, account } = (await answer.json()) as { token: string; account: { name: string; role: string } }
    expect(account).toMatchObject({ name: '阿明', role: 'owner' })
    expect((await fetch(url, { headers: { authorization: `Bearer ${token}` }, redirect: 'manual' })).status).toBe(302)
    const kept = await readFile(join(root, 'devices.json'), 'utf8')
    expect(kept).toContain('"kind": "desktop"')
    expect(kept).not.toContain(token.split('_')[2])
  })

  it.each([
    ['no origin', {}],
    ['another site', { origin: 'https://example.com' }],
  ])('refuses a POST with %s and no client header', async (_, headers: Record<string, string>) => {
    await start()
    const { link, code } = await ownerInvite()
    expect((await redeem(link, code, headers)).status).toBe(403)
    expect((await redeem(link, code, { 'x-picreation-client': 'tab' })).status).toBe(303)
  })

  it('lets an address try 10 codes a minute', async () => {
    const { url } = await start()
    const unknown = new URL(`i/${'0'.repeat(32)}`, url).href
    const statuses = []
    for (let i = 0; i < 11; i++) statuses.push((await redeem(unknown, '123456')).status)
    expect(statuses).toEqual([...Array<number>(10).fill(404), 429])
  })

  it('never makes an account for a browser at / without a device', async () => {
    const { url } = await start()
    for (const cookie of ['', 'picreation=pd_0123456789abcdef_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'])
      expect((await fetch(url, { headers: { cookie, accept: 'text/html' } })).status).toBe(401)
    expect(await accounts()).toHaveLength(1)
  })
})

/**
 * The owner signed in on a gateway whose index holds `count` projects of theirs, then one at each folder `also` gives,
 * from their own folder; gives its address, the cookie and their ids.
 */
async function serverWith(count: number, maxProjects = 8, also: string[] = []): Promise<{ url: string; cookie: string; ids: string[] }> {
  await stop(await start())
  // A gateway started anew serves the invite at the link written for the one before, on another port.
  const { link, code } = await ownerInvite()
  const first = await start({ maxProjects })
  const cookie = (await redeem(new URL(new URL(link).pathname, first.url).href, code)).headers.get('set-cookie')!.split(';')[0]!
  const owner = ((await accounts()) as { id: string }[])[0]!.id
  await stop(first)
  const ids = Array.from({ length: count + also.length }, (_, i) => `${i + 1}`.padStart(16, '0'))
  const projects = ids.map((id, i) => {
    const folder = i < count ? `people/${owner}/projects/项目${id}` : join('people', owner, also[i - count]!)
    return { id, name: `项目${id}`, owner, folder, members: [] }
  })
  await writeFile(join(root, 'projects.json'), JSON.stringify({ projects }))
  await Promise.all(projects.map(({ folder }) => mkdir(join(root, folder), { recursive: true })))
  return { url: (await start({ maxProjects })).url, cookie, ids }
}

const get = (url: string, path: string, cookie: string, headers: Record<string, string> = {}) =>
  fetch(new URL(path, url), { headers: { cookie, ...headers }, redirect: 'manual' })

/** What the kernel of a project heard of a request, once it is ready to answer. */
const echoed = (url: string, path: string, cookie: string, headers: Record<string, string> = {}) =>
  vi.waitFor(
    async () => {
      const answer = await get(url, path, cookie, headers)
      if (answer.status !== 200) throw new Error(`${answer.status} ${await answer.text()}`)
      return { answer, heard: (await answer.json()) as { project: string; data: string; url: string; headers: Record<string, string> } }
    },
    { timeout: 4_000, interval: 50 },
  )

/** A browser opening project `id`'s page, which starts its kernel; resolves once the kernel answers. */
const PAGE = { accept: 'text/html' }
const opened = (url: string, id: string, cookie: string) => echoed(url, `/p/${id}/`, cookie, PAGE)

const shutDown = (id: string) => existsSync(join(root, 'kernels', id, 'shut-down'))

describe("the gateway's projects", () => {
  it("makes the owner's first project on their first visit, and sends them to it each time", async () => {
    const { url } = await start()
    const { link, code } = await ownerInvite()
    const cookie = (await redeem(link, code)).headers.get('set-cookie')!.split(';')[0]!
    const homes = [await get(url, '/', cookie), await get(url, '/', cookie)].map((answer) => answer.headers.get('location'))
    const { projects } = JSON.parse(await readFile(join(root, 'projects.json'), 'utf8')) as { projects: { id: string; folder: string }[] }
    expect(projects).toHaveLength(1)
    expect(homes).toEqual([`/p/${projects[0]!.id}/`, `/p/${projects[0]!.id}/`])
    expect(existsSync(join(root, projects[0]!.folder))).toBe(true)
  })

  it('runs a kernel for each project, which the tabs of that project reach', async () => {
    const { url, cookie, ids } = await serverWith(2)
    const owner = ((await accounts()) as { id: string }[])[0]!.id
    for (const id of ids) {
      await opened(url, id, cookie)
      const { heard } = await echoed(url, `/p/${id}/rpc/session`, cookie)
      expect(heard).toMatchObject({
        url: `/p/${id}/rpc/session`,
        project: join(root, 'people', owner, 'projects', `项目${id}`),
        data: join(root, 'kernels', id),
        people: join(root, 'people'),
      })
    }
  })

  it('sends a project without its slash on to the project, and refuses one the account does not own', async () => {
    const { url, cookie, ids } = await serverWith(1)
    const plain = await get(url, `/p/${ids[0]}?x=1`, cookie)
    expect([plain.status, plain.headers.get('location')]).toEqual([308, `/p/${ids[0]}/?x=1`])
    expect((await get(url, `/p/${'f'.repeat(16)}/`, cookie)).status).toBe(404)
  })

  it.each(['admin/tokens.list', 'admin', 'mcp', 'pair', '?token=abc'])('never lets <base>%s reach the kernel', async (path) => {
    const { url, cookie, ids } = await serverWith(1)
    await opened(url, ids[0]!, cookie)
    expect((await get(url, `/p/${ids[0]}/${path}`, cookie)).status).toBe(404)
  })

  it("passes on none of the tab's credentials or the principal it names, and the kernel's cookie back to no tab", async () => {
    const { url, cookie, ids } = await serverWith(1)
    const token = cookie.split('=')[1]!
    await opened(url, ids[0]!, cookie)
    const { answer, heard } = await echoed(url, `/p/${ids[0]}/rpc/session`, '', {
      authorization: `Bearer ${token}`,
      cookie: 'other=1',
      'x-picreation-principal': JSON.stringify({ account: { id: 'someone', name: 'impostor' }, scopes: ['admin'], root: '/' }),
      'x-forwarded-for': '10.0.0.9',
      'x-picreation-client': 'tab-1',
    })
    expect(heard.headers['authorization']).not.toContain(token)
    expect(heard.headers['cookie']).toBeUndefined()
    expect(heard.headers['x-forwarded-for']).toBeUndefined()
    expect(heard.headers['x-picreation-client']).toBe('tab-1')
    const owner = ((await accounts()) as { id: string }[])[0]!.id
    expect(JSON.parse(heard.headers['x-picreation-principal']!)).toEqual({
      account: { id: owner, name: '阿明' },
      scopes: ['view', 'edit', 'run', 'own', 'admin'],
      root: join(root, 'people', owner),
    })
    expect(answer.headers.get('set-cookie')).toBeNull()
  })

  it('gives the tab an event as soon as the kernel sends it', async () => {
    const { url, cookie, ids } = await serverWith(1)
    await opened(url, ids[0]!, cookie)
    const stream = (await get(url, `/p/${ids[0]}/events`, cookie)).body!.getReader()
    // The kernel's stream never ends: a gateway that kept it until then would never pass on the event.
    expect(new TextDecoder().decode((await stream.read()).value)).toContain('event: hello')
    await stream.cancel()
  })

  it('stops the kernel idle longest for another when the server is full, and refuses one when none is idle', async () => {
    const { url, cookie, ids } = await serverWith(3, 2)
    const [a, b, c] = ids as [string, string, string]
    await opened(url, a, cookie)
    ahead += 5 * MINUTE
    await opened(url, b, cookie)
    ahead += 6 * MINUTE
    await opened(url, c, cookie)
    expect(shutDown(a)).toBe(true)
    expect(shutDown(b)).toBe(false)
    const refused = await get(url, `/p/${a}/`, cookie, PAGE)
    expect(refused.status).toBe(503)
    expect(await refused.text()).toContain('服务器正忙，请稍后再试')
  })

  it('keeps a kernel up while it has a run under way', async () => {
    const { url, cookie, ids } = await serverWith(2, 1)
    const [a, b] = ids as [string, string]
    await opened(url, a, cookie)
    const busy = await fetch(new URL(`/p/${a}/busy`, url), {
      method: 'POST',
      headers: { cookie, 'x-picreation-client': 'tab-1' },
      body: JSON.stringify({ runs: 1, turns: 0 }),
    })
    expect(busy.status).toBe(204)
    ahead += 20 * MINUTE
    expect(await (await get(url, `/p/${b}/`, cookie, PAGE)).text()).toContain('服务器正忙，请稍后再试')
    expect(shutDown(a)).toBe(false)
  })

  it('stops a kernel with nothing under way once it has been idle for the idle minutes', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { url, cookie, ids } = await serverWith(1)
    await opened(url, ids[0]!, cookie)
    ahead += 14 * MINUTE
    vi.advanceTimersByTime(MINUTE)
    ahead += MINUTE
    vi.advanceTimersByTime(MINUTE)
    await vi.waitFor(() => expect(shutDown(ids[0]!)).toBe(true))
  })

  it('starts a stopped kernel again only when its page is opened, not when a tab left open reconnects', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { url, cookie, ids } = await serverWith(1)
    const [a] = ids as [string]
    await opened(url, a, cookie)
    ahead += 15 * MINUTE
    vi.advanceTimersByTime(MINUTE)
    await vi.waitFor(() => expect(shutDown(a)).toBe(true))
    const reconnect = await get(url, `/p/${a}/events?client=tab-1`, cookie)
    expect([reconnect.status, await reconnect.json()]).toEqual([503, { error: '这个项目已暂停，请重新打开页面', code: 'paused' }])
    // Had the reconnect started it, the kernel would be starting now.
    expect(await (await get(url, `/p/${a}/rpc/session`, cookie)).json()).toEqual({
      error: '这个项目已暂停，请重新打开页面',
      code: 'paused',
    })
    await opened(url, a, cookie)
  })

  it('shows the next project as failed when the kernel it takes the place of has not exited in 30 s', async () => {
    vi.stubEnv('FAKE_KERNEL_STUCK', '1')
    const { url, cookie, ids } = await serverWith(2, 1)
    const [a, b] = ids as [string, string]
    await opened(url, a, cookie)
    vi.unstubAllEnvs()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    ahead += 11 * MINUTE
    await get(url, `/p/${b}/`, cookie, PAGE)
    ahead += 30_000
    const failed = await vi.waitFor(
      async () => {
        const text = await (await get(url, `/p/${b}/`, cookie, PAGE)).text()
        if (!text.includes('项目没能打开')) throw new Error('still starting')
        return text
      },
      { timeout: 4_000, interval: 50 },
    )
    expect(failed).toContain('上一个内核没有在 30 秒内退出')
    // The hung kernel is killed a minute after it was told to stop, and only then can the gateway close.
    vi.advanceTimersByTime(MINUTE)
  })

  it('kills a kernel that has not exited a minute after it was told to stop', async () => {
    vi.stubEnv('FAKE_KERNEL_STUCK', '1')
    const { url, cookie, ids } = await serverWith(2, 1)
    const [a, b] = ids as [string, string]
    await opened(url, a, cookie)
    vi.unstubAllEnvs()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    ahead += 11 * MINUTE
    await get(url, `/p/${b}/`, cookie, PAGE)
    vi.advanceTimersByTime(MINUTE)
    // The project after it starts only once it has exited.
    await opened(url, b, cookie)
    expect(shutDown(a)).toBe(false)
  })

  it('starts a kernel only once the one before it has let go of its folder', async () => {
    const { url, cookie, ids } = await serverWith(2)
    const [a, b] = ids as [string, string]
    const release = await takeLock(join(root, 'kernels', a, '.lock'), false)
    expect((await get(url, `/p/${a}/`, cookie, PAGE)).status).toBe(503)
    // A kernel started after it is up by now, so one started without waiting would have found the lock and failed.
    await opened(url, b, cookie)
    expect(await (await get(url, `/p/${a}/`, cookie)).json()).toMatchObject({ error: '正在准备这个项目' })
    await release()
    await echoed(url, `/p/${a}/`, cookie)
  })

  it("shows why a project's kernel did not start, and starts it again on 重试", async () => {
    const { url, cookie, ids } = await serverWith(1)
    vi.stubEnv('FAKE_KERNEL_FAIL', '找不到显卡驱动')
    const failed = await vi.waitFor(
      async () => {
        const text = await (await get(url, `/p/${ids[0]}/`, cookie, PAGE)).text()
        if (!text.includes('项目没能打开')) throw new Error('still starting')
        return text
      },
      { timeout: 4_000, interval: 50 },
    )
    expect(failed).toContain('找不到显卡驱动')
    vi.unstubAllEnvs()
    expect((await get(url, `/p/${ids[0]}/?retry=`, cookie, PAGE)).status).toBe(303)
    await opened(url, ids[0]!, cookie)
  })
})

/** What the kernel of project `id` asks the gateway, as a kernel's `GatewayLink` does, and the answer it gets. */
const ask = async (url: string, id: string, cookie: string, asked: object) =>
  (await (
    await fetch(new URL(`/p/${id}/ask`, url), {
      method: 'POST',
      headers: { cookie, 'x-picreation-client': 'tab-1' },
      body: JSON.stringify(asked),
    })
  ).json()) as { value?: unknown; error?: { code: string; message: string } }

/** What the gateway pushed to the kernel of project `id`, in order. */
const heard = async (id: string) =>
  (await readFile(join(root, 'kernels', id, 'heard'), 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)

const ownerId = async () => ((await accounts()) as { id: string }[])[0]!.id

describe("a server's people and their projects", () => {
  it('keeps both fields two kernels patch of one person at once, and tells every kernel', async () => {
    const { url, cookie, ids } = await serverWith(2)
    const [a, b] = ids as [string, string]
    const owner = await ownerId()
    await opened(url, a, cookie)
    await opened(url, b, cookie)
    const settings = { model: 'xl', tier: 'fast', width: 1024, height: 1024, count: 1 }
    await Promise.all([
      ask(url, a, cookie, { op: 'patch', account: owner, patch: { runsOn: { xl: 'comfyui' } } }),
      ask(url, b, cookie, { op: 'patch', account: owner, patch: { settings } }),
    ])
    const kept = JSON.parse(await readFile(join(root, 'people', owner, 'prefs.json'), 'utf8')) as Record<string, unknown>
    expect(kept).toMatchObject({ runsOn: { xl: 'comfyui' }, settings })
    const last = (await heard(a)).filter((m) => m['type'] === 'person').at(-1)
    expect(last).toMatchObject({ account: owner, person: { runsOn: { xl: 'comfyui' }, settings } })
  })

  it('sends the person on to the project whose page they opened last, after the gateway started again', async () => {
    const { url, cookie, ids } = await serverWith(2)
    await opened(url, ids[0]!, cookie)
    const prefs = join(root, 'people', await ownerId(), 'prefs.json')
    await vi.waitFor(async () => expect(await readFile(prefs, 'utf8')).toContain(`项目${ids[0]}`))
    await stop(running[0]!)
    const again = await start()
    expect((await get(again.url, '/', cookie)).headers.get('location')).toBe(`/p/${ids[0]}/`)
  })

  it('makes a new project for a kernel, whose page opens a kernel of its own on it', async () => {
    const { url, cookie, ids } = await serverWith(1)
    await opened(url, ids[0]!, cookie)
    const { value } = await ask(url, ids[0]!, cookie, { op: 'create', account: await ownerId() })
    const id = /^\/p\/([0-9a-f]{16})\/$/.exec((value as { navigate: string }).navigate)![1]!
    expect(id).not.toBe(ids[0])
    const { heard: there } = await opened(url, id, cookie)
    expect(there.project).toBe(join(root, 'people', await ownerId(), 'projects', '未命名项目'))
  })

  it("refuses to open a folder outside the person's own", async () => {
    const { url, cookie, ids } = await serverWith(1)
    await opened(url, ids[0]!, cookie)
    const { error } = await ask(url, ids[0]!, cookie, { op: 'open', account: await ownerId(), dir: join(root, 'people') })
    expect(error).toEqual({ code: 'refused', message: '只能使用你自己的文件夹' })
  })

  it('has the kernel that has a project open rename it, as its next save would write the old name back', async () => {
    const { url, cookie, ids } = await serverWith(2)
    const [a, b] = ids as [string, string]
    await opened(url, a, cookie)
    await opened(url, b, cookie)
    const dir = join(root, 'people', await ownerId(), 'projects', `项目${b}`)
    expect(await ask(url, a, cookie, { op: 'rename', account: await ownerId(), dir, name: '海报' })).toEqual({ value: null })
    expect((await heard(b)).filter((m) => m['type'] === 'rename')).toMatchObject([{ name: '海报' }])
    expect(await readFile(join(root, 'projects.json'), 'utf8')).toContain('"name": "海报"')
  })

  it('stops the kernel of a project trashed from another, telling its pages who did it, and brings it back', async () => {
    const { url, cookie, ids } = await serverWith(2)
    const [a, b] = ids as [string, string]
    await opened(url, a, cookie)
    await opened(url, b, cookie)
    const projects = join(root, 'people', await ownerId(), 'projects')
    const { value } = await ask(url, a, cookie, { op: 'trash', account: await ownerId(), dir: join(projects, `项目${b}`) })
    expect(await readFile(join(root, 'kernels', b, 'shut-down'), 'utf8')).toBe('阿明 删除了这个项目')
    expect(existsSync(join(projects, `项目${b}`))).toBe(false)
    expect((await get(url, `/p/${b}/`, cookie, PAGE)).status).toBe(404)
    await ask(url, a, cookie, { op: 'restore', account: await ownerId(), batch: (value as { batch: string }).batch })
    expect(existsSync(join(projects, `项目${b}`))).toBe(true)
    await opened(url, b, cookie)
  })

  it('trashes a project asked to be trashed twice at once only once, and brings it back', async () => {
    const { url, cookie, ids } = await serverWith(2)
    const [a, b] = ids as [string, string]
    await opened(url, a, cookie)
    const owner = await ownerId()
    const dir = join(root, 'people', owner, 'projects', `项目${b}`)
    const trash = { op: 'trash', account: owner, dir }
    const answers = (await ask(url, a, cookie, [trash, trash])) as unknown as Awaited<ReturnType<typeof ask>>[]
    const batches = answers.flatMap(({ value }) => (value ? [(value as { batch: string }).batch] : []))
    expect([batches.length, answers.find((answer) => answer.error)?.error]).toEqual([1, { code: 'not-found', message: '没有这个项目' }])
    expect(await ask(url, a, cookie, { op: 'restore', account: owner, batch: batches[0]! })).toEqual({ value: null })
    expect(existsSync(dir)).toBe(true)
    await opened(url, b, cookie)
  })

  it.each([
    ['their own folder', ''],
    ['their projects folder', 'projects'],
  ])('refuses to trash a project registered at %s, which holds their other projects', async (_, folder) => {
    const { url, cookie, ids } = await serverWith(1, 8, [folder])
    await opened(url, ids[0]!, cookie)
    const owner = await ownerId()
    const { error } = await ask(url, ids[0]!, cookie, { op: 'trash', account: owner, dir: join(root, 'people', owner, folder) })
    expect(error).toEqual({ code: 'refused', message: '只能删除项目文件夹里的项目；其他位置的项目可以从列表中移除' })
    expect(existsSync(join(root, 'people', owner, 'projects', `项目${ids[0]}`))).toBe(true)
  })

  it.each([
    ['their own folder', '', '这个文件夹不能作为项目打开'],
    ['their projects folder', 'projects', '这个文件夹不能作为项目打开'],
    ['a hidden folder', '.trash/草稿', '这个文件夹不能作为项目打开'],
    ['a folder holding a project', '作品', '这个文件夹里有别的项目，或者在别的项目里'],
    ['a folder in a project', '作品/海报/草稿', '这个文件夹里有别的项目，或者在别的项目里'],
  ])('refuses to open %s as a project', async (_, folder, message) => {
    const { url, cookie, ids } = await serverWith(1, 8, ['作品/海报'])
    await opened(url, ids[0]!, cookie)
    const owner = await ownerId()
    const { error } = await ask(url, ids[0]!, cookie, { op: 'open', account: owner, dir: join(root, 'people', owner, folder) })
    expect(error).toEqual({ code: 'refused', message })
  })

  it('takes a project removed from the list off the index, leaving its folder', async () => {
    const { url, cookie, ids } = await serverWith(2)
    const [a, b] = ids as [string, string]
    await opened(url, a, cookie)
    const owner = await ownerId()
    const projects = join(root, 'people', owner, 'projects')
    expect(await ask(url, a, cookie, { op: 'forget', account: owner, dir: join(projects, `项目${b}`) })).toEqual({ value: null })
    expect(await ask(url, a, cookie, { op: 'list', account: owner })).toEqual({ value: [{ dir: join(projects, `项目${a}`) }] })
    expect(existsSync(join(projects, `项目${b}`))).toBe(true)
  })

  it("lists as elsewhere the projects outside the person's own projects folder, wherever they moved it", async () => {
    const { url, cookie, ids } = await serverWith(1)
    await opened(url, ids[0]!, cookie)
    const owner = await ownerId()
    const home = join(root, 'people', owner)
    await ask(url, ids[0]!, cookie, { op: 'patch', account: owner, patch: { projects: join(home, '作品') } })
    await ask(url, ids[0]!, cookie, { op: 'create', account: owner })
    await ask(url, ids[0]!, cookie, { op: 'open', account: owner, dir: join(home, '别处') })
    expect((await ask(url, ids[0]!, cookie, { op: 'list', account: owner })).value).toEqual([
      { dir: join(home, 'projects', `项目${ids[0]}`), elsewhere: true },
      { dir: join(home, '作品', '未命名项目') },
      { dir: join(home, '别处'), elsewhere: true },
    ])
  })
})
