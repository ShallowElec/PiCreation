import { once } from 'node:events'
import { existsSync } from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { request, ServerResponse, type IncomingMessage } from 'node:http'
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { FORMAT } from '../formats'
import type { Busy } from '../kernel'
import { takeLock } from '../lock'
import { KeptRuns } from '../keptRuns'
import { Shares } from '../shares'
import type { DeviceInfo } from '../shared/gateway'
import type { Person } from '../workspace'
import type { ProjectEntry } from './projects'
import { OWNER_INVITE, startGateway, type Gateway } from './serve'

/** Interrupt one look into the trash, move of a project, or read of a person's preferences. */
const trashing = vi.hoisted(
  (): { meanwhile: (() => Promise<void>) | null; restoring?: (to: string) => Promise<void>; moved?: () => Promise<void> } => ({
    meanwhile: null,
  }),
)
const reading = vi.hoisted((): { prefs?: () => Promise<void> } => ({}))
/** While set, what each write of the file named waits for, and how many do. */
const saving = vi.hoisted((): { file: string; held: Promise<void> | null; waiting: number } => ({ file: '', held: null, waiting: 0 }))

// A file or folder whose name ends in `.vanishing` is deleted just as the gateway looks at it, as a project's kernel
// renames its temporary files and deletes others while the gateway walks a person's folder.
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof FsPromises>()
  const vanish = async (path: unknown) => {
    if (String(path).endsWith('.vanishing')) await fs.rm(String(path), { recursive: true })
    const { meanwhile } = trashing
    if (!meanwhile || !String(path).endsWith('.trash')) return
    trashing.meanwhile = null
    await meanwhile()
  }
  return {
    ...fs,
    lstat: (async (path: string, ...rest: []) => (await vanish(path), fs.lstat(path, ...rest))) as typeof fs.lstat,
    readdir: (async (path: string, ...rest: []) => (await vanish(path), fs.readdir(path, ...rest))) as typeof fs.readdir,
    readFile: (async (path: string, ...rest: []) => {
      if (String(path).endsWith(`${sep}prefs.json`) && reading.prefs) {
        const { prefs } = reading
        delete reading.prefs
        await prefs()
      }
      return fs.readFile(path, ...rest)
    }) as typeof fs.readFile,
    rename: async (from: string, to: string) => {
      if (trashing.restoring && basename(dirname(from)) === '.trash') {
        const { restoring } = trashing
        delete trashing.restoring
        await restoring(to)
      }
      await fs.rename(from, to)
      if (trashing.moved && [from, to].some((path) => basename(dirname(path)) === '.trash')) {
        const { moved } = trashing
        delete trashing.moved
        await moved()
      }
    },
    writeFile: (async (path: string, ...rest: [string]) => {
      if (saving.held && String(path).includes(`${sep}${saving.file}.`)) {
        saving.waiting++
        await saving.held
      }
      return fs.writeFile(path, ...rest)
    }) as typeof fs.writeFile,
  }
})

/** Answers as a project kernel would, echoing each request (see the file). */
const KERNEL = fileURLToPath(new URL('../../test/fake-kernel.mjs', import.meta.url))
const MINUTE = 60_000

let root = ''
let printed: string[] = []
let logged: string[] = []
/** The free and total bytes of the disk the gateway sees. */
let space = { free: 500e9, total: 1000e9 }
/** While set, the gateway's next look at the disk says it has begun and waits for `held`. */
let diskHeld: { begun(): void; held: Promise<void> } | null = null
/** How far the gateway's clock is moved ahead of the real one. */
let ahead = 0
const running: Gateway[] = []
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'picreation-gateway-'))
  printed = []
  logged = []
  ahead = 0
  space = { free: 500e9, total: 1000e9 }
  diskHeld = null
  delete reading.prefs
  delete trashing.restoring
  delete trashing.moved
})
afterEach(async () => {
  for (const gateway of running.splice(0)) await gateway.close()
  vi.useRealTimers()
  await rm(root, { recursive: true, force: true })
})

async function start({ newOwnerInvite = false, maxProjects = 8, pluginCatalog = '', sampleBoard = '' } = {}): Promise<Gateway> {
  const gateway = await startGateway({
    ...(pluginCatalog ? { pluginCatalog } : {}),
    ...(sampleBoard ? { sampleBoard } : {}),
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
    diskSpace: async () => {
      const hold = diskHeld
      diskHeld = null
      hold?.begun()
      await hold?.held
      return space
    },
    print: (line) => printed.push(line),
    log: (line) => logged.push(line),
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
  return { link: /链接\s+(\S+)/.exec(text)![1]!, code: /邀请码\s+(\d{6})/.exec(text)![1]! }
}

/** Posts the invite page's form, as a browser on the gateway's page does. */
const redeem = (link: string, code: string, headers: Record<string, string> = { origin: new URL(link).origin }) =>
  fetch(link, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html', ...headers },
    body: new URLSearchParams([...[...code].map((digit) => ['code', digit]), ['name', '书房的电脑']]),
  })

/** Writes lock `file` as a version before the marks would for process `pid`, which nothing tells from a later one of it. */
async function unmarkedLock(file: string, pid: number): Promise<void> {
  const unlock = await takeLock(file)
  const text = await readFile(file, 'utf8')
  await unlock()
  await writeFile(file, text.replace(/^\d+/, String(pid)).replace(/^(\d+) .*$/m, '$1'))
}

const accounts = async () => (JSON.parse(await readFile(join(root, 'accounts.json'), 'utf8')) as { accounts: unknown[] }).accounts

describe('the gateway', () => {
  it('answers /hello without a device', async () => {
    const { url } = await start()
    expect(await (await fetch(new URL('hello', url))).json()).toMatchObject({ server: true, name: '测试服务器' })
  })

  it('names the lock to delete when another program may have the pid of the one before it', async () => {
    const lock = join(root, '.lock')
    await unmarkedLock(lock, process.ppid)
    await expect(start()).rejects.toThrow(`（pid ${process.ppid}）可能正在使用 ${root}。确认没有别的服务器在运行后，删除 ${lock}`)
  })

  it('leaves a folder another computer may run a server on, as its disk may be shared, and names the lock to delete', async () => {
    const lock = join(root, '.lock')
    await writeFile(lock, '104\nstudio-id\n0 server\nstudio\n')
    await expect(start()).rejects.toThrow(`「studio」上的 PiCreation 服务器可能正在使用 ${root}。确认没有别的服务器在运行后，删除 ${lock}`)
  })

  it('makes the owner and an invite on its first start, and neither when started again', async () => {
    await stop(await start())
    const first = await readFile(join(root, OWNER_INVITE), 'utf8')
    expect(printed.join('\n')).toContain((await ownerInvite()).code)
    printed = []
    await start()
    expect(await readFile(join(root, OWNER_INVITE), 'utf8')).toBe(first)
    expect(printed.join('\n')).not.toContain('邀请码')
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

  it('sends a device that redeemed an invite on to its first project, with the cookie that has its page say it joined', async () => {
    const { url } = await start()
    const { link, code } = await ownerInvite()
    const answer = await redeem(link, code)
    const home = await get(url, answer.headers.get('location')!, answer.headers.get('set-cookie')!.split(';')[0]!)
    expect([answer.headers.get('location'), home.headers.get('location'), home.headers.get('set-cookie')]).toEqual([
      '/?joined',
      expect.stringMatching(/^\/p\/[0-9a-f]{16}\/$/),
      'picreation-joined=1; SameSite=Lax; Path=/; Max-Age=60',
    ])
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
    // The secret is base64url, so it can hold `_` itself: take everything after the id.
    const secret = /^pd_[0-9a-f]{16}_(.+)$/.exec(token)?.[1]
    expect(secret).toHaveLength(43)
    expect(kept).not.toContain(secret)
  })

  it.each([
    ['no origin', {}],
    // What a browser sends for a page whose referrer policy is `no-referrer`: it names no page at all.
    ['the origin null', { origin: 'null' }],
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
  for (const { folder, name } of projects) {
    await mkdir(join(root, folder), { recursive: true })
    await writeFile(join(root, folder, 'project.json'), JSON.stringify({ version: FORMAT, name, document: { nodes: {}, edges: {} } }))
  }
  return { url: (await start({ maxProjects })).url, cookie, ids }
}

const get = (url: string, path: string, cookie: string, headers: Record<string, string> = {}) =>
  fetch(new URL(path, url), { headers: { cookie, ...headers }, redirect: 'manual' })

const post = (url: string, path: string, cookie: string, body = '') =>
  fetch(new URL(path, url), { method: 'POST', headers: { cookie, 'x-picreation-client': 'tab-1' }, body })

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

/** Has project `id`'s kernel report what it has under way. */
async function reportBusy(url: string, id: string, cookie: string, busy: Partial<Busy>): Promise<void> {
  const told = await fetch(new URL(`/p/${id}/busy`, url), {
    method: 'POST',
    headers: { cookie, 'x-picreation-client': 'tab-1' },
    body: JSON.stringify({ runs: 0, turns: 0, films: 0, exports: [], unsaved: false, ...busy }),
  })
  expect(told.status).toBe(204)
}

describe("the gateway's projects", () => {
  it("makes the owner's first project on their first visit, and sends them to it each time", async () => {
    const { url } = await start()
    const { link, code } = await ownerInvite()
    const cookie = (await redeem(link, code)).headers.get('set-cookie')!.split(';')[0]!
    const homes = [await get(url, '/', cookie), await get(url, '/', cookie)].map((answer) => answer.headers.get('location'))
    const { projects } = JSON.parse(await readFile(join(root, 'projects.json'), 'utf8')) as { projects: { id: string; folder: string }[] }
    expect(projects).toHaveLength(1)
    expect(homes).toEqual([`/p/${projects[0]!.id}/`, `/p/${projects[0]!.id}/`])
    expect(existsSync(join(root, projects[0]!.folder, 'project.json'))).toBe(true)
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

  it.each(['admin/tokens.list', 'admin', 'mcp/x', 'pair', '?token=abc'])('never lets <base>%s reach the kernel', async (path) => {
    const { url, cookie, ids } = await serverWith(1)
    await opened(url, ids[0]!, cookie)
    expect((await get(url, `/p/${ids[0]}/${path}`, cookie)).status).toBe(404)
  })

  it("passes on none of the tab's credentials, the principal or the request it names, and the kernel's cookie back to no tab", async () => {
    const { url, cookie, ids } = await serverWith(1)
    const token = cookie.split('=')[1]!
    await opened(url, ids[0]!, cookie)
    const { answer, heard } = await echoed(url, `/p/${ids[0]}/rpc/session`, '', {
      authorization: `Bearer ${token}`,
      cookie: 'other=1',
      'x-picreation-principal': JSON.stringify({ account: { id: 'someone', name: 'impostor' }, scopes: ['admin'], root: '/' }),
      'x-forwarded-for': '10.0.0.9',
      'x-picreation-client': 'tab-1',
      'x-picreation-request': 'an id seen before',
    })
    expect(heard.headers['authorization']).not.toContain(token)
    // The gateway's own id of the request, 128 random bits.
    expect(heard.headers['x-picreation-request']).toMatch(/^[\w-]{22}$/)
    expect(heard.headers['cookie']).toBeUndefined()
    expect(heard.headers['x-forwarded-for']).toBeUndefined()
    expect(heard.headers['x-picreation-client']).toBe('tab-1')
    const owner = ((await accounts()) as { id: string }[])[0]!.id
    expect(JSON.parse(heard.headers['x-picreation-principal']!)).toEqual({
      device: { id: expect.stringMatching(/^[0-9a-f]{16}$/), name: '书房的电脑', kind: 'browser' },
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
    expect(await refused.text()).toContain('服务器正忙：稍后再试')
  })

  it.each([
    ['a run', { runs: 1 }],
    ['a film export', { films: 1 }],
    ['the export of a project', { exports: ['/srv/海报'] }],
  ])('keeps a kernel up while it has %s under way', async (_, busy) => {
    const { url, cookie, ids } = await serverWith(2, 1)
    const [a, b] = ids as [string, string]
    await opened(url, a, cookie)
    await reportBusy(url, a, cookie, busy)
    ahead += 20 * MINUTE
    expect(await (await get(url, `/p/${b}/`, cookie, PAGE)).text()).toContain('服务器正忙：稍后再试')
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

  it('stops a kernel whose last changes could not be saved 10 minutes later than another, as the log says', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { url, cookie, ids } = await serverWith(2, 1)
    const [a, b] = ids as [string, string]
    await opened(url, a, cookie)
    await reportBusy(url, a, cookie, { unsaved: true })
    const lost = expect.stringContaining(`project ${a} has changes that could not be saved`)
    ahead += 19 * MINUTE
    vi.advanceTimersByTime(MINUTE)
    expect(await (await get(url, `/p/${b}/`, cookie, PAGE)).text()).toContain('服务器正忙：稍后再试')
    expect(logged).not.toContainEqual(lost)
    ahead += 7 * MINUTE
    vi.advanceTimersByTime(MINUTE)
    expect(logged).toContainEqual(lost)
    await vi.waitFor(() => expect(shutDown(a)).toBe(true))
  })

  it('stops an idle kernel after the idle minutes the owner saved, over those it was started with', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { url, cookie, ids } = await serverWith(1)
    expect((await callGateway(url, cookie, 'server.saveSettings', { idleProjectMinutes: 5 })).status).toBe(200)
    expect((await callGateway(url, cookie, 'server.settings')).body).toEqual({ idleProjectMinutes: 5 })
    await opened(url, ids[0]!, cookie)
    ahead += 5 * MINUTE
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
    expect([reconnect.status, await reconnect.json()]).toEqual([503, { error: '这个项目已暂停：重新打开页面', code: 'paused' }])
    // Had the reconnect started it, the kernel would be starting now.
    expect(await (await get(url, `/p/${a}/rpc/session`, cookie)).json()).toEqual({
      error: '这个项目已暂停：重新打开页面',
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
        if (!text.includes('无法打开项目')) throw new Error('still starting')
        return text
      },
      { timeout: 4_000, interval: 50 },
    )
    expect(failed).toContain('项目关闭超时')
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

  it.skipIf(process.platform === 'win32')('ends the programs a kernel leaves running as it crashes', async () => {
    const { url, cookie, ids } = await serverWith(1)
    await opened(url, ids[0]!, cookie)
    let program: Socket | undefined
    const programs = createServer((socket) => (program = socket.resume())).listen(0, '127.0.0.1')
    onTestFinished(() => {
      programs.close()
      program?.destroy()
    })
    await vi.waitFor(() => expect(programs.listening).toBe(true))
    await post(url, `/p/${ids[0]}/program`, cookie, String((programs.address() as AddressInfo).port))
    await vi.waitFor(() => expect(program).toBeDefined(), { timeout: 4_000 })
    await post(url, `/p/${ids[0]}/crash`, cookie)
    await vi.waitFor(() => expect(program!.destroyed).toBe(true))
  })

  it('starts a kernel that ended by itself again under the open pages, three times in ten minutes', async () => {
    const { url, cookie, ids } = await serverWith(1)
    const path = `/p/${ids[0]}/`
    await opened(url, ids[0]!, cookie)
    const crash = () => post(url, `${path}crash`, cookie)
    for (let i = 0; i < 3; i++) {
      await crash()
      // Asked for as an open page does, which starts no kernel.
      await echoed(url, path, cookie)
    }
    await crash()
    await vi.waitFor(async () => expect(await (await get(url, path, cookie)).json()).toMatchObject({ code: 'paused' }))
    ahead += 10 * MINUTE
    await opened(url, ids[0]!, cookie)
    await crash()
    await echoed(url, path, cookie)
  })

  it('pauses a project whose kernel ended and does not start again, and opening it says why', async () => {
    const { url, cookie, ids } = await serverWith(1)
    const path = `/p/${ids[0]}/`
    await opened(url, ids[0]!, cookie)
    onTestFinished(() => void vi.unstubAllEnvs())
    vi.stubEnv('FAKE_KERNEL_FAIL', '找不到显卡驱动')
    await post(url, `${path}crash`, cookie)
    await vi.waitFor(async () => expect(await (await get(url, path, cookie)).json()).toMatchObject({ code: 'paused' }), { timeout: 4_000 })
    await vi.waitFor(async () => expect(await (await get(url, path, cookie, PAGE)).text()).toContain('找不到显卡驱动'), { timeout: 4_000 })
  })

  it('says at once that the system could not begin a kernel, and starts it on 重试', async () => {
    const { url, cookie, ids } = await serverWith(1)
    const node = process.execPath
    onTestFinished(() => void (process.execPath = node))
    process.execPath = '/nowhere/node'
    await vi.waitFor(
      async () => expect(await (await get(url, `/p/${ids[0]}/`, cookie, PAGE)).text()).toContain('服务器暂时无法启动这个项目'),
      { timeout: 4_000 },
    )
    process.execPath = node
    await get(url, `/p/${ids[0]}/?retry=`, cookie, PAGE)
    await opened(url, ids[0]!, cookie)
  })

  it('starts a kernel only once the one before it has let go of its folder', async () => {
    const { url, cookie, ids } = await serverWith(2)
    const [a, b] = ids as [string, string]
    const release = await takeLock(join(root, 'kernels', a, '.lock'))
    expect((await get(url, `/p/${a}/`, cookie, PAGE)).status).toBe(503)
    // A kernel started after it is up by now, so one started without waiting would have found the lock and failed.
    await opened(url, b, cookie)
    expect(await (await get(url, `/p/${a}/`, cookie)).json()).toMatchObject({ error: '正在准备这个项目' })
    await release()
    await echoed(url, `/p/${a}/`, cookie)
  })

  it('tells in words that a kernel went over a request, with what the system said beside them', async () => {
    const { url, cookie, ids } = await serverWith(1)
    await opened(url, ids[0]!, cookie)
    const res = await post(url, `/p/${ids[0]}/crash`, cookie)
    const said = { error: '这个项目没有响应：连接已断开', code: 'unavailable', detail: 'socket hang up' }
    expect([res.status, await res.json()]).toEqual([502, said])
  })

  it.each([
    ['', '找不到显卡驱动：/srv/app/driver.so', '找不到显卡驱动：driver.so'],
    [', but not in the system’s words', "Error: Cannot find module '/srv/app/kernel/dist/cli.js'", '项目已停止运行（1）'],
  ])("shows why a project's kernel did not start%s, and starts it again on 重试", async (_, printed, why) => {
    const { url, cookie, ids } = await serverWith(1)
    vi.stubEnv('FAKE_KERNEL_FAIL', printed)
    const failed = await vi.waitFor(
      async () => {
        const text = await (await get(url, `/p/${ids[0]}/`, cookie, PAGE)).text()
        if (!text.includes('无法打开项目')) throw new Error('still starting')
        return text
      },
      { timeout: 4_000, interval: 50 },
    )
    expect(failed).toContain(why)
    expect(failed).not.toContain('/srv/app')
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

describe('the turn to export a film', () => {
  /** Two projects that have a film to export: `a`, whose turn it is, and `b`, which waits for `next`. */
  async function exporting() {
    const { url, cookie, ids } = await serverWith(2)
    const [a, b] = ids as [string, string]
    for (const id of [a, b]) {
      await opened(url, id, cookie)
      await reportBusy(url, id, cookie, { films: 1 })
    }
    expect(await ask(url, a, cookie, { op: 'filmTurn' })).toEqual({ value: null })
    // Two HTTP requests can overtake each other. Wait until the kernel has sent the first ask over IPC,
    // then its answer to the second tells us the gateway has already heard the first.
    const sent = await post(url, `/p/${b}/ask?sent`, cookie, JSON.stringify({ op: 'filmTurn' }))
    expect(sent.status).toBe(200)
    const next = sent.json() as ReturnType<typeof ask>
    await ask(url, b, cookie, { op: 'people' })
    return { url, cookie, a, b, next }
  }

  it.each([
    ['has no film job under way', (url: string, id: string, cookie: string) => reportBusy(url, id, cookie, { runs: 1 })],
    ['crashed', (url: string, id: string, cookie: string) => post(url, `/p/${id}/crash`, cookie)],
  ])('is the next project’s once the kernel before it %s', async (_, ends) => {
    const { url, cookie, a, next } = await exporting()
    let given = false
    void next.then(() => (given = true))
    await ask(url, a, cookie, { op: 'person', account: await ownerId() })
    expect(given).toBe(false)
    await ends(url, a, cookie)
    expect(await next).toEqual({ value: null })
  })

  it('does not grant the next turn to a project that cancelled while waiting', async () => {
    const { url, cookie, a, b, next } = await exporting()
    await reportBusy(url, b, cookie, {})
    await ask(url, b, cookie, { op: 'people' })
    await reportBusy(url, a, cookie, {})
    expect(await next).toEqual({ error: { code: 'refused', message: '已取消' } })
  })

  it('is given to nobody once the server stops for an update, which waits for the film under way', async () => {
    const { url, cookie, a, b, next } = await exporting()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let finished = false
    const update = running[0]!.finishJobs(true).then(() => (finished = true))
    expect((await next).error?.message).toBe('服务器正在更新，请稍后重试')
    await reportBusy(url, b, cookie, {})
    await vi.waitFor(async () => expect(await workerCalls()).toContainEqual({ name: 'jobsList', args: [] }))
    await ask(url, b, cookie, { op: 'people' })
    expect(finished).toBe(false)
    await reportBusy(url, a, cookie, {})
    await ask(url, a, cookie, { op: 'people' })
    vi.advanceTimersByTime(MINUTE)
    await update
  })
})

describe("a server's people and their projects", () => {
  it('keeps each field and preference two kernels patch of one person at once, and tells every kernel', async () => {
    const { url, cookie, ids } = await serverWith(2)
    const [a, b] = ids as [string, string]
    const owner = await ownerId()
    await opened(url, a, cookie)
    await opened(url, b, cookie)
    const settings = { model: 'xl', tier: 'fast', width: 1024, height: 1024, count: 1 }
    await Promise.all([
      ask(url, a, cookie, { op: 'patch', account: owner, patch: { runsOn: { xl: 'comfyui' } } }),
      ask(url, b, cookie, { op: 'patch', account: owner, patch: { settings, preferences: { sky: true } } }),
      ask(url, a, cookie, { op: 'patch', account: owner, patch: { preferences: { taskModels: {} } } }),
    ])
    const kept = JSON.parse(await readFile(join(root, 'people', owner, 'prefs.json'), 'utf8')) as Record<string, unknown>
    expect(kept).toMatchObject({ runsOn: { xl: 'comfyui' }, settings, preferences: { sky: true, taskModels: {} } })
    // The gateway tells a kernel over IPC and answers the patch without waiting, so the kernel may write the second
    // person after both answers are back.
    await expect
      .poll(async () => (await heard(a)).filter((m) => m['type'] === 'person').at(-1))
      .toMatchObject({ account: owner, person: { runsOn: { xl: 'comfyui' }, settings } })
  })

  it('keeps what a person had when a patch of it cannot be written', async () => {
    const { url, cookie, ids } = await serverWith(1)
    const account = await ownerId()
    await opened(url, ids[0]!, cookie)
    await ask(url, ids[0]!, cookie, { op: 'patch', account, patch: { preferences: { sky: true } } })
    // A folder where the file goes, which no write can replace.
    const file = join(root, 'people', account, 'prefs.json')
    await rm(file)
    await mkdir(file)
    const { error } = await ask(url, ids[0]!, cookie, { op: 'patch', account, patch: { preferences: { sky: false } } })
    const { value } = await ask(url, ids[0]!, cookie, { op: 'person', account })
    expect({ refused: error !== undefined, value }).toMatchObject({ refused: true, value: { preferences: { sky: true } } })
  })

  it.each([
    [
      'the project whose page was opened last is remembered',
      'prefs.json',
      (url: string, cookie: string, id: string) => opened(url, id, cookie),
      async (id: string) => {
        const home = join(root, 'people', await ownerId())
        const { lastProject } = JSON.parse(await readFile(join(home, 'prefs.json'), 'utf8')) as Person
        return lastProject === join(home, 'projects', `项目${id}`)
      },
    ],
    [
      'the member a page invited is written down, though the page is gone',
      'accounts.json',
      async (url: string, cookie: string) => void callGateway(url, cookie, 'members.invite', '小红').catch(() => undefined),
      async () => (await readFile(join(root, 'accounts.json'), 'utf8')).includes('小红'),
    ],
  ])('lets go of its folder only once %s', async (_, file, ask, written) => {
    const { url, cookie, ids } = await serverWith(1)
    const release = holdWrites(file)
    await ask(url, cookie, ids[0]!)
    await vi.waitFor(() => expect(saving.waiting).toBe(1))
    // The page may be answered before the worker has started.
    const { pid } = await vi.waitFor(
      async () => JSON.parse(await readFile(join(root, 'worker', 'worker.json'), 'utf8')) as { pid: number },
      { timeout: 4_000, interval: 50 },
    )
    const closing = stop(running[0]!)
    // The worker is the last to go: from then on only the write is waited for.
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow('ESRCH'), { timeout: 4_000, interval: 50 })
    const held = existsSync(join(root, '.lock'))
    release()
    await closing
    expect([held, await written(ids[0]!)]).toEqual([true, true])
  })

  it('lets go of its folder though a write never ends, and logs it', async () => {
    const { url, cookie, ids } = await serverWith(1)
    holdWrites('prefs.json')
    await opened(url, ids[0]!, cookie)
    const { setTimeout } = globalThis
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) =>
      setTimeout(fn, ms === 10_000 ? 10 : ms)) as typeof setTimeout)
    onTestFinished(() => void vi.restoreAllMocks())
    await stop(running[0]!)
    expect([existsSync(join(root, '.lock')), logged.at(-1)]).toEqual([
      false,
      'stopped before everything was written: a file did not take it in time',
    ])
  })

  it('remembers both pages opened while the first save was pending, newest first after a restart', async () => {
    const { url, cookie, ids } = await serverWith(2)
    const [a, b] = ids as [string, string]
    const release = holdWrites('prefs.json')
    await opened(url, a, cookie)
    await vi.waitUntil(() => saving.waiting === 1)
    await opened(url, b, cookie)
    release()
    await stop(running[0]!)
    const again = await start()
    expect((await get(again.url, '/', cookie)).headers.get('location')).toBe(`/p/${b}/`)
    await opened(again.url, b, cookie)
    expect((await ask(again.url, b, cookie, { op: 'person', account: await ownerId() })).value).toMatchObject({
      recentProjects: [await folderOf(b), await folderOf(a)],
    })
  })

  it('does not put a forgotten project back in recents when another page opens during its removal', async () => {
    const { url, cookie, ids } = await serverWith(3)
    const [a, b, c] = ids as [string, string, string]
    const account = await ownerId()
    await opened(url, a, cookie)
    await opened(url, b, cookie)
    await ask(url, a, cookie, { op: 'patch', account, patch: { preferences: { sky: true } } })
    const release = holdWrites('prefs.json')
    const forgetting = ask(url, a, cookie, { op: 'forget', account, dir: await folderOf(b) })
    await vi.waitUntil(() => saving.waiting === 1)
    await opened(url, c, cookie)
    release()
    expect(await forgetting).toEqual({ value: null })
    const { value } = await ask(url, a, cookie, { op: 'patch', account, patch: { preferences: { sky: false } } })
    expect(value).toMatchObject({ recentProjects: [await folderOf(c), await folderOf(a)] })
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

  it.each([
    ['the one opened last is gone', [0], '', 2],
    ['so is the newest', [0, 2], '', 1],
    ['the folder of the one opened last holds no project', [0], 'project.json', 2],
  ])('sends the person on to the newest of their projects that is there when %s', async (_, gone, what, to) => {
    const { url, cookie, ids } = await serverWith(3)
    await opened(url, ids[0]!, cookie)
    const home = join(root, 'people', await ownerId())
    await vi.waitFor(async () => expect(await readFile(join(home, 'prefs.json'), 'utf8')).toContain(`项目${ids[0]}`))
    for (const i of gone) await rm(join(home, 'projects', `项目${ids[i]}`, what), { recursive: true })
    expect((await get(url, '/', cookie)).headers.get('location')).toBe(`/p/${ids[to]}/`)
  })

  it('makes the person a new project when the folder of their only one is gone, beside its place', async () => {
    const { url, cookie } = await serverWith(0, 8, ['projects/未命名项目'])
    const projects = join(root, 'people', await ownerId(), 'projects')
    await rm(join(projects, '未命名项目'), { recursive: true })
    expect((await get(url, '/', cookie)).headers.get('location')).toMatch(/^\/p\/[0-9a-f]{16}\/$/)
    expect(await readdir(projects)).toEqual(['未命名项目 2'])
  })

  it.each([
    ['open a folder that is not there', { op: 'open' }, '没有', '', '找不到文件夹「没有」'],
    ['open their project whose folder is gone', { op: 'open' }, 'projects/作品', '', '找不到文件夹「作品」'],
    ['rename their project whose folder is gone', { op: 'rename', name: '海报' }, 'projects/作品', '', '找不到文件夹「作品」'],
    ['open their project whose file is gone', { op: 'open' }, 'projects/作品', 'project.json', '这个文件夹里没有项目'],
    ['rename their project whose file is gone', { op: 'rename', name: '海报' }, 'projects/作品', 'project.json', '这个文件夹里没有项目'],
  ])('refuses to %s, and makes nothing there', async (_, asked, folder, what, message) => {
    const { url, cookie, ids } = await serverWith(1, 8, ['projects/作品'])
    await opened(url, ids[0]!, cookie)
    const owner = await ownerId()
    const dir = join(root, 'people', owner, folder)
    await rm(join(dir, what), { recursive: true, force: true })
    const { error } = await ask(url, ids[0]!, cookie, { ...asked, account: owner, dir })
    expect([error, existsSync(join(dir, 'project.json'))]).toEqual([{ code: 'not-found', message }, false])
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

  it.each([
    ['make a new project', () => ({ op: 'create' })],
    ['bring back a trashed one', (batch: string) => ({ op: 'restore', batch })],
  ])('refuses to %s while the projects folder the person chose is gone, and does not make it', async (_, asked) => {
    const { url, cookie, ids } = await serverWith(2)
    const [a, b] = ids as [string, string]
    await opened(url, a, cookie)
    const account = await ownerId()
    const home = join(root, 'people', account)
    const { value } = await ask(url, a, cookie, { op: 'trash', account, dir: join(home, 'projects', `项目${b}`) })
    await ask(url, a, cookie, { op: 'patch', account, patch: { projects: join(home, '作品') } })
    const { error } = await ask(url, a, cookie, { ...asked((value as { batch: string }).batch), account })
    expect([error, existsSync(join(home, '作品'))]).toEqual([{ code: 'folder-gone', message: '找不到项目文件夹「作品」' }, false])
  })

  it('sends a person whose projects folder is gone with all their projects to a new one in the app’s own folder', async () => {
    const { url, cookie, ids } = await serverWith(0, 8, ['作品/海报'])
    await opened(url, ids[0]!, cookie)
    const account = await ownerId()
    const home = join(root, 'people', account)
    await ask(url, ids[0]!, cookie, { op: 'patch', account, patch: { projects: join(home, '作品') } })
    await rm(join(home, '作品'), { recursive: true })
    expect((await get(url, '/', cookie)).headers.get('location')).toMatch(/^\/p\/[0-9a-f]{16}\/$/)
    expect([await readdir(join(home, 'projects')), existsSync(join(home, '作品'))]).toEqual([['未命名项目'], false])
  })

  it('renames a project whose lock was left by a kernel in a container since made anew', async () => {
    const { url, cookie, ids } = await serverWith(2)
    await opened(url, ids[0]!, cookie)
    const dir = await folderOf(ids[1]!)
    await writeFile(join(dir, '.lock'), '1\nold-container\n0\nold-container\n')
    expect(await ask(url, ids[0]!, cookie, { op: 'rename', account: await ownerId(), dir, name: '海报' })).toEqual({ value: null })
    expect(JSON.parse(await readFile(join(dir, 'project.json'), 'utf8'))).toMatchObject({ name: '海报' })
  })

  it('neither renames nor deletes a project a laptop may have open on a folder both share', async () => {
    const { url, cookie, ids } = await serverWith(1)
    await opened(url, ids[0]!, cookie)
    const account = await ownerId()
    const { value } = await ask(url, ids[0]!, cookie, { op: 'create', account })
    const dir = await folderOf((value as { navigate: string }).navigate.split('/')[2]!)
    await writeFile(join(dir, '.lock'), '104\nlaptop-id\n0 kernel\n笔记本\n')
    const refused = { error: { code: 'refused', message: '「笔记本」可能正在使用这个项目' } }
    expect(await ask(url, ids[0]!, cookie, { op: 'rename', account, dir, name: '海报' })).toEqual(refused)
    expect(await ask(url, ids[0]!, cookie, { op: 'removeEmpty', account, dir })).toEqual(refused)
    expect(existsSync(join(dir, 'project.json'))).toBe(true)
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

  it('recovers a trash move on either side of the rename and keeps ambiguous entries through listings and restarts', async () => {
    const { url, cookie, ids } = await serverWith(5)
    const account = await ownerId()
    const guest = await member(url, cookie, '小红')
    const memberId = ((await accounts()) as { id: string }[])[1]!.id
    await stop(running[0]!)
    const file = join(root, 'projects.json')
    const { projects } = JSON.parse(await readFile(file, 'utf8')) as { projects: ProjectEntry[] }
    const [before, after, both, neither] = projects.slice(1) as [ProjectEntry, ProjectEntry, ProjectEntry, ProjectEntry]
    for (const project of [before, after, both, neither]) {
      project.trashed = `${basename(project.folder)}-20990101000000`
      project.members.push({ account: memberId, role: 'edit' })
    }
    const trash = join(root, dirname(before.folder), '.trash')
    await mkdir(trash)
    await rename(join(root, after.folder), join(trash, after.trashed!))
    await mkdir(join(trash, both.trashed!))
    await writeFile(join(trash, both.trashed!, 'project.json'), await readFile(join(root, both.folder, 'project.json')))
    await rename(join(root, neither.folder), join(root, 'detached'))
    await writeFile(file, JSON.stringify({ projects }))

    const reopen = async () => {
      const again = await start()
      await opened(again.url, ids[0]!, cookie)
      const listed = await ask(again.url, ids[0]!, cookie, { op: 'list', account })
      expect(listed.value).toMatchObject([{ dir: await folderOf(ids[0]!) }, { dir: join(root, before.folder), shared: true }])
      expect(await folderOf(after.id)).toBe(join(trash, after.trashed!))
      const saved = JSON.parse(await readFile(file, 'utf8')) as { projects: ProjectEntry[] }
      expect(saved.projects).toEqual(expect.arrayContaining([both, neither]))
      return again
    }
    await stop(await reopen())
    const again = await reopen()
    expect((await opened(again.url, before.id, guest)).heard.project).toBe(join(root, before.folder))
    expect(await ask(again.url, ids[0]!, cookie, { op: 'restore', account, batch: after.trashed })).toEqual({ value: null })
    expect((await opened(again.url, after.id, guest)).heard.project).toBe(join(root, after.folder))
  })

  it('waits for a new project to finish before restoring one under the same name', async () => {
    const { url, cookie, ids } = await serverWith(1, 8, ['projects/未命名项目'])
    const [a, b] = ids as [string, string]
    const account = await ownerId()
    const dir = await folderOf(b)
    await opened(url, a, cookie)
    const { value } = await ask(url, a, cookie, { op: 'trash', account, dir })
    const release = holdWrites('project.json')
    const making = ask(url, a, cookie, { op: 'create', account })
    await vi.waitUntil(() => saving.waiting === 1)
    const restore = { op: 'restore', account, batch: (value as { batch: string }).batch }
    const sent = await post(url, `/p/${a}/ask?sent`, cookie, JSON.stringify(restore))
    const restored = sent.json() as ReturnType<typeof ask>
    // The list follows the restore over IPC while the new project's first save is still pending.
    const during = await ask(url, a, cookie, { op: 'list', account })
    release()
    const made = (await making).value as { navigate: string }
    expect(await restored).toEqual({ value: null })
    expect(during.value).toMatchObject([{ dir: await folderOf(a) }])
    expect(await folderOf(made.navigate.split('/')[2]!)).toBe(dir)
    expect(await folderOf(b)).toBe(`${dir} 2`)
  })

  it('keeps a restore retryable with its links when another folder takes the destination just before the rename', async () => {
    const { url, cookie, ids } = await serverWith(2)
    const [a, b] = ids as [string, string]
    const account = await ownerId()
    const dir = await folderOf(b)
    const links = join(root, 'kernels', b, 'shares')
    const shares = new Shares(links, () => undefined)
    await shares.load()
    const share = await shares.create(dir, '作品', [])
    await opened(url, a, cookie)
    const { value } = await ask(url, a, cookie, { op: 'trash', account, dir })
    const restore = { op: 'restore', account, batch: (value as { batch: string }).batch }
    await mkdir(dir)
    trashing.restoring = async (to) => {
      await mkdir(to)
      await writeFile(join(to, 'keep'), 'other project')
    }
    expect((await ask(url, a, cookie, restore)).error).toBeDefined()
    expect(await ask(url, a, cookie, restore)).toEqual({ value: null })
    expect(await readFile(join(`${dir} 2`, 'keep'), 'utf8')).toBe('other project')
    expect(await folderOf(b)).toBe(`${dir} 3`)
    const restored = new Shares(links, () => undefined)
    await restored.load()
    expect(restored.list(`${dir} 3`)).toEqual([share])
  })

  it('recovers the exact free name chosen by a restore interrupted just after the rename', async () => {
    const { url, cookie, ids } = await serverWith(2)
    const [a, b] = ids as [string, string]
    const account = await ownerId()
    const dir = await folderOf(b)
    await opened(url, a, cookie)
    const { value } = await ask(url, a, cookie, { op: 'trash', account, dir })
    await mkdir(dir)
    const file = join(root, 'projects.json')
    let interrupted = ''
    trashing.moved = async () => {
      interrupted = await readFile(file, 'utf8')
    }
    expect(await ask(url, a, cookie, { op: 'restore', account, batch: (value as { batch: string }).batch })).toEqual({ value: null })
    await stop(running[0]!)
    await writeFile(file, interrupted)
    const again = await start()
    expect((await opened(again.url, b, cookie)).heard.project).toBe(`${dir} 2`)
    expect(await readdir(dir)).toEqual([])
  })

  it('lists a project consistently while its folder moves into the trash and back, before the index write', async () => {
    const { url, cookie, ids } = await serverWith(2)
    const [a, b] = ids as [string, string]
    const account = await ownerId()
    const dir = await folderOf(b)
    await opened(url, a, cookie)
    const moving = async (operation: object) => {
      let list: ReturnType<typeof ask> | undefined
      trashing.moved = async () => {
        const sent = await post(url, `/p/${a}/ask?sent`, cookie, JSON.stringify({ op: 'list', account }))
        list = sent.json() as ReturnType<typeof ask>
        // This reply means the preceding list has reached the gateway over the same IPC channel.
        await ask(url, a, cookie, { op: 'people' })
      }
      const result = await ask(url, a, cookie, operation)
      return { result, listed: (await list)?.value }
    }
    const moved = await moving({ op: 'trash', account, dir })
    const first = { dir: await folderOf(a) }
    expect(moved.listed).toMatchObject([first])
    const back = await moving({ op: 'restore', account, batch: (moved.result.value as { batch: string }).batch })
    expect(back.listed).toMatchObject([first, { dir }])
    expect((await opened(url, b, cookie)).heard.project).toBe(dir)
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

  it.each<[string, string, number, boolean?]>([
    ['trash', 'its own kernel', 1],
    ['trash', 'its own kernel, from a moment after the ask,', 1, true],
    ['trash', 'the kernel of another', 0],
    ['forget', 'its own kernel', 1],
  ])('refuses to %s a project while %s exports it, which stopping that or moving the folder would cut off', async (op, _, by, late) => {
    const { url, cookie, ids } = await serverWith(2)
    const [a, b] = ids as [string, string]
    await opened(url, a, cookie)
    await opened(url, b, cookie)
    const account = await ownerId()
    const dir = await realpath(join(root, 'people', account, 'projects', `项目${b}`))
    const begins = async () => {
      await reportBusy(url, ids[by]!, cookie, { exports: [dir] })
      // A kernel's reports and asks reach the gateway in order.
      await ask(url, ids[by]!, cookie, { op: 'person', account })
    }
    if (late) trashing.meanwhile = begins
    else await begins()
    const { error } = await ask(url, a, cookie, { op, account, dir })
    expect([error, existsSync(dir), shutDown(b)]).toEqual([{ code: 'refused', message: '请等待导出完成' }, true, false])
    // Still on the list, it opens as before.
    expect((await get(url, `/p/${b}/`, cookie, PAGE)).status).toBe(200)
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

  it.each([
    ['deletes it and takes it off the index and the list', [], 'as made', false],
    ['keeps one with a card', [{ id: 'n', type: 'note', position: { x: 0, y: 0 }, params: {} }], 'as made', true],
    ['keeps one renamed since', [], 'renamed', true],
    ['keeps one shared with a member, who may open it', [], 'shared', true],
    ['keeps one outside their projects folder', [], 'elsewhere', true],
  ] as const)('asked to delete an empty project left for the sample %s', async (_, nodes, since, kept) => {
    const { url, cookie, ids } = await serverWith(1)
    const [a] = ids as [string]
    await opened(url, a, cookie)
    const owner = await ownerId()
    const home = join(root, 'people', owner)
    const dir = join(home, ...(since === 'elsewhere' ? [] : ['projects']), '未命名项目')
    if (since === 'elsewhere') await mkdir(dir)
    const { value } = await ask(
      url,
      a,
      cookie,
      since === 'elsewhere' ? { op: 'open', account: owner, dir } : { op: 'create', account: owner },
    )
    const id = (value as { navigate: string }).navigate.split('/')[2]!
    const document = { nodes: Object.fromEntries(nodes.map((n) => [n.id, n])), edges: {} }
    await writeFile(join(dir, 'project.json'), JSON.stringify({ version: FORMAT, app: '1.2.3', name: '未命名项目', document }))
    if (since === 'renamed') await ask(url, a, cookie, { op: 'rename', account: owner, dir, name: '海报' })
    if (since === 'shared') {
      await member(url, cookie, '小红')
      const red = ((await accounts()) as { id: string; name: string }[]).find((p) => p.name === '小红')!.id
      await callGateway(url, cookie, 'projects.share', id, red, 'edit')
    }
    expect(await ask(url, a, cookie, { op: 'removeEmpty', account: owner, dir })).toEqual({ value: null })
    const listed = ((await ask(url, a, cookie, { op: 'list', account: owner })).value as { dir: string }[]).map((p) => p.dir)
    expect([existsSync(dir), listed.includes(dir), (await get(url, `/p/${id}/`, cookie, PAGE)).status !== 404]).toEqual([kept, kept, kept])
  })

  it('has a project follow its folder, with its address, its people, its share links and its place among theirs', async () => {
    const { url, cookie, ids } = await serverWith(2)
    const [a, b] = ids as [string, string]
    const red = await member(url, cookie, '小红')
    const [owner, redId] = ((await accounts()) as { id: string }[]).map((person) => person.id) as [string, string]
    await callGateway(url, cookie, 'projects.share', b, redId, 'edit')
    const from = join(root, 'people', owner, 'projects', `项目${b}`)
    const to = join(root, 'people', owner, '海边')
    const kept = async () => {
      const shares = new Shares(join(root, 'kernels', b, 'shares'), () => undefined)
      await shares.load()
      return shares
    }
    const picture = { name: '灯塔', asset: `${'a'.repeat(64)}.png`, width: 40, height: 30 }
    const share = await (await kept()).create(from, '作品', [picture])
    const recent = async () => (JSON.parse(await readFile(join(root, 'people', redId, 'prefs.json'), 'utf8')) as Person).recentProjects
    await opened(url, b, red)
    await vi.waitFor(async () => expect(await recent()).toEqual([from]))
    await opened(url, a, cookie)
    await rename(from, to)

    const { value } = await ask(url, a, cookie, { op: 'open', account: owner, dir: to, missing: from })
    expect(value).toEqual({ navigate: `/p/${b}/` })
    expect(await readFile(join(root, 'kernels', b, 'shut-down'), 'utf8')).toBe('阿明 重新定位了这个项目')
    expect((await opened(url, b, red)).heard.project).toBe(to)
    expect((await kept()).list(to).map(({ id }) => id)).toEqual([share.id])
    expect(await recent()).toEqual([to])
  })

  it('has the share links and the runs of a project follow it as it is restored under another name', async () => {
    const { url, cookie, ids } = await serverWith(2)
    const [a, b] = ids as [string, string]
    await opened(url, a, cookie)
    const owner = await ownerId()
    const from = join(root, 'people', owner, 'projects', `项目${b}`)
    const data = join(root, 'kernels', b)
    const kept = async (project: string) => {
      const shares = new Shares(join(data, 'shares'), () => undefined)
      await shares.load()
      return { shares, runs: await KeptRuns.open(KeptRuns.fileOf(data, project), (error) => expect.fail(String(error))) }
    }
    const failure = { node: 'a', kind: 'generate' as const, message: '显存不足' }
    await mkdir(join(data, 'runs'), { recursive: true })
    const before = await kept(from)
    const share = await before.shares.create(from, '作品', [])
    await before.runs.fail([failure])
    const { value } = await ask(url, a, cookie, { op: 'trash', account: owner, dir: from })
    await mkdir(from)
    await ask(url, a, cookie, { op: 'restore', account: owner, batch: (value as { batch: string }).batch })
    const to = `${from} 2`
    const { shares, runs } = await kept(to)
    expect([existsSync(join(to, 'project.json')), shares.list(to), runs.failures()]).toEqual([true, [share], [failure]])
  })

  it.each([
    ['opens another project of theirs, picked by mistake, as itself', 0, false, 0],
    ['opens it where it was once it is back there', 1, true, 2],
  ])('asked to open one whose folder is gone in another folder %s, and keeps both', async (_, given, back, to) => {
    const { url, cookie, ids } = await serverWith(3)
    await opened(url, ids[0]!, cookie)
    const owner = await ownerId()
    const at = (i: number) => join(root, 'people', owner, 'projects', `项目${ids[i]}`)
    if (!back) await rm(at(2), { recursive: true })
    const { value } = await ask(url, ids[0]!, cookie, { op: 'open', account: owner, dir: at(given), missing: at(2) })
    expect(value).toEqual({ navigate: `/p/${ids[to]}/` })
    const listed = ((await ask(url, ids[0]!, cookie, { op: 'list', account: owner })).value as { dir: string }[]).map((p) => p.dir)
    expect(listed).toEqual([at(0), at(1), at(2)])
  })

  it('takes a project removed from the list off the index, leaving its folder', async () => {
    const { url, cookie, ids } = await serverWith(2)
    const [a, b] = ids as [string, string]
    await opened(url, a, cookie)
    const owner = await ownerId()
    const projects = join(root, 'people', owner, 'projects')
    expect(await ask(url, a, cookie, { op: 'forget', account: owner, dir: join(projects, `项目${b}`) })).toEqual({ value: null })
    expect(await ask(url, a, cookie, { op: 'list', account: owner })).toEqual({
      value: [{ dir: join(projects, `项目${a}`), name: `项目${a}` }],
    })
    expect(existsSync(join(projects, `项目${b}`))).toBe(true)
  })

  it("lists as elsewhere the projects outside the person's own projects folder, wherever they moved it", async () => {
    const { url, cookie, ids } = await serverWith(1)
    await opened(url, ids[0]!, cookie)
    const owner = await ownerId()
    const home = join(root, 'people', owner)
    await mkdir(join(home, '作品'))
    await ask(url, ids[0]!, cookie, { op: 'patch', account: owner, patch: { projects: join(home, '作品') } })
    await ask(url, ids[0]!, cookie, { op: 'create', account: owner })
    await mkdir(join(home, '别处'))
    await ask(url, ids[0]!, cookie, { op: 'open', account: owner, dir: join(home, '别处') })
    expect((await ask(url, ids[0]!, cookie, { op: 'list', account: owner })).value).toEqual([
      { dir: join(home, 'projects', `项目${ids[0]}`), name: `项目${ids[0]}`, elsewhere: true },
      { dir: join(home, '作品', '未命名项目'), name: '未命名项目' },
      { dir: join(home, '别处'), name: '别处', elsewhere: true },
    ])
    expect(existsSync(join(home, '别处', 'project.json'))).toBe(true)
  })
})

/** The owner signed in on a gateway started anew: its address and their cookie. */
async function signedInOwner(app = false): Promise<{ url: string; cookie: string }> {
  const { url } = await start()
  const { link, code } = await ownerInvite()
  if (app) return { url, cookie: `picreation=${await redeemedByApp(link, code)}` }
  return { url, cookie: (await redeem(link, code)).headers.get('set-cookie')!.split(';')[0]! }
}

/** The token of a desktop app that redeems an invite, as any program may that says it is one. */
const redeemedByApp = async (link: string, code: string): Promise<string> => {
  const answer = await fetch(link, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-picreation-client': 'desktop' },
    body: JSON.stringify({ code, name: '笔记本', kind: 'desktop' }),
  })
  return ((await answer.json()) as { token: string }).token
}

/** Calls the gateway's own `name` as the device holding `cookie`, as its page does. */
async function callGateway(url: string, cookie: string, name: string, ...args: unknown[]): Promise<{ status: number; body: unknown }> {
  const answer = await fetch(new URL(`/gateway/rpc/${name}`, url), {
    method: 'POST',
    headers: { cookie, 'x-picreation-client': 'tab-1' },
    body: JSON.stringify(args),
  })
  return { status: answer.status, body: await answer.json() }
}

/** A member `name` the owner holding `owner` invited, signed in with the invite: their cookie. */
async function member(url: string, owner: string, name: string): Promise<string> {
  const { invite } = (await callGateway(url, owner, 'members.invite', name)).body as { invite: { path: string; code: string } }
  return (await redeem(new URL(invite.path, url).href, invite.code)).headers.get('set-cookie')!.split(';')[0]!
}

/**
 * The gateway's event stream of the device holding `cookie`: `next` waits for the next event on `channel`, and
 * `passed` is what the stream told before it.
 */
async function gatewayEvents(url: string, cookie: string, headers: Record<string, string> = { cookie }) {
  const reader = (await fetch(new URL('/gateway/events', url), { headers })).body!.getReader()
  let text = ''
  return {
    passed: '',
    close: () => reader.cancel(),
    async next<T>(channel: string): Promise<T> {
      for (;;) {
        const found = new RegExp(`event: ${channel}\\ndata: (.*)\\n\\n`).exec(text)
        if (found) {
          this.passed = text.slice(0, found.index)
          text = text.slice(found.index + found[0].length)
          return JSON.parse(found[1]!) as T
        }
        const { value, done } = await reader.read()
        if (done) throw new Error('the stream ended')
        text += new TextDecoder().decode(value)
      }
    },
  }
}

/** A new browser asking to join with `code` on the join page. */
const asksToJoin = (url: string, code: string) =>
  fetch(new URL('/join', url), {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: new URL(url).origin },
    body: new URLSearchParams([...[...code].map((digit) => ['code', digit]), ['name', '平板']]),
  })

/** A pairing code of the device holding `cookie`, and the join of a new browser that typed it, with the cookie it waits with. */
async function joining(url: string, cookie: string) {
  const stream = await gatewayEvents(url, cookie)
  const { code } = (await callGateway(url, cookie, 'devices.pairStart')).body as { code: string }
  const waiting = (await asksToJoin(url, code)).headers.get('set-cookie')!.split(';')[0]!
  return { code, waiting, join: await stream.next<{ id: string; name: string; kind: string }>('join') }
}

/** The desktop app's main process pairing with `code`, with `headers` besides its own. */
const desktopPairs = (url: string, code: string, headers: Record<string, string> = {}) =>
  fetch(new URL('/pair', url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-picreation-client': 'desktop', ...headers },
    body: JSON.stringify({ code, name: '笔记本' }),
  })

const EXTENSION = 'chrome-extension://abcdefghijklmnop'

/** The browser extension of the person holding `cookie`, paired once their last project runs: its token, and that project's path. */
async function extension(url: string, cookie: string): Promise<{ token: string; home: string }> {
  const home = (await get(url, '/', cookie)).headers.get('location')!
  await echoed(url, home, cookie, PAGE)
  const stream = await gatewayEvents(url, cookie)
  const { code } = (await callGateway(url, cookie, 'devices.pairStart')).body as { code: string }
  const paired = fetch(new URL('/pair', url), {
    method: 'POST',
    headers: { origin: EXTENSION, 'content-type': 'application/json' },
    body: JSON.stringify({ code, name: 'Chrome 扩展' }),
  })
  await callGateway(url, cookie, 'devices.approve', (await stream.next<{ id: string }>('join')).id)
  return { token: ((await (await paired).json()) as { token: string }).token, home }
}

/** Has the writes of `file` wait until what it answers is called. */
function holdWrites(file: string): () => void {
  const { promise, resolve } = Promise.withResolvers<void>()
  Object.assign(saving, { file, held: promise, waiting: 0 })
  onTestFinished(() => {
    saving.held = null
    resolve()
  })
  return resolve
}

/**
 * A POST to `path` as `cookie`'s, whose body is yet to come once the gateway took it. What sends the body answers with
 * the status it got, or `cut` where the gateway ended it.
 */
async function heldBack(url: string, path: string, cookie: string): Promise<(body: string) => Promise<number | 'cut' | undefined>> {
  const call = request(new URL(path, url), {
    method: 'POST',
    headers: { cookie, 'x-picreation-client': 'tab-1', expect: '100-continue' },
  })
  const answered = (once(call, 'response') as Promise<[IncomingMessage]>).then(
    ([answer]) => answer.resume().statusCode,
    () => 'cut' as const,
  )
  call.flushHeaders()
  // The gateway asks for the body as it takes the request, whose person it looks up at once.
  await once(call, 'continue')
  return (body) => {
    call.end(body)
    return answered
  }
}

/** The sites call `name` of the extension holding `token`, with `args`. */
const sitesCall = (url: string, token: string, name: string, args: unknown[] = []) =>
  fetch(new URL(`/rpc/${name}`, url), {
    method: 'POST',
    headers: { origin: EXTENSION, authorization: `Bearer ${token}` },
    body: JSON.stringify(args),
  })

describe("a server's members and their devices", () => {
  it('lets a member in with their invite, with what a member may do', async () => {
    const { url, cookie: owner } = await signedInOwner()
    const cookie = await member(url, owner, '小红')
    expect((await callGateway(url, cookie, 'me')).body).toMatchObject({ account: { name: '小红' }, role: 'member', server: '测试服务器' })
    const { heard } = await echoed(url, (await get(url, '/', cookie)).headers.get('location')!, cookie, PAGE)
    expect(JSON.parse(heard.headers['x-picreation-principal']!)).toMatchObject({ scopes: ['view', 'edit', 'run', 'own'] })
    for (const [call, args] of [
      ['members.list', []],
      ['server.settings', []],
      ['server.saveSettings', [{ idleProjectMinutes: 1 }]],
    ] as const)
      expect((await callGateway(url, cookie, call, ...args)).status).toBe(403)
  })

  it('tells the owner’s pages that a member redeemed their invite, with the device it signed in', async () => {
    const { url, cookie: owner } = await signedInOwner()
    const events = await gatewayEvents(url, owner)
    const { invite } = (await callGateway(url, owner, 'members.invite', '小红')).body as { invite: { path: string; code: string } }
    await events.next('members')
    await redeem(new URL(invite.path, url).href, invite.code)
    const red = (await events.next<{ name: string; invited?: number; devices: unknown[] }[]>('members')).find((m) => m.name === '小红')
    expect([red?.invited, red?.devices.length]).toEqual([undefined, 1])
  })

  it('tells the owner a new member is online as soon as their page opens, with what their folder holds', async () => {
    const { url, cookie: owner } = await signedInOwner()
    const events = await gatewayEvents(url, owner)
    const cookie = await member(url, owner, '小红')
    const id = ((await accounts()) as { id: string; name: string }[]).find((a) => a.name === '小红')!.id
    await writeFile(join(root, 'people', id, 'picture.png'), Buffer.alloc(1234))
    const listed = async () =>
      ((await callGateway(url, owner, 'members.list')).body as { id: string; online: boolean; disk: number }[]).find((m) => m.id === id)
    expect(await listed()).toMatchObject({ online: false, disk: 1234 })
    await events.next('members')
    await events.next('members')
    const memberEvents = await gatewayEvents(url, cookie)
    const changed = await events.next<{ id: string; online: boolean }[]>('members')
    expect(changed.find((m) => m.id === id)).toMatchObject({ online: true })
    expect(await listed()).toMatchObject({ online: true })
    await memberEvents.close()
    const left = await events.next<{ id: string; online: boolean }[]>('members')
    expect(left.find((m) => m.id === id)).toMatchObject({ online: false })
  })

  it('tells an owner when a member who opened first leaves', async () => {
    const { url, cookie: owner } = await signedInOwner()
    const cookie = await member(url, owner, '小红')
    const id = ((await accounts()) as { id: string; name: string }[]).find((account) => account.name === '小红')!.id
    const memberEvents = await gatewayEvents(url, cookie)
    const ownerEvents = await gatewayEvents(url, owner)
    const joined = await ownerEvents.next<{ id: string; online: boolean }[]>('members')
    expect(joined.find((account) => account.id === id)).toMatchObject({ online: true })
    await memberEvents.close()
    const left = await ownerEvents.next<{ id: string; online: boolean }[]>('members')
    expect(left.find((account) => account.id === id)).toMatchObject({ online: false })
  })

  it('lists what a person’s folder holds a minute after it last did, as their pictures add to it', async () => {
    const { url, cookie: owner } = await signedInOwner()
    await member(url, owner, '小红')
    const id = ((await accounts()) as { id: string; name: string }[]).find((a) => a.name === '小红')!.id
    const disk = async () =>
      ((await callGateway(url, owner, 'members.list')).body as { id: string; disk: number }[]).find((m) => m.id === id)?.disk
    await disk()
    await writeFile(join(root, 'people', id, 'picture.png'), Buffer.alloc(1234))
    ahead += MINUTE
    expect(await disk()).toBe(1234)
  })

  it.each([
    ['a file', (at: string) => writeFile(at, Buffer.alloc(99))],
    [
      'a folder',
      (at: string) => mkdir(join(at, '草稿'), { recursive: true }).then(() => writeFile(join(at, '草稿', 'a.png'), Buffer.alloc(99))),
    ],
  ])("lists everyone though %s goes from a person's folder while it is measured", async (_, make) => {
    const { url, cookie: owner } = await signedInOwner()
    await member(url, owner, '小红')
    const id = ((await accounts()) as { id: string; name: string }[]).find((a) => a.name === '小红')!.id
    await writeFile(join(root, 'people', id, 'picture.png'), Buffer.alloc(1234))
    await make(join(root, 'people', id, 'picture.png.1f2e.vanishing'))
    const { status, body } = await callGateway(url, owner, 'members.list')
    expect([status, (body as { id: string; disk: number }[]).find((m) => m.id === id)?.disk]).toEqual([200, 1234])
  })

  it('links an invite to the gateway’s own loopback port when the owner’s page is reached through a tunnel on another', async () => {
    const { url, cookie: owner } = await signedInOwner()
    const piped = new Set<Socket>()
    const tunnel = createServer((socket) => {
      const gateway = connect(Number(new URL(url).port), '127.0.0.1')
      piped.add(socket).add(gateway)
      socket.pipe(gateway).pipe(socket)
    })
    await new Promise<void>((resolve) => tunnel.listen(0, '127.0.0.1', resolve))
    try {
      const through = `http://127.0.0.1:${(tunnel.address() as { port: number }).port}/`
      const { invite } = (await callGateway(through, owner, 'members.invite', '小红')).body as { invite: { path: string; origin?: string } }

      expect(new URL(invite.path, invite.origin).origin).toBe(new URL(url).origin)
    } finally {
      for (const socket of piped) socket.destroy()
      await new Promise((resolve) => tunnel.close(resolve))
    }
  })

  it('answers a device that removes itself, and lets it in no more', async () => {
    const { url, cookie } = await signedInOwner()
    const [own] = (await callGateway(url, cookie, 'devices.list')).body as { id: string }[]
    expect((await callGateway(url, cookie, 'devices.remove', own!.id)).status).toBe(200)
    expect((await callGateway(url, cookie, 'me')).status).toBe(401)
  })

  it("never lets one person list, remove or let in another's devices", async () => {
    const { url, cookie: a } = await signedInOwner()
    const b = await member(url, a, '小红')
    const [own] = (await callGateway(url, a, 'devices.list')).body as { id: string }[]
    expect(((await callGateway(url, b, 'devices.list')).body as { id: string }[]).map((d) => d.id)).not.toContain(own!.id)
    expect((await callGateway(url, b, 'devices.remove', own!.id)).status).toBe(404)
    const { join } = await joining(url, a)
    expect((await callGateway(url, b, 'devices.approve', join.id)).status).toBe(404)
    expect((await get(url, '/', a)).status).toBe(302)
  })

  it.each([
    ['approved signs it in', 'devices.approve', [302]],
    ['rejected leaves it out', 'devices.reject', []],
  ])('tells the person a new device asks to join, which %s', async (_, decision, statuses) => {
    const { url, cookie } = await signedInOwner()
    const { waiting, join } = await joining(url, cookie)
    expect(join).toMatchObject({ name: '平板', kind: 'browser' })
    expect(await (await get(url, '/join', waiting)).text()).toContain('等待批准')
    await callGateway(url, cookie, decision, join.id)
    const answer = await get(url, '/join', waiting)
    const token = /picreation=(pd_[^;]+)/.exec(answer.headers.get('set-cookie') ?? '')?.[1]
    expect(token === undefined ? [] : [(await get(url, '/', `picreation=${token}`)).status]).toEqual(statuses)
  })

  it('pairs a desktop app with a code from a signed-in device, once that device approves, as a desktop device', async () => {
    const { url, cookie } = await signedInOwner()
    const stream = await gatewayEvents(url, cookie)
    const { code } = (await callGateway(url, cookie, 'devices.pairStart')).body as { code: string }
    const paired = desktopPairs(url, code)
    await callGateway(url, cookie, 'devices.approve', (await stream.next<{ id: string }>('join')).id)
    const { token, account } = (await (await paired).json()) as { token: string; account: { role: string } }
    const devices = (await callGateway(url, cookie, 'devices.list')).body as { id: string; kind: string }[]
    expect([account.role, devices.find((d) => token.startsWith(`pd_${d.id}_`))?.kind]).toEqual(['owner', 'desktop'])
  })

  it.each([
    ['from a page of the server', (url: string) => ({ origin: new URL(url).origin }), (code: string) => code],
    ['with a wrong code', () => ({}), (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0')],
  ])('refuses a desktop pairing %s', async (_, headers, typed) => {
    const { url, cookie } = await signedInOwner()
    const { code } = (await callGateway(url, cookie, 'devices.pairStart')).body as { code: string }
    const answer = await desktopPairs(url, typed(code), headers(url))
    expect([answer.ok, ((await callGateway(url, cookie, 'devices.list')).body as unknown[]).length]).toEqual([false, 1])
  })

  /** How the owner signs out the member's device, of the member's two devices or of their one (`last`). */
  type SignOut = 'removeDevice' | 'last' | 'members.disable' | 'members.delete'

  it.each<[string, 'cookie' | 'bearer' | undefined, SignOut, string, string[] | undefined]>([
    [
      'a browser whose device the owner removed is told so, and pairs again',
      'cookie',
      'removeDevice',
      '此设备已被移除',
      ['/join', '重新配对'],
    ],
    [
      'a desktop window whose device the owner removed is told so, offered no pairing, which it cannot do',
      'bearer',
      'removeDevice',
      '此设备已被移除',
      undefined,
    ],
    [
      'a browser whose last device the owner removed is told to ask the owner, with no device left to pair it',
      'cookie',
      'last',
      '此设备已被移除',
      undefined,
    ],
    ['a member the owner disabled is told so', 'cookie', 'members.disable', '你的账号已被所有者停用', undefined],
    ['a member the owner deleted is told so', 'cookie', 'members.delete', '你的账号已被所有者删除', undefined],
    ['a browser that never signed in needs an invite', undefined, 'removeDevice', '需要邀请', ['/join', '我已有账号']],
  ])('a page at / without a device: %s', async (_, carried, signOut, title, link) => {
    const { url, cookie: owner } = await signedInOwner()
    let cookie = ''
    if (carried) {
      cookie = await member(url, owner, '小红')
      const [device] = (await callGateway(url, cookie, 'devices.list')).body as { id: string }[]
      const id = ((await accounts()) as { id: string; name: string }[]).find((a) => a.name === '小红')!.id
      if (signOut === 'removeDevice') {
        const { path, code } = (await callGateway(url, owner, 'members.reinvite', id)).body as { path: string; code: string }
        await redeem(new URL(path, url).href, code)
      }
      if (signOut === 'removeDevice' || signOut === 'last') await callGateway(url, owner, 'members.removeDevice', device!.id)
      else await callGateway(url, owner, signOut, id)
    }
    const bearer = carried === 'bearer' && { authorization: `Bearer ${cookie.split('=')[1]}` }
    const page = await get(url, '/', bearer ? '' : cookie, { ...PAGE, ...bearer })
    const html = await page.text()
    expect([page.status, /<h1>(.*?)<\/h1>/.exec(html)?.[1], /<a href="([^"]*)"[^>]*>(.*?)<\/a>/.exec(html)?.slice(1)]).toEqual([
      401,
      title,
      link,
    ])
  })

  it('gives a waiting join up on 取消, forgetting its cookie and back at the page that takes the code', async () => {
    const { url, cookie } = await signedInOwner()
    const { waiting } = await joining(url, cookie)
    const cancelled = await fetch(new URL('/join?cancel', url), {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: waiting, origin: new URL(url).origin },
    })
    expect([cancelled.status, cancelled.headers.get('location'), cancelled.headers.get('set-cookie')]).toEqual([
      303,
      '/join',
      expect.stringMatching(/^picreation-join=; .*Max-Age=0$/),
    ])
    // Kept by a browser that did not let it go, the cookie waits for nothing.
    expect(await (await get(url, '/join', waiting)).text()).toContain('请求加入')
  })

  it('lists no device for a join given up once approved, before its browser took the device', async () => {
    const { url, cookie } = await signedInOwner()
    const { waiting, join } = await joining(url, cookie)
    const events = await gatewayEvents(url, cookie)
    await callGateway(url, cookie, 'devices.approve', join.id)
    expect(await events.next<unknown[]>('devices')).toHaveLength(2)
    await fetch(new URL('/join?cancel', url), {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: waiting, origin: new URL(url).origin },
    })
    expect(await events.next<unknown[]>('devices')).toHaveLength(1)
  })

  it('sends a device removed from another nothing more before its stream ends, and the other its devices', async () => {
    const { url, cookie: a } = await signedInOwner()
    const { waiting, join } = await joining(url, a)
    await callGateway(url, a, 'devices.approve', join.id)
    const b = `picreation=${/picreation=(pd_[^;]+)/.exec((await get(url, '/join', waiting)).headers.get('set-cookie') ?? '')![1]}`
    const [seenByA, seenByB] = [await gatewayEvents(url, a), await gatewayEvents(url, b)]
    const listed = (await callGateway(url, a, 'devices.list')).body as { id: string; current?: true }[]
    // Read as the gateway writes it: a write just before the stream is destroyed may never reach the other end.
    const written = vi.spyOn(ServerResponse.prototype, 'write')
    onTestFinished(() => written.mockRestore())
    await callGateway(url, a, 'devices.remove', listed.find((d) => !d.current)!.id)
    const toB = written.mock.contexts.flatMap((res, i) =>
      (res as ServerResponse).req.headers.cookie === b ? [String(written.mock.calls[i]![0])] : [],
    )
    await expect(seenByB.next('devices')).rejects.toThrow()
    expect([toB.filter((text) => text.startsWith('event:')), await seenByA.next<unknown[]>('devices')]).toEqual([[], [expect.anything()]])
  })

  it('signs a join in only for the secret its browser holds, not for its code typed again', async () => {
    const { url, cookie } = await signedInOwner()
    const { code, waiting, join } = await joining(url, cookie)
    expect((await asksToJoin(url, code)).status).toBe(400)
    await callGateway(url, cookie, 'devices.approve', join.id)
    // The id and a secret of the right length, but not the join's.
    const forged = `${waiting.slice(0, waiting.indexOf('_') + 1)}${'A'.repeat(43)}`
    expect((await get(url, '/join', forged)).headers.get('set-cookie') ?? '').not.toMatch(/picreation=pd_/)
    expect((await get(url, '/join', waiting)).headers.get('set-cookie')).toMatch(/picreation=pd_/)
  })

  it("passes the browser extension's sites calls to its person's last project, as them with sites alone", async () => {
    const { url, cookie } = await signedInOwner()
    const { token, home } = await extension(url, cookie)
    const answer = await sitesCall(url, token, 'siteRules')
    const heard = (await answer.json()) as { url: string; headers: Record<string, string> }
    expect([answer.headers.get('access-control-allow-origin'), heard.url]).toEqual([EXTENSION, `${home}rpc/siteRules`])
    expect(JSON.parse(heard.headers['x-picreation-principal']!)).toMatchObject({
      account: { id: await ownerId() },
      scopes: ['sites'],
      serverOwner: true,
    })
    expect((await get(url, '/', `picreation=${token}`)).status).toBe(401)
  })

  it.each([
    ['the owner', 'downloadModel', 200],
    ['the owner', 'siteOffer', 200],
    // Which the member's kernel on the server keeps as a request for the owner to approve.
    ['a member', 'downloadModel', 200],
    ['a member', 'captureDownload', 403],
    // A model page read, as their page reads one in 获取模型, whose download is then such a request.
    ['a member', 'siteStep', 200],
    ['a member', 'siteOffer', 200],
    ['a member', 'siteRules', 200],
  ])("answers %s's extension calling %s with %i, as a member downloads only with the owner's approval", async (who, call, status) => {
    const { url, cookie: owner } = await signedInOwner()
    const { token } = await extension(url, who === 'a member' ? await member(url, owner, '小红') : owner)
    expect((await sitesCall(url, token, call)).status).toBe(status)
  })
})

describe("the browser extension's downloads", () => {
  /** Has the kernel the extension's calls reach now (the home project's) stop idle, as the gateway does each minute. */
  async function idle(home: string) {
    const id = home.split('/')[2]!
    ahead += 15 * MINUTE
    vi.advanceTimersByTime(MINUTE)
    await vi.waitFor(() => expect(shutDown(id)).toBe(true))
  }
  /** Has the owner open a second project of theirs in a page, which their extension's calls then reach. */
  async function another(home: string, url: string, cookie: string) {
    const { value } = await ask(url, home.split('/')[2]!, cookie, { op: 'create', account: await ownerId() })
    await opened(url, (value as { navigate: string }).navigate.split('/')[2]!, cookie)
  }
  it.each([
    ['right after', null],
    ['once the kernel it read it on stopped idle', idle],
    ['once the owner opened another project', another],
  ] as const)("downloads the model page the owner's extension read %s", async (_, between) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { url, cookie } = await signedInOwner()
    const { token, home } = await extension(url, cookie)
    const step = (await (await sitesCall(url, token, 'siteStep', ['huggingface', 'https://huggingface.co/a/b', {}])).json()) as {
      offer: { id: string }
    }
    await between?.(home, url, cookie)
    const download = await sitesCall(url, token, 'downloadModel', [{ offer: step.offer.id, files: ['f1'] }])
    expect([download.status, await download.json()]).toEqual([200, { queued: [`download-${step.offer.id}`], already: [] }])
  })

  it("never finds one person's offer for another", async () => {
    const { url, cookie: owner } = await signedInOwner()
    const { token } = await extension(url, owner)
    const step = (await (await sitesCall(url, token, 'siteStep', ['huggingface', 'https://huggingface.co/a/b', {}])).json()) as {
      offer: { id: string }
    }
    const { token: theirs } = await extension(url, await member(url, owner, '小红'))
    expect((await sitesCall(url, theirs, 'downloadModel', [{ offer: step.offer.id, files: ['f1'] }])).status).toBe(404)
  })
})

describe('share links and the disk', () => {
  it("passes a share link to its project's kernel with no one's credentials", async () => {
    const { url, cookie, ids } = await serverWith(1)
    const [a] = ids as [string]
    await opened(url, a, cookie)
    await fetch(new URL(`/p/${a}/shares`, url), {
      method: 'POST',
      headers: { cookie, 'x-picreation-client': 'tab-1' },
      body: JSON.stringify(['k3J9xQ2bLm0p']),
    })
    const { heard } = await echoed(url, '/s/k3J9xQ2bLm0p/data?k=key', '')
    expect(heard.url).toBe(`/p/${a}/s/k3J9xQ2bLm0p/data?k=key`)
    expect([heard.headers['authorization'], heard.headers['x-picreation-principal']]).toEqual([undefined, undefined])
  })

  it.each([
    ["the share page's own origin", (url: string) => new URL(url).origin, 200],
    // What a browser sends for a request of a `no-referrer` page in any mode but fetch's default `cors`.
    ['the origin null', () => 'null', 403],
    ['another site', () => 'https://example.com', 403],
  ])('answers a like posted from %s with %i', async (_, origin, status) => {
    const { url, cookie, ids } = await serverWith(1)
    const [a] = ids as [string]
    await opened(url, a, cookie)
    await fetch(new URL(`/p/${a}/shares`, url), {
      method: 'POST',
      headers: { cookie, 'x-picreation-client': 'tab-1' },
      body: JSON.stringify(['k3J9xQ2bLm0p']),
    })
    const like = await fetch(new URL('/s/k3J9xQ2bLm0p/like?k=key', url), {
      method: 'POST',
      headers: { origin: origin(url), 'content-type': 'application/json' },
      body: JSON.stringify({ picture: 0, liked: true, viewer: 'viewer-one' }),
    })
    expect(like.status).toBe(status)
  })

  it('starts no kernel for a link of no share', async () => {
    const { url } = await serverWith(1)
    expect((await fetch(new URL('/s/k3J9xQ2bLm0p/data?k=key', url))).status).toBe(404)
    expect(existsSync(join(root, 'kernels'))).toBe(false)
  })

  it('refuses uploads while the disk is below the floor, and tells why', async () => {
    const { url, cookie, ids } = await serverWith(1)
    await opened(url, ids[0]!, cookie)
    const upload = () =>
      fetch(new URL(`/p/${ids[0]}/assets`, url), { method: 'POST', headers: { cookie, 'x-picreation-client': 'tab-1' }, body: 'png' })
    expect((await upload()).status).toBe(200)
    // The floor is 2 GiB, whatever the disk's size.
    space = { free: 2 * 2 ** 30 - 1, total: 1000e9 }
    const refused = await upload()
    expect([refused.status, await refused.json()]).toEqual([422, { error: '服务器磁盘空间不足，请所有者腾出空间', code: 'refused' }])
    expect((await callGateway(url, cookie, 'server.disk')).body).toEqual({
      free: 2 * 2 ** 30 - 1,
      total: 1000e9,
      floor: 2 * 2 ** 30,
      low: true,
    })
  })
})

/** Part `n` of `count` of upload `id` for `to`, sent as the page of the device holding `cookie` sends it. */
const putPart = (url: string, cookie: string, id: string, n: number, count: number, to: string, body: string) =>
  fetch(new URL(`/uploads/${id}/${n}?of=${count}&to=${encodeURIComponent(to)}`, url), {
    method: 'PUT',
    headers: { cookie, 'x-picreation-client': 'tab-1' },
    body,
  })

/** The numbers of the parts of upload `id` the gateway has kept for the device holding `cookie`. */
const partsKept = async (url: string, cookie: string, id: string) => (await (await get(url, `/uploads/${id}`, cookie)).json()) as number[]

describe('uploads in parts', () => {
  it('takes up an upload cut off in part 4 again from part 4, and gives the kernel the whole as it was sent', async () => {
    const { url, cookie } = await signedInOwner()
    const home = (await get(url, '/', cookie)).headers.get('location')!
    await echoed(url, home, cookie, PAGE)
    const id = 'a'.repeat(32)
    const parts = ['part0;', 'part1;', 'part2;', 'part3;', 'part4;']
    for (const n of [0, 1, 2, 3]) expect((await putPart(url, cookie, id, n, 5, `${home}assets`, parts[n]!)).status).toBe(204)
    // The connection drops with part 4 half sent.
    await new Promise<void>((resolve) => {
      const { port } = new URL(url)
      const cut = request({
        host: '127.0.0.1',
        port,
        method: 'PUT',
        path: `/uploads/${id}/4?of=5&to=${encodeURIComponent(`${home}assets`)}`,
        headers: { cookie, 'x-picreation-client': 'tab-1', 'content-length': parts[4]!.length },
      })
      cut.on('error', () => resolve())
      cut.write('par', () => setImmediate(() => cut.destroy()))
    })
    await vi.waitFor(async () => expect(await partsKept(url, cookie, id)).toEqual([0, 1, 2, 3]))
    const last = await putPart(url, cookie, id, 4, 5, `${home}assets`, parts[4]!)
    expect(await last.json()).toMatchObject({ method: 'POST', url: `${home}assets`, body: parts.join('') })
    await vi.waitFor(async () => expect(await partsKept(url, cookie, id)).toEqual([]))
  })

  it('refuses the part that completes an upload when the whole would take the disk below the floor', async () => {
    const { url, cookie } = await signedInOwner()
    const home = (await get(url, '/', cookie)).headers.get('location')!
    await echoed(url, home, cookie, PAGE)
    // 10 bytes above the 2 GiB floor: room for either part, not for both.
    space = { free: 2 * 2 ** 30 + 10, total: 1000e9 }
    const id = 'c'.repeat(32)
    expect((await putPart(url, cookie, id, 0, 2, `${home}assets`, 'part0;')).status).toBe(204)
    const last = await putPart(url, cookie, id, 1, 2, `${home}assets`, 'part1;')
    expect([last.status, await last.json()]).toEqual([422, { error: '服务器磁盘空间不足，请所有者腾出空间', code: 'refused' }])
  })

  it.each([
    ['project file', 'projects/import', 65, '项目文件超过 4 GB'],
    ['picture', 'assets', 65, '图片超过 4 GB'],
    ['media file', 'media', 65, '媒体文件超过 4 GB'],
    ['plugin archive', 'plugin-archive', 5, '插件包超过 256 MB'],
  ])('refuses a %s of more parts than the kernel takes as it refuses one sent whole', async (_, to, count, error) => {
    const { url, cookie } = await signedInOwner()
    const home = (await get(url, '/', cookie)).headers.get('location')!
    const first = await putPart(url, cookie, 'd'.repeat(32), 0, count, `${home}${to}`, 'part0;')
    expect([first.status, await first.json()]).toEqual([413, { error, code: 'invalid' }])
  })

  it("gives a plugin archive sent in parts to the project's kernel whole, as the owner", async () => {
    const { url, cookie } = await signedInOwner()
    const home = (await get(url, '/', cookie)).headers.get('location')!
    await echoed(url, home, cookie, PAGE)
    const id = 'e'.repeat(32)
    for (const n of [0, 1]) expect((await putPart(url, cookie, id, n, 3, `${home}plugin-archive`, `part${n};`)).status).toBe(204)
    const heard = (await (await putPart(url, cookie, id, 2, 3, `${home}plugin-archive`, 'part2;')).json()) as {
      method: string
      url: string
      body: string
      headers: Record<string, string>
    }
    expect(heard).toMatchObject({ method: 'POST', url: `${home}plugin-archive`, body: 'part0;part1;part2;' })
    expect(JSON.parse(heard.headers['x-picreation-principal']!)).toMatchObject({ scopes: expect.arrayContaining(['admin']) })
  })

  it('refuses a member the first part of a plugin archive, keeping none of it', async () => {
    const { url, cookie: owner } = await signedInOwner()
    const cookie = await member(url, owner, '小红')
    const home = (await get(url, '/', cookie)).headers.get('location')!
    const id = 'f'.repeat(32)
    expect((await putPart(url, cookie, id, 0, 3, `${home}plugin-archive`, 'part0;')).status).toBe(403)
    expect(await partsKept(url, cookie, id)).toEqual([])
  })

  it("never lets one person add to or list another's upload", async () => {
    const { url, cookie: a } = await signedInOwner()
    const b = await member(url, a, '小红')
    const [homeA, homeB] = await Promise.all([a, b].map(async (cookie) => (await get(url, '/', cookie)).headers.get('location')!))
    const id = 'b'.repeat(32)
    await putPart(url, a, id, 0, 2, `${homeA!}assets`, 'mine')
    expect(await partsKept(url, b, id)).toEqual([])
    expect((await putPart(url, b, id, 1, 2, `${homeA!}assets`, 'theirs')).status).toBe(404)
    expect((await putPart(url, b, id, 0, 2, `${homeB!}assets`, 'theirs')).status).toBe(204)
    expect(await partsKept(url, a, id)).toEqual([0])
    await echoed(url, homeA!, a, PAGE)
    expect(await (await putPart(url, a, id, 1, 2, `${homeA!}assets`, ';also mine')).json()).toMatchObject({ body: 'mine;also mine' })
  })
})

/** The arguments the server's worker was started with, once it has been. */
const workerArgs = () =>
  vi.waitFor(async () => JSON.parse(await readFile(join(root, 'worker', 'args.json'), 'utf8')) as string[], {
    timeout: 4_000,
    interval: 50,
  })

/** The calls the gateway made of the server's worker, in order, by every gateway started on the root. */
const workerCalls = async () =>
  (await readFile(join(root, 'worker', 'calls'), 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { name: string; args: unknown[] })

/** Has the worker say `data` on its event stream, as of `type`. */
async function workerSays(type: string, data: unknown): Promise<void> {
  const { port, token } = JSON.parse(await readFile(join(root, 'worker', 'worker.json'), 'utf8')) as { port: number; token: string }
  const told = await fetch(`http://127.0.0.1:${port}/emit`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ type, data }),
  })
  expect(told.status).toBe(204)
}

describe("the server's worker", () => {
  it('runs its worker never to shut the machine down without gateway.json', async () => {
    await start()
    expect(await workerArgs()).toContain('--no-halt')
  })

  it("has its worker and each project's kernel keep 2 GiB of the disk free", async () => {
    const { url, cookie, ids } = await serverWith(1)
    const { heard } = await opened(url, ids[0]!, cookie)
    for (const args of [await workerArgs(), (heard as unknown as { args: string[] }).args])
      expect(args[args.indexOf('--disk-floor') + 1]).toBe(String(2 * 2 ** 30))
  })

  it("runs its worker and each project's kernel on the plugin catalog it is given", async () => {
    const catalog = join(root, 'catalog.json')
    const { url } = await start({ pluginCatalog: catalog })
    const { link, code } = await ownerInvite()
    const cookie = (await redeem(link, code)).headers.get('set-cookie')!.split(';')[0]!
    const { heard } = await echoed(url, (await get(url, '/', cookie)).headers.get('location')!, cookie, PAGE)
    const args = await workerArgs()
    expect(args[args.indexOf('--plugin-catalog') + 1]).toBe(catalog)
    expect(heard).toMatchObject({ catalog })
  })

  it("runs each project's kernel, and not its worker, with the sample board it is given", async () => {
    const sampleBoard = join(root, 'sample-board.picreation')
    const { url } = await start({ sampleBoard })
    const { link, code } = await ownerInvite()
    const cookie = (await redeem(link, code)).headers.get('set-cookie')!.split(';')[0]!
    const { heard } = await echoed(url, (await get(url, '/', cookie)).headers.get('location')!, cookie, PAGE)
    expect(heard).toMatchObject({ sampleBoard })
    expect(await workerArgs()).not.toContain('--sample-board')
  })

  it("makes each project's kernel a client of the worker that may name the project's people only, the server's owner as such", async () => {
    const { url, cookie, ids } = await serverWith(1)
    const [id] = ids as [string]
    await opened(url, id, cookie)
    const { heard: echo } = await echoed(url, `/p/${id}/rpc/session`, cookie)
    const { worker, workerToken } = echo as unknown as { worker: string; workerToken: string }
    const client = /^pcw_([0-9a-f]{16})_/.exec(workerToken)?.[1]
    expect(worker).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect((await stat(join(root, 'kernels', id, 'worker-token'))).mode & 0o777).toBe(0o600)
    expect(await workerCalls()).toContainEqual({ name: 'clientAccounts', args: [client, [await ownerId()], await ownerId()] })
  })

  it("gives no project's kernel the worker's admin token, and removes the file a gateway before it kept the token in", async () => {
    await writeFile(join(root, 'worker-admin-token'), 'the token of a gateway before')
    const { url, cookie, ids } = await serverWith(1)
    const { heard: echo } = await opened(url, ids[0]!, cookie)
    const { args } = echo as unknown as { args: string[] }
    expect(args).not.toContain('--worker-admin-token-file')
    await expect(stat(join(root, 'worker-admin-token'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('makes the call on the worker a kernel asks for in an owner’s request it is answering, and in none that has ended', async () => {
    const { url, cookie, ids } = await serverWith(1)
    const [id] = ids as [string]
    await opened(url, id, cookie)
    const made = await ask(url, id, cookie, { op: 'worker', request: 'this', name: 'workerHello', args: [] })
    const { heard: echo } = await echoed(url, `/p/${id}/rpc/session`, cookie)
    const ended = await ask(url, id, cookie, { op: 'worker', request: echo.headers['x-picreation-request'], name: 'workerHello', args: [] })
    expect([made.value, ended.error?.code]).toEqual([expect.objectContaining({ bootedAt: expect.any(Number) }), 'forbidden'])
  })

  it("tells a kernel following the worker for an owner's stream to read it anew once the worker's events broke off and came back", async () => {
    const { url, cookie, ids } = await serverWith(1)
    const [id] = ids as [string]
    await opened(url, id, cookie)
    const stream = (await get(url, `/p/${id}/events`, cookie)).body!.getReader()
    try {
      const hello = new TextDecoder().decode((await stream.read()).value)
      const { request } = JSON.parse(/^data: (.*)$/m.exec(hello)![1]!) as { request: string }
      expect(await ask(url, id, cookie, { op: 'workerFollow', request })).toEqual({ value: null })
      const { port, token } = JSON.parse(await readFile(join(root, 'worker', 'worker.json'), 'utf8')) as { port: number; token: string }
      const dropped = await fetch(`http://127.0.0.1:${port}/drop`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })

      expect(dropped.status).toBe(204)
      await vi.waitFor(async () => expect(await heard(id)).toContainEqual({ type: 'worker-started' }), { timeout: 4_000, interval: 50 })
    } finally {
      await stream.cancel()
    }
  })

  it("starts an idle project's kernel again when the plugins the worker lists for the kernels change", async () => {
    const { url, cookie, ids } = await serverWith(1)
    const [id] = ids as [string]
    await opened(url, id, cookie)
    ahead += 11 * MINUTE
    await workerSays('pluginsChanged', null)

    await vi.waitFor(() => expect(shutDown(id)).toBe(true))
    // A call that starts no kernel reaches one: it was started again.
    await echoed(url, `/p/${id}/rpc/session`, cookie)
  })

  it('keeps the machine on while a project exports a film, which the worker knows nothing of', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    await mkdir(join(root, 'worker'), { recursive: true })
    await writeFile(join(root, 'worker', 'gateway.json'), JSON.stringify({ haltAllowed: true, idleMinutes: 15 }))
    const { url, cookie, ids } = await serverWith(1)
    const [id] = ids as [string]
    await opened(url, id, cookie)
    await reportBusy(url, id, cookie, { films: 1 })
    await workerSays('idle', { since: Date.now(), shutdownAt: Date.now() + 15 * MINUTE })
    ahead += 10 * MINUTE

    await vi.waitFor(async () => {
      // The gateway may hear the worker only after a look or two at what goes on.
      vi.advanceTimersByTime(MINUTE)
      expect(await workerCalls()).toContainEqual({ name: 'idleKeep', args: [expect.any(Number)] })
    })
  })

  it('closes the queue, tells every kernel the machine shuts down, and asks the worker to, once past the cost cap', async () => {
    await mkdir(join(root, 'worker'), { recursive: true })
    await writeFile(join(root, 'worker', 'gateway.json'), JSON.stringify({ haltAllowed: true, cap: { hours: 1 } }))
    // The machine has been up for two hours.
    process.env['FAKE_WORKER_UP_MS'] = String(120 * MINUTE)
    try {
      const { url, cookie, ids } = await serverWith(1)
      const [id] = ids as [string]
      await opened(url, id, cookie)

      expect(await workerArgs()).not.toContain('--no-halt')
      await vi.waitFor(async () =>
        expect(await heard(id)).toContainEqual({ type: 'server-closing', at: expect.any(Number), reason: 'cap' }),
      )
      expect((await workerCalls()).map((call) => call.name)).toEqual(expect.arrayContaining(['idleSettings', 'queueClose', 'idleShutdown']))
      expect((await ask(url, id, cookie, { op: 'filmTurn' })).error?.message).toBe('服务器即将关闭，不再接受新任务')
    } finally {
      delete process.env['FAKE_WORKER_UP_MS']
    }
  })
})

describe('disabling and deleting a member', () => {
  /** The owner and member 小红 signed in, with the member's first project made: their cookies, the member's id and project. */
  async function withMember() {
    const { url, cookie: owner } = await signedInOwner()
    const cookie = await member(url, owner, '小红')
    const id = ((await accounts()) as { id: string; name: string }[]).find((a) => a.name === '小红')!.id
    const home = (await get(url, '/', cookie)).headers.get('location')!
    return { url, owner, cookie, id, project: /^\/p\/([0-9a-f]{16})\/$/.exec(home)![1]! }
  }
  const indexed = async () =>
    (JSON.parse(await readFile(join(root, 'projects.json'), 'utf8')) as { projects: { id: string }[] }).projects.map((p) => p.id)

  it('signs a disabled member out, telling their page why, and has the worker and every running project kernel cancel what they have under way', async () => {
    const { url, owner, cookie, id } = await withMember()
    const home = (await get(url, '/', owner)).headers.get('location')!
    await echoed(url, home, owner, PAGE)
    expect((await callGateway(url, owner, 'members.disable', id)).status).toBe(200)
    expect(await callGateway(url, cookie, 'me')).toMatchObject({ status: 401, body: { signedOut: 'disabled' } })
    expect(await workerCalls()).toContainEqual({ name: 'cancelAccount', args: [id] })
    // The kernels are told without an answer, so what a kernel heard is read once it has written it.
    const project = /^\/p\/([0-9a-f]{16})\/$/.exec(home)![1]!
    await vi.waitFor(async () => expect(await heard(project)).toContainEqual({ type: 'cancelAccount', account: id }))
  })

  it('passes a member’s extension’s download to their project as theirs, and turns the extension away once they are disabled', async () => {
    const { url, owner, cookie, id } = await withMember()
    const { token } = await extension(url, cookie)
    const heard = (await (await sitesCall(url, token, 'downloadModel')).json()) as { headers: Record<string, string> }
    const person: unknown = JSON.parse(heard.headers['x-picreation-principal']!)
    expect(person).toMatchObject({ account: { id, name: '小红' }, scopes: ['sites'] })
    // Which the owner's alone is, whose download starts at once.
    expect(person).not.toHaveProperty('serverOwner')
    await callGateway(url, owner, 'members.disable', id)
    expect((await sitesCall(url, token, 'downloadModel')).status).toBe(401)
  })

  it.each([
    ['once they are disabled', false],
    ['as they are being disabled, before their devices are signed out,', true],
  ])('passes on no call of a member’s extension %s while their project’s kernel starts', async (_, midway) => {
    const { url: before, owner, cookie, id, project } = await withMember()
    const { token } = await extension(before, cookie)
    await stop(running[0]!)
    const { url } = await start()
    // The kernel waits for its folder's lock before it starts.
    const release = await takeLock(join(root, 'kernels', project, '.lock'))
    const answer = sitesCall(url, token, 'downloadModel')
    await vi.waitFor(async () =>
      expect(await (await get(url, `/p/${project}/`, cookie)).json()).toMatchObject({ error: '正在准备这个项目' }),
    )
    const write = midway ? holdWrites('accounts.json') : undefined
    const disabled = callGateway(url, owner, 'members.disable', id)
    await (write ? vi.waitUntil(() => saving.waiting === 1) : disabled)
    await release()
    const { status } = await answer
    write?.()
    expect([status, (await disabled).status]).toEqual([401, 200])
  })

  it('tells the owner’s pages of a disabled member once, not once more for each device signed out', async () => {
    const { url, owner, id } = await withMember()
    const events = await gatewayEvents(url, owner)
    await callGateway(url, owner, 'members.disable', id)
    await callGateway(url, owner, 'members.enable', id)
    // The second the owner's pages hear is already of 启用.
    const told = [
      await events.next<{ id: string; disabled: boolean }[]>('members'),
      await events.next<{ id: string; disabled: boolean }[]>('members'),
    ]
    expect(told.map((list) => list.find((m) => m.id === id)?.disabled)).toEqual([true, false])
  })

  it('tells the owner’s pages of a disabled member signed out even when the worker cannot be reached', async () => {
    const { url, owner, id } = await withMember()
    await mkdir(join(root, 'worker'), { recursive: true })
    await writeFile(join(root, 'worker', 'fail-calls'), 'cancelAccount')
    const events = await gatewayEvents(url, owner)
    expect((await callGateway(url, owner, 'members.disable', id)).status).not.toBe(200)
    const told = await events.next<{ id: string; disabled: boolean; devices: unknown[] }[]>('members')
    expect(told.find((m) => m.id === id)).toMatchObject({ disabled: true, devices: [] })
  })

  it.each(['members.disable', 'members.delete'])('refuses %s of the owner', async (call) => {
    const { url, cookie } = await signedInOwner()
    expect((await callGateway(url, cookie, call, await ownerId())).status).toBe(404)
    expect((await callGateway(url, cookie, 'me')).status).toBe(200)
  })

  it('refuses a first visit whose member was archived while the gateway looked up their last project', async () => {
    const { url, cookie: owner } = await signedInOwner()
    const cookie = await member(url, owner, '小红')
    const id = ((await accounts()) as { id: string }[])[1]!.id
    reading.prefs = async () => {
      expect((await callGateway(url, owner, 'members.delete', id)).status).toBe(200)
    }
    expect((await get(url, '/', cookie)).status).toBe(401)
    expect(existsSync(join(root, 'people', id))).toBe(false)
    expect((await callGateway(url, owner, 'members.restore', id)).status).toBe(200)
    expect(await indexed()).toEqual([])
    expect(existsSync(join(root, 'people', id, 'projects'))).toBe(false)
  })

  it('moves a deleted member’s folder to the archive and their projects off the index, and brings both back on restore', async () => {
    const { url, owner, id, project } = await withMember()
    expect((await callGateway(url, owner, 'members.delete', id)).status).toBe(200)
    const [archived] = await readdir(join(root, 'archive'))
    expect(archived).toMatch(/^小红-\d{4}-\d{2}-\d{2}$/)
    expect(existsSync(join(root, 'archive', archived!, 'projects', '未命名项目'))).toBe(true)
    expect(existsSync(join(root, 'people', id))).toBe(false)
    expect(await indexed()).not.toContain(project)
    expect((await callGateway(url, owner, 'members.restore', id)).status).toBe(200)
    expect(existsSync(join(root, 'people', id, 'projects', '未命名项目'))).toBe(true)
    expect(await indexed()).toContain(project)
    const listed = (await callGateway(url, owner, 'members.list')).body as { id: string; disabled: boolean }[]
    expect(listed.find((m) => m.id === id)).toMatchObject({ disabled: false })
    expect(listed.find((m) => m.id === id)).not.toHaveProperty('archived')
  })

  it('removes only the archived member’s kernel folders on purge, not on delete or restore', async () => {
    const { url, owner, cookie, id, project } = await withMember()
    await opened(url, project, cookie)
    const own = (await get(url, '/', owner)).headers.get('location')!.split('/')[2]!
    await opened(url, own, owner)
    const data = join(root, 'kernels', project)
    expect((await callGateway(url, owner, 'members.purge', id)).status).toBe(404)
    for (const call of ['members.delete', 'members.restore', 'members.delete']) {
      expect((await callGateway(url, owner, call, id)).status).toBe(200)
      expect(existsSync(data)).toBe(true)
    }
    expect((await callGateway(url, owner, 'members.purge', id)).status).toBe(200)
    expect(existsSync(data)).toBe(false)
    expect(existsSync(join(root, 'kernels', own))).toBe(true)
    expect(await readdir(join(root, 'archive'))).toEqual([])
    expect(await accounts()).not.toContainEqual(expect.objectContaining({ id }))
  })

  it('spares an archived kernel id that is registered again, even in the trash', async () => {
    const { url, owner, cookie, id, project } = await withMember()
    await opened(url, project, cookie)
    await callGateway(url, owner, 'members.delete', id)
    await stop(running[0]!)
    const account = await ownerId()
    const trashed = '海报-20990101000000'
    const folder = join('people', account, 'projects', '.trash', trashed)
    await mkdir(join(root, folder), { recursive: true })
    const projects = [{ id: project, name: '海报', owner: account, folder, trashed, members: [] }]
    await writeFile(join(root, 'projects.json'), JSON.stringify({ projects }))
    const again = await start()
    expect((await callGateway(again.url, owner, 'members.purge', id)).status).toBe(200)
    expect(existsSync(join(root, 'kernels', project))).toBe(true)
    expect(await indexed()).toEqual([project])
  })

  it('refuses to purge a damaged kernel id before removing the archive or the account', async () => {
    const { url, owner, id } = await withMember()
    await callGateway(url, owner, 'members.delete', id)
    await stop(running[0]!)
    const file = join(root, 'accounts.json')
    const kept = JSON.parse(await readFile(file, 'utf8')) as { accounts: { id: string; archived?: { projects: ProjectEntry[] } }[] }
    kept.accounts.find((a) => a.id === id)!.archived!.projects[0]!.id = '../outside'
    await writeFile(file, JSON.stringify(kept))
    await mkdir(join(root, 'outside'))
    const again = await start()
    expect((await callGateway(again.url, owner, 'members.purge', id)).status).toBe(422)
    expect(existsSync(join(root, 'outside'))).toBe(true)
    expect(await readdir(join(root, 'archive'))).toHaveLength(1)
    expect(await accounts()).toContainEqual(expect.objectContaining({ id }))
  })

  it('deletes for good only a folder inside the archive', async () => {
    const { url, owner, id } = await withMember()
    await callGateway(url, owner, 'members.delete', id)
    await stop(running[0]!)
    const kept = JSON.parse(await readFile(join(root, 'accounts.json'), 'utf8')) as {
      accounts: { id: string; archived?: { folder: string } }[]
    }
    kept.accounts.find((a) => a.id === id)!.archived!.folder = '../outside'
    await writeFile(join(root, 'accounts.json'), JSON.stringify(kept))
    await mkdir(join(root, 'outside'))
    const again = await start()
    expect((await callGateway(again.url, owner, 'members.purge', id)).status).toBe(422)
    expect(existsSync(join(root, 'outside'))).toBe(true)
  })
})

/** The owner, signed in, with their first project, and the member 小红 signed in too: their cookies and ids, and the project's id. */
async function ownerAndMember(app = false) {
  const { url, cookie: owner } = await signedInOwner(app)
  const project = /^\/p\/([0-9a-f]{16})\/$/.exec((await get(url, '/', owner)).headers.get('location')!)![1]!
  const cookie = await member(url, owner, '小红')
  const people = (await accounts()) as { id: string; name: string }[]
  return { url, owner, cookie, project, ownerId: people[0]!.id, memberId: people.find((a) => a.name === '小红')!.id }
}

/** The folder of project `id`, as the index has it. */
const folderOf = async (id: string) => {
  const { projects } = JSON.parse(await readFile(join(root, 'projects.json'), 'utf8')) as { projects: { id: string; folder: string }[] }
  return join(root, projects.find((p) => p.id === id)!.folder)
}

describe('sharing a project', () => {
  it.each(['', 'assets/a.png', 'events', 'previews/n', 'rpc/session'])(
    'refuses /p/<id>/%s to someone the project is not shared with',
    async (path) => {
      const { url, owner, cookie, project } = await ownerAndMember()
      await opened(url, project, owner)
      expect((await get(url, `/p/${project}/${path}`, cookie, PAGE)).status).toBe(404)
    },
  )

  it.each([
    ['edit', ['view', 'edit', 'run', 'own']],
    ['view', ['view', 'own']],
  ])('lets someone a project is shared with to %s do only that in it', async (role, scopes) => {
    const { url, owner, cookie, project, memberId } = await ownerAndMember()
    expect((await callGateway(url, owner, 'projects.share', project, memberId, role)).status).toBe(200)
    const { heard: echo } = await opened(url, project, cookie)
    expect(JSON.parse(echo.headers['x-picreation-principal']!)).toMatchObject({ account: { id: memberId }, scopes })
  })

  const forwardedPerson = async (response: Response) => {
    const { headers } = (await response.json()) as { headers: Record<string, string> }
    return JSON.parse(headers['x-picreation-principal']!) as { device: { id: string }; agentTicket?: string }
  }

  it.each(['agentPrompt', 'agentResume', 'agentReviewSend'])('gives %s only the editor’s gateway rights', async (call) => {
    const { url, owner, cookie, project, memberId } = await ownerAndMember()
    await callGateway(url, owner, 'projects.share', project, memberId, 'edit')
    await opened(url, project, cookie)
    const path = `/p/${project}/rpc/${call}`
    const { agentTicket: ticket, device } = await forwardedPerson(await post(url, path, cookie))
    const action = { op: 'agentAction', ticket, device: device.id }
    expect(await ask(url, project, cookie, { ...action, name: 'server.disk', args: [] })).toMatchObject({ value: space })
    expect(await ask(url, project, cookie, { ...action, name: 'projects.members', args: [project] })).toMatchObject({
      error: { code: 'forbidden' },
    })
    await callGateway(url, owner, 'projects.share', project, memberId, 'view')
    expect(await forwardedPerson(await post(url, path, cookie))).not.toHaveProperty('agentTicket')
  })

  it.each([
    ['GET', 'agentResume'],
    ['POST', 'resumeAgent'],
    ['POST', 'agentRecoveries'],
    ['POST', 'agentLearning'],
    ['POST', 'agentLearn'],
    ['POST', 'agentReviewNote'],
  ])('passes no built-in turn ticket on %s %s', async (method, call) => {
    const { url, cookie, ids } = await serverWith(1)
    await opened(url, ids[0]!, cookie)
    const send = method === 'GET' ? get : post
    expect(await forwardedPerson(await send(url, `/p/${ids[0]}/rpc/${call}`, cookie))).not.toHaveProperty('agentTicket')
  })

  it('closes the pages of someone it is no longer shared with, and lets them in no more', async () => {
    const { url, owner, cookie, project, memberId } = await ownerAndMember()
    await callGateway(url, owner, 'projects.share', project, memberId, 'edit')
    await opened(url, project, cookie)
    expect((await callGateway(url, owner, 'projects.unshare', project, memberId)).status).toBe(200)
    await vi.waitFor(async () =>
      expect(await heard(project)).toContainEqual({ type: 'revokeAccount', account: memberId, closed: '你已不能访问这个项目' }),
    )
    expect((await get(url, `/p/${project}/rpc/session`, cookie)).status).toBe(404)
  })

  it('tells the person a project is shared with, by its id, name and owner, on their streams, and no one else', async () => {
    const { url, owner, cookie, project, memberId } = await ownerAndMember()
    const other = await member(url, owner, '小刚')
    const otherId = ((await accounts()) as { id: string; name: string }[]).find((a) => a.name === '小刚')!.id
    const [told, owners, others] = await Promise.all([gatewayEvents(url, cookie), gatewayEvents(url, owner), gatewayEvents(url, other)])
    await callGateway(url, owner, 'projects.share', project, memberId, 'view')
    // What each stream hears next shows what it heard before: 小刚 his own share, to edit; the owner a member added.
    await callGateway(url, owner, 'projects.share', project, otherId, 'edit')
    await callGateway(url, owner, 'members.invite', '小丽')
    await owners.next('members')
    expect([await told.next('projectShared'), await others.next('projectShared'), owners.passed.includes('projectShared')]).toEqual([
      { id: project, name: expect.any(String), owner: '阿明', role: 'view' },
      { id: project, name: expect.any(String), owner: '阿明', role: 'edit' },
      false,
    ])
  })

  it("names the project's people to its kernel's client of the worker as it is shared", async () => {
    const { url, owner, project, ownerId, memberId } = await ownerAndMember()
    await opened(url, project, owner)
    await callGateway(url, owner, 'projects.share', project, memberId, 'view')
    expect((await workerCalls()).filter((c) => c.name === 'clientAccounts').at(-1)?.args[1]).toEqual([ownerId, memberId])
  })

  it.each(['view', 'edit'] as const)(
    "lists a project shared with someone to %s in their library with its owner's name and their role, whose folder they may read, and in its owner's as shared",
    async (role) => {
      const { url, owner, cookie, project, ownerId, memberId } = await ownerAndMember()
      await callGateway(url, owner, 'projects.share', project, memberId, role)
      const own = /^\/p\/([0-9a-f]{16})\/$/.exec((await get(url, '/', cookie)).headers.get('location')!)![1]!
      const { heard: echo } = await opened(url, own, cookie)
      const folder = await folderOf(project)
      expect(JSON.parse(echo.headers['x-picreation-principal']!)).toMatchObject({ granted: [folder] })
      const { value } = await ask(url, own, cookie, { op: 'list', account: memberId })
      expect(value).toContainEqual({ dir: folder, name: '未命名项目', owner: '阿明', role })
      await opened(url, project, owner)
      expect(await ask(url, project, owner, { op: 'list', account: ownerId })).toEqual({
        value: [{ dir: folder, name: '未命名项目', shared: true }],
      })
    },
  )

  it.each([
    ['the project stopped being shared with', 'projects.unshare', 404],
    ['the owner disabled', 'members.disable', 401],
  ] as const)('refuses an upload of someone %s while the disk was looked at', async (_, call, status) => {
    const { url, owner, cookie, project, memberId } = await ownerAndMember()
    await callGateway(url, owner, 'projects.share', project, memberId, 'edit')
    await opened(url, project, cookie)
    let begun!: () => void
    let release!: () => void
    const looking = new Promise<void>((resolve) => (begun = resolve))
    diskHeld = { begun, held: new Promise<void>((resolve) => (release = resolve)) }
    const upload = fetch(new URL(`/p/${project}/assets`, url), {
      method: 'POST',
      headers: { cookie, 'x-picreation-client': 'tab-1' },
      body: 'png',
    })
    await looking
    const of = call === 'members.disable' ? [memberId] : [project, memberId]
    expect((await callGateway(url, owner, call, ...of)).status).toBe(200)
    release()
    expect((await upload).status).toBe(status)
  })

  it('counts someone who gave up an upload while the disk was looked at as online no longer', async () => {
    const { url, owner, cookie, project, memberId } = await ownerAndMember()
    await callGateway(url, owner, 'projects.share', project, memberId, 'edit')
    await opened(url, project, owner)
    const [looking, looked] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    diskHeld = { begun: looking.resolve, held: looked.promise }
    const givenUp = new AbortController()
    const upload = fetch(new URL(`/p/${project}/assets`, url), {
      method: 'POST',
      headers: { cookie, 'x-picreation-client': 'tab-1' },
      body: 'png',
      signal: givenUp.signal,
    })
    await looking.promise
    givenUp.abort()
    await expect(upload).rejects.toThrow()
    // Answered by when the gateway heard that the upload's connection closed, which was before.
    await callGateway(url, owner, 'me')
    looked.resolve()
    await vi.waitFor(async () => {
      const members = (await callGateway(url, owner, 'members.list')).body as { id: string; online: boolean }[]
      expect(members.find((m) => m.id === memberId)?.online).toBe(false)
    })
  })

  it.each([
    ['ends a call to the project once it is no longer shared with them', 'shared', 'rpc/execute', 'edit', 'unshared', 'cut'],
    ['ends an upload to the project once it is no longer shared with them', 'shared', 'assets', 'edit', 'unshared', 'cut'],
    ['ends a call to the project once they may only view it', 'shared', 'rpc/execute', 'edit', 'view', 'cut'],
    ['ends an upload to the project once they may only view it', 'shared', 'assets', 'edit', 'view', 'cut'],
    ['lets a call to the project go on once they may edit it', 'shared', 'rpc/execute', 'view', 'edit', 200],
    ['ends a call to their own project, which could read the one unshared', 'own', 'rpc/listProjects', 'view', 'unshared', 'cut'],
    ['lets an upload to their own project go on as another is unshared', 'own', 'assets', 'view', 'unshared', 200],
    ['lets a call to their own project go on as they may only view another', 'own', 'rpc/listProjects', 'edit', 'view', 200],
    ['ends a call to their own project once they are disabled', 'own', 'rpc/listProjects', 'view', 'disabled', 'cut'],
    ['ends an upload to their own project once they are disabled', 'own', 'assets', 'view', 'disabled', 'cut'],
  ] as const)('%s, of someone who has yet to send its body', async (_, where, path, from, to, ends) => {
    const { url, owner, project } = await ownerAndMember()
    const c = await another(url, owner, '小蓝')
    await callGateway(url, owner, 'projects.share', project, c.id, from)
    const at = where === 'own' ? c.project : project
    await opened(url, at, c.cookie)
    const send = await heldBack(url, `/p/${at}/${path}`, c.cookie)
    // Sent as early as it can be: the change is made, and not written down yet.
    const [file, name, ...args] = {
      unshared: ['projects.json', 'projects.unshare', project, c.id] as const,
      disabled: ['accounts.json', 'members.disable', c.id] as const,
      view: ['projects.json', 'projects.share', project, c.id, to] as const,
      edit: ['projects.json', 'projects.share', project, c.id, to] as const,
    }[to]
    const write = holdWrites(file)
    const change = callGateway(url, owner, name, ...args)
    await vi.waitFor(() => expect(saving.waiting).toBe(1))
    const sent = await send('[]')
    write()
    expect([sent, (await change).status]).toEqual([ends, 200])
  })

  it.each([
    ['it is no longer shared with them', 'edit', 'projects.unshare', []],
    ['they may only view it', 'edit', 'projects.share', ['view']],
    ['they may edit it, which would not hear what they are asked', 'view', 'projects.share', ['edit']],
  ])('opens no event stream of someone with their rights from before %s', async (_, from, name, role) => {
    const { url, owner, cookie, project, memberId } = await ownerAndMember()
    await callGateway(url, owner, 'projects.share', project, memberId, from)
    await opened(url, project, owner)
    const stream = get(url, `/p/${project}/events?late`, cookie).then(
      (answer) => answer.status,
      () => 'cut',
    )
    await vi.waitFor(async () => expect(await heard(project)).toContainEqual({ type: 'late' }))
    expect((await callGateway(url, owner, name, project, memberId, ...role)).status).toBe(200)
    expect(await stream).toBe('cut')
  })

  it('leaves an event stream that is open to its kernel, which says why it ends', async () => {
    const { url, owner, cookie, project, memberId } = await ownerAndMember()
    await callGateway(url, owner, 'projects.share', project, memberId, 'edit')
    await opened(url, project, owner)
    const stream = await get(url, `/p/${project}/events`, cookie)
    await callGateway(url, owner, 'projects.unshare', project, memberId)
    const members = (await callGateway(url, owner, 'members.list')).body as { id: string; online: boolean }[]
    expect(members.find((m) => m.id === memberId)?.online).toBe(true)
    // Held until here: Node closes the connection of an answer nobody holds any more, once it collects it.
    await stream.body!.cancel()
  })

  it('lets a call that runs go on to its end, though the project is no longer shared with who made it', async () => {
    const { url, owner, cookie, project, memberId } = await ownerAndMember()
    await callGateway(url, owner, 'projects.share', project, memberId, 'edit')
    await opened(url, project, owner)
    const release = holdWrites(`${memberId}/prefs.json`)
    const running = ask(url, project, cookie, { op: 'patch', account: memberId, patch: { preferences: { sky: true } } })
    await vi.waitFor(() => expect(saving.waiting).toBe(1))
    expect((await callGateway(url, owner, 'projects.unshare', project, memberId)).status).toBe(200)
    release()
    expect(await running).toMatchObject({ value: { preferences: { sky: true } } })
  })

  it('shuts a disabled member out of a project shared with them, shares it again once they are back, and drops it when they are deleted', async () => {
    const { url, owner, cookie, project, ownerId, memberId } = await ownerAndMember()
    await callGateway(url, owner, 'projects.share', project, memberId, 'edit')
    await opened(url, project, cookie)
    await callGateway(url, owner, 'members.disable', memberId)
    expect([(await get(url, `/p/${project}/`, cookie, PAGE)).status, (await get(url, `/p/${project}/events`, cookie)).status]).toEqual([
      401, 401,
    ])
    await callGateway(url, owner, 'members.enable', memberId)
    const { path, code } = (await callGateway(url, owner, 'members.reinvite', memberId)).body as { path: string; code: string }
    const again = (await redeem(new URL(path, url).href, code)).headers.get('set-cookie')!.split(';')[0]!
    const { heard: echo } = await opened(url, project, again)
    expect(JSON.parse(echo.headers['x-picreation-principal']!)).toMatchObject({
      account: { id: memberId },
      scopes: ['view', 'edit', 'run', 'own'],
    })
    await callGateway(url, owner, 'members.delete', memberId)
    expect((await callGateway(url, owner, 'projects.members', project)).body).toMatchObject({ members: [] })
    expect((await workerCalls()).filter((c) => c.name === 'clientAccounts').at(-1)?.args[1]).toEqual([ownerId])
  })

  /** Another member `name` the owner invited, with their home project's id. */
  async function another(url: string, owner: string, name: string) {
    const cookie = await member(url, owner, name)
    const id = ((await accounts()) as { id: string; name: string }[]).find((a) => a.name === name)!.id
    return { cookie, id, project: /^\/p\/([0-9a-f]{16})\/$/.exec((await get(url, '/', cookie)).headers.get('location')!)![1]! }
  }
  const entries = async () =>
    (
      JSON.parse(await readFile(join(root, 'projects.json'), 'utf8')) as {
        projects: { id: string; workerClient?: string; members: { account: string }[] }[]
      }
    ).projects

  it('runs no call of a member who was disabled before its body came', async () => {
    const { url, owner, ownerId } = await ownerAndMember()
    const c = await another(url, owner, '小蓝')
    const send = await heldBack(url, '/gateway/rpc/projects.share', c.cookie)
    expect((await callGateway(url, owner, 'members.disable', c.id)).status).toBe(200)
    expect(await send(JSON.stringify([c.project, ownerId, 'edit']))).toBe(401)
    expect((await entries()).find((project) => project.id === c.project)?.members).toEqual([])
  })

  it('deletes a member and tells the others even when the worker cannot be told for one project they were on', async () => {
    const { url, owner, project, memberId } = await ownerAndMember()
    const c = await another(url, owner, '小蓝')
    for (const [id, cookie] of [
      [project, owner],
      [c.project, c.cookie],
    ] as const) {
      await callGateway(url, id === project ? owner : c.cookie, 'projects.share', id, memberId, 'view')
      await opened(url, id, cookie)
    }
    const clients = new Map((await entries()).map((p) => [p.id, p.workerClient!]))
    await writeFile(join(root, 'worker', 'fail-accounts'), clients.get(project)!)
    const events = await gatewayEvents(url, owner)
    expect((await callGateway(url, owner, 'members.delete', memberId)).status).toBe(200)
    await events.next('members')
    const named = (await workerCalls()).filter((call) => call.name === 'clientAccounts' && call.args[0] === clients.get(c.project))
    expect(named.at(-1)?.args[1]).toEqual([c.id])
  })

  it('tells a project’s kernel that a member who was deleted may not open it any more', async () => {
    const { url, owner, project, ownerId, memberId } = await ownerAndMember()
    await callGateway(url, owner, 'projects.share', project, memberId, 'edit')
    await opened(url, project, owner)
    expect(await ask(url, project, owner, { op: 'people' })).toEqual({ value: { owner: ownerId, members: [memberId] } })
    await callGateway(url, owner, 'members.delete', memberId)
    // The gateway ended their pages itself as it signed their devices out, and tells the kernel without waiting for it.
    await vi.waitFor(async () =>
      expect(await heard(project)).toContainEqual({ type: 'revokeAccount', account: memberId, closed: expect.any(String) }),
    )
    expect(await ask(url, project, owner, { op: 'people' })).toEqual({ value: { owner: ownerId, members: [] } })
  })

  it('does not bring a deleted member back onto a project when the member whose archive held it is restored', async () => {
    const { url, owner, memberId } = await ownerAndMember()
    const c = await another(url, owner, '小蓝')
    await callGateway(url, c.cookie, 'projects.share', c.project, memberId, 'view')
    await callGateway(url, owner, 'members.delete', c.id)
    await callGateway(url, owner, 'members.delete', memberId)
    expect((await callGateway(url, owner, 'members.restore', c.id)).status).toBe(200)
    expect((await entries()).find((p) => p.id === c.project)?.members).toEqual([])
  })

  it('says that another process may have the folder of a kernel, and to the server’s owner alone which lock to delete', async () => {
    const { url, owner, cookie, project, memberId } = await ownerAndMember()
    await callGateway(url, owner, 'projects.share', project, memberId, 'edit')
    const lock = join(root, 'kernels', project, '.lock')
    await unmarkedLock(lock, process.ppid)
    const shown = async (as: string) => (await get(url, `/p/${project}/`, as, PAGE)).text()
    const failed = await vi.waitFor(
      async () => {
        ahead += 40_000
        const page = await shown(owner)
        if (!page.includes('无法打开项目')) throw new Error('still waiting')
        return page
      },
      { timeout: 4_000 },
    )
    const why = `另一个进程（pid ${process.ppid}）可能正在使用这个项目`
    expect(failed).toContain(`${why}。确认它不是 PiCreation 后，删除 ${lock}`)
    expect(logged.join('\n')).toContain(lock)
    const theirs = await shown(cookie)
    expect(theirs).toContain(why)
    expect(theirs).not.toContain(root)
  })

  it('tells the server’s owner alone what a kernel that did not start says someone there can do about it', async () => {
    const { url, owner, cookie, project, memberId } = await ownerAndMember()
    await callGateway(url, owner, 'projects.share', project, memberId, 'edit')
    vi.stubEnv('FAKE_KERNEL_FAIL', '「笔记本」可能正在使用这个项目')
    vi.stubEnv('FAKE_KERNEL_REMEDY', '删除 /srv/海边/.lock')
    onTestFinished(() => void vi.unstubAllEnvs())
    const shown = async (as: string) => (await get(url, `/p/${project}/`, as, PAGE)).text()
    const failed = await vi.waitFor(async () => {
      const page = await shown(owner)
      if (!page.includes('无法打开项目')) throw new Error('still starting')
      return page
    }, 4_000)
    expect(failed).toContain('「笔记本」可能正在使用这个项目。删除 /srv/海边/.lock')
    const theirs = await shown(cookie)
    expect(theirs).toContain('「笔记本」可能正在使用这个项目')
    expect(theirs).not.toContain('/srv')
  })

  it('lets only the owner share a project, rename or trash it', async () => {
    const { url, owner, cookie, project, ownerId, memberId } = await ownerAndMember()
    await callGateway(url, owner, 'projects.share', project, memberId, 'edit')
    await opened(url, project, cookie)
    const dir = await folderOf(project)
    expect((await callGateway(url, cookie, 'projects.share', project, ownerId, 'view')).status).toBe(403)
    expect((await callGateway(url, cookie, 'projects.members', project)).status).toBe(403)
    for (const asked of [
      { op: 'rename', account: memberId, dir, name: '我的' },
      { op: 'trash', account: memberId, dir },
    ])
      expect((await ask(url, project, cookie, asked)).error?.code).toBe('refused')
  })
})

describe("a person's agent tokens", () => {
  const SHELL = { 'x-picreation-shell': '1' }
  const ALL = ['view', 'edit', 'run']

  /**
   * The owner and member 小红 signed in, she also on her desktop app, with her first project made: the owner's first
   * project, her cookie and her desktop's token, her id and her project.
   */
  async function withDesktop() {
    const people = await ownerAndMember(true)
    const invited = await fetch(new URL('/gateway/rpc/members.reinvite', people.url), {
      method: 'POST',
      headers: { 'x-picreation-client': 'desktop', authorization: `Bearer ${people.owner.split('=')[1]}`, ...SHELL },
      body: JSON.stringify([people.memberId]),
    })
    const { path, code } = (await invited.json()) as { path: string; code: string }
    const desktop = await redeemedByApp(new URL(path, people.url).href, code)
    const home = (await get(people.url, '/', '', { authorization: `Bearer ${desktop}` })).headers.get('location')!
    return { ...people, desktop, own: /^\/p\/([0-9a-f]{16})\/$/.exec(home)![1]! }
  }

  /** Asks the gateway for an agent token with `headers`, as the desktop app's main process does with its own. */
  const create = (url: string, headers: Record<string, string>) =>
    fetch(new URL('/gateway/rpc/agentTokens.create', url), {
      method: 'POST',
      headers: { 'x-picreation-client': 'desktop', ...headers },
      body: JSON.stringify([{ name: 'Claude Code', kind: 'agent', scopes: ALL, ttlMs: null }]),
    })
  /** An agent token the desktop app holding `desktop` made: the token, its id, and where its MCP is. */
  const agentOf = async (url: string, desktop: string) =>
    (await (await create(url, { authorization: `Bearer ${desktop}`, ...SHELL })).json()) as {
      token: string
      info: { id: string }
      mcp: { projects: { id: string; path: string }[] }
    }
  /** An MCP client's POST to project `id`'s MCP with `headers`. */
  const mcp = (url: string, id: string, headers: Record<string, string>) =>
    fetch(new URL(`/p/${id}/mcp`, url), { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' })

  it('tells the person and the owner of a token made and revoked, and no other member', async () => {
    const { url, owner, cookie, desktop, memberId } = await withDesktop()
    const other = await member(url, owner, '小蓝')
    const [theirs, owners, others] = await Promise.all([gatewayEvents(url, cookie), gatewayEvents(url, owner), gatewayEvents(url, other)])
    const { info } = await agentOf(url, desktop)
    await callGateway(url, cookie, 'agentTokens.revoke', info.id)
    type News = { account: string; tokens: { id: string }[] }
    const heard = async (stream: typeof theirs) => [await stream.next<News>('agentTokens'), await stream.next<News>('agentTokens')]
    const told = [
      { account: memberId, tokens: [{ id: info.id }] },
      { account: memberId, tokens: [] },
    ]
    expect(await heard(theirs)).toMatchObject(told)
    expect(await heard(owners)).toMatchObject(told)
    // Something of their own that the other member does hear, told after the token's news.
    const { code } = (await callGateway(url, other, 'devices.pairStart')).body as { code: string }
    await asksToJoin(url, code)
    await others.next('join')
    expect(others.passed).not.toContain('agentTokens')
  })

  it("passes an agent's MCP request to its person's own project as their agent, which spends as them", async () => {
    const { url, desktop, own, memberId } = await withDesktop()
    const { token, info, mcp: where } = await agentOf(url, desktop)
    expect(where.projects).toContainEqual(expect.objectContaining({ id: own, path: `/p/${own}/mcp` }))
    const answer = await mcp(url, own, { authorization: `Bearer ${token}` })
    const heard = (await answer.json()) as { url: string; headers: Record<string, string> }
    expect(heard.url).toBe(`/p/${own}/mcp`)
    expect(heard.headers['authorization']).not.toContain(token)
    expect(JSON.parse(heard.headers['x-picreation-principal']!)).toEqual({
      agentTicket: expect.stringMatching(/^[0-9a-f-]{36}$/),
      agent: { id: info.id, name: 'Claude Code' },
      account: { id: memberId, name: '小红' },
      scopes: ALL,
      root: join(root, 'people', memberId),
      expiresAt: null,
    })
  })

  it.each([
    ['a project only shared with them', true],
    ["another's project", false],
  ])('refuses an agent %s as there is none', async (_, shared) => {
    const { url, owner, desktop, project, memberId } = await withDesktop()
    if (shared) await callGateway(url, owner, 'projects.share', project, memberId, 'edit')
    const { token } = await agentOf(url, desktop)
    expect((await mcp(url, project, { authorization: `Bearer ${token}` })).status).toBe(404)
  })

  it.each([
    ['no token', () => ({})],
    ['the cookie', ({ cookie }: { cookie: string }) => ({ cookie })],
    ["a device's token", ({ desktop }: { desktop: string }) => ({ authorization: `Bearer ${desktop}` })],
  ])("refuses MCP with %s, which only an agent's token opens", async (_, headers) => {
    const people = await withDesktop()
    const answer = await mcp(people.url, people.own, headers(people))
    expect([answer.status, answer.headers.get('www-authenticate')]).toEqual([401, 'Bearer'])
  })

  it.each(['/p/{own}/', '/p/{own}/events', '/gateway/events', '/'])("refuses an agent's token at %s", async (path) => {
    const { url, desktop, own } = await withDesktop()
    const { token } = await agentOf(url, desktop)
    expect((await get(url, path.replace('{own}', own), '', { authorization: `Bearer ${token}` })).status).toBe(401)
  })

  it.each([
    ["the desktop app's token without the shell's header", ({ desktop }: { desktop: string }) => ({ authorization: `Bearer ${desktop}` })],
    ["a browser's cookie with the shell's header", ({ cookie }: { cookie: string }) => ({ cookie, ...SHELL })],
  ])('makes no agent token for %s', async (_, headers) => {
    const people = await withDesktop()
    const answer = await create(people.url, headers(people))
    expect([answer.status, ((await answer.json()) as { error: string }).error]).toEqual([403, '只能在本服务器的页面或桌面版里创建访问令牌'])
  })

  const DAY = 24 * 60 * 60 * 1000
  const ALLOWANCE = { allowance: { amount: 5, currency: 'CNY' } }
  it.each([
    { token: 'for 30 days with an allowance', asked: { ttlMs: 30 * DAY, limits: ALLOWANCE }, from: 'own', status: 200 },
    {
      token: 'for 1 day that may not run, without an allowance',
      asked: { ttlMs: DAY, scopes: ['view', 'edit'] },
      from: 'own',
      status: 200,
    },
    { token: 'for 31 days', asked: { ttlMs: 31 * DAY, limits: ALLOWANCE }, from: 'own', status: 400 },
    { token: 'for good', asked: { ttlMs: null, limits: ALLOWANCE }, from: 'own', status: 400 },
    { token: 'that may run, without an allowance', asked: { ttlMs: DAY }, from: 'own', status: 400 },
    { token: 'from another site’s page', asked: { ttlMs: DAY, limits: ALLOWANCE }, from: 'https://example.com', status: 403 },
  ])("answers $status to a browser's ask for a token $token", async ({ asked, from, status }) => {
    const { url, cookie } = await withDesktop()
    const answer = await fetch(new URL('/gateway/rpc/agentTokens.create', url), {
      method: 'POST',
      headers: { cookie, origin: from === 'own' ? new URL(url).origin : from, 'x-picreation-client': 'tab-1' },
      body: JSON.stringify([{ name: 'Claude Code', kind: 'agent', scopes: ALL, ...asked }]),
    })
    expect(answer.status).toBe(status)
  })

  it('gives an agent what its person may do and no more, and refuses a member a token of the server’s', async () => {
    const { url, cookie } = await withDesktop()
    const answers = [
      ['view', 'edit', 'run', 'own'],
      ['view', 'admin'],
    ].map((scopes) =>
      fetch(new URL('/gateway/rpc/agentTokens.create', url), {
        method: 'POST',
        headers: { cookie, origin: new URL(url).origin },
        body: JSON.stringify([{ name: 'Codex', kind: 'agent', scopes, ttlMs: DAY, limits: ALLOWANCE }]),
      }),
    )
    expect((await Promise.all(answers)).map((answer) => answer.status)).toEqual([200, 403])
  })

  it('passes on the mode and the stop a kernel had an agent given, and tells the person’s other devices of 全部放行', async () => {
    const { url, cookie, desktop, own, memberId } = await withDesktop()
    const { token, info } = await agentOf(url, desktop)
    const other = await gatewayEvents(url, '', { authorization: `Bearer ${desktop}` })
    await opened(url, own, cookie)
    const ofAgent = { account: memberId, agent: info.id }
    await ask(url, own, cookie, { op: 'agentMode', ...ofAgent, mode: { is: 'bypass' }, keep: true })
    await ask(url, own, cookie, { op: 'agentStopped', ...ofAgent, at: 5 })
    await ask(url, own, cookie, { op: 'agentLetLoose', account: memberId, device: { id: 'd', name: '书房的电脑' }, name: 'Claude Code' })
    const passed = (await (await mcp(url, own, { authorization: `Bearer ${token}` })).json()) as { headers: Record<string, string> }
    expect(JSON.parse(passed.headers['x-picreation-principal']!)).toMatchObject({ mode: { is: 'bypass' }, stoppedAt: 5, lastStop: 5 })
    expect(await other.next('agentLetLoose')).toEqual({ name: 'Claude Code', device: '书房的电脑' })
    // Every kernel of theirs it may be at work at goes by it.
    await vi.waitFor(async () => expect(await heard(own)).toContainEqual({ type: 'agentMode', agent: info.id, mode: { is: 'bypass' } }))
  })

  it.each<[string, (o: { desktop: string; cookie: string }) => Record<string, string>, true | undefined]>([
    ['the desktop app itself', ({ desktop }) => ({ authorization: `Bearer ${desktop}`, ...SHELL }), true],
    ['a page in the desktop app', ({ desktop }) => ({ authorization: `Bearer ${desktop}` }), undefined],
    ['a browser that sends the header', ({ cookie }) => ({ cookie, ...SHELL }), undefined],
  ])('tells a project’s kernel that a request is of the desktop app itself, and not of a page: %s', async (_, headers, shell) => {
    const people = await withDesktop()
    await opened(people.url, people.own, people.cookie)
    const { heard } = await echoed(people.url, `/p/${people.own}/rpc/session`, '', headers(people))
    expect((JSON.parse(heard.headers['x-picreation-principal']!) as { shell?: true }).shell).toBe(shell)
  })

  /** The token of a desktop app that joined with a code of `cookie`'s, let in by a call with `headers`. */
  async function letIn(url: string, cookie: string, headers: Record<string, string>): Promise<string> {
    const stream = await gatewayEvents(url, cookie)
    const { code } = (await callGateway(url, cookie, 'devices.pairStart')).body as { code: string }
    const paired = desktopPairs(url, code)
    const { id } = await stream.next<{ id: string }>('join')
    const approved = await fetch(new URL('/gateway/rpc/devices.approve', url), {
      method: 'POST',
      headers: { 'x-picreation-client': 'tab', ...headers },
      body: JSON.stringify([id]),
    })
    expect(approved.status).toBe(200)
    return ((await (await paired).json()) as { token: string }).token
  }

  it.each<[string, (o: { desktop: string; cookie: string }) => Record<string, string>, 200 | 400]>([
    ['the desktop app itself', ({ desktop }) => ({ authorization: `Bearer ${desktop}`, ...SHELL }), 200],
    ['a page in the desktop app', ({ desktop }) => ({ authorization: `Bearer ${desktop}` }), 400],
    ['a page in a browser that sends the header', ({ cookie }) => ({ cookie, ...SHELL }), 400],
  ])('has the header of the desktop app count only from one the app itself let in after its dialog, here by %s', async (_, by, status) => {
    const people = await withDesktop()
    const { url, cookie } = people
    const authorization = `Bearer ${await letIn(url, cookie, by(people))}`
    const made = await create(url, { authorization, ...SHELL })
    expect([made.status, (await made.text()).includes('重新配对')]).toEqual([status, status === 400])
  })

  it('has a desktop app let in from a page make on its page what a browser may', async () => {
    const { url, cookie } = await withDesktop()
    const authorization = `Bearer ${await letIn(url, cookie, { cookie })}`
    const ask = (ttlMs: number) =>
      fetch(new URL('/gateway/rpc/agentTokens.create', url), {
        method: 'POST',
        headers: { origin: new URL(url).origin, authorization },
        body: JSON.stringify([{ name: 'Codex', kind: 'agent', scopes: ['view'], ttlMs }]),
      })
    expect([(await ask(DAY)).status, (await ask(31 * DAY)).status]).toEqual([200, 400])
  })

  it('tells a device whether it has the mark', async () => {
    const people = await withDesktop()
    const authorization = `Bearer ${await letIn(people.url, people.cookie, { cookie: people.cookie })}`
    const shells = [`Bearer ${people.desktop}`, authorization].map(async (bearer) => {
      const headers = { 'x-picreation-client': 'desktop', authorization: bearer }
      const answer = await fetch(new URL('/gateway/rpc/devices.list', people.url), { method: 'POST', headers, body: '[]' })
      return ((await answer.json()) as DeviceInfo[]).find((device) => device.current)?.shell
    })
    expect(await Promise.all(shells)).toEqual([true, undefined])
  })

  it('has a desktop app without the mark make and raise tokens itself, held to what a browser may', async () => {
    const { url, cookie } = await withDesktop()
    const authorization = `Bearer ${await letIn(url, cookie, { cookie })}`
    const ask = (call: string, arg: unknown, headers: Record<string, string> = SHELL) =>
      fetch(new URL(`/gateway/rpc/agentTokens.${call}`, url), {
        method: 'POST',
        headers: { 'x-picreation-client': 'desktop', authorization, ...headers },
        body: JSON.stringify([arg]),
      })
    const token = { name: 'Codex', kind: 'agent', scopes: ['view'], ttlMs: DAY, limits: ALLOWANCE }
    const made = await ask('create', token)
    const { info } = (await made.json()) as { info: { id: string; onPage: boolean } }
    expect([made.status, info.onPage, (await ask('raise', info.id)).status]).toEqual([200, true, 200])
    const refused = await ask('create', { ...token, scopes: ['run'], limits: undefined })
    expect([refused.status, await refused.text()]).toEqual([400, expect.stringContaining('要设额度')])
    // Without the header it is neither the app itself nor a page, such as a frame of another site in it.
    expect((await ask('create', token, {})).status).toBe(403)
  })

  it('has the header count for nothing from a device a page redeemed an invite for', async () => {
    const { url, owner, memberId } = await ownerAndMember()
    const { path, code } = (await callGateway(url, owner, 'members.reinvite', memberId)).body as { path: string; code: string }
    const redeemed = await fetch(new URL(path, url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: new URL(url).origin },
      body: JSON.stringify({ code, name: '笔记本', kind: 'desktop' }),
    })
    const { token } = (await redeemed.json()) as { token: string }
    expect((await create(url, { authorization: `Bearer ${token}`, ...SHELL })).status).toBe(400)
  })

  it('has the header count for nothing from a program that redeemed an invite a page made', async () => {
    const { url, owner, memberId } = await ownerAndMember(true)
    const { path, code } = (await callGateway(url, owner, 'members.reinvite', memberId)).body as { path: string; code: string }
    const token = await redeemedByApp(new URL(path, url).href, code)
    expect((await create(url, { authorization: `Bearer ${token}`, ...SHELL })).status).toBe(400)
  })

  it('invites nobody again but members, so no page has its own person’s account make a desktop app that counts', async () => {
    const { url, owner, cookie, memberId } = await ownerAndMember()
    const { account } = (await callGateway(url, owner, 'me')).body as { account: { id: string } }
    expect((await callGateway(url, owner, 'members.reinvite', account.id)).status).toBe(404)
    expect((await callGateway(url, cookie, 'members.reinvite', memberId)).status).toBe(403)
  })

  it('lists the devices waiting to join to their person alone', async () => {
    const { url, owner, cookie } = await ownerAndMember()
    const { join } = await joining(url, cookie)
    expect((await callGateway(url, cookie, 'devices.joins')).body).toEqual([join])
    expect((await callGateway(url, owner, 'devices.joins')).body).toEqual([])
  })

  it('raises no token for a page in the desktop app, whose own dialog asks first', async () => {
    const { url, desktop } = await withDesktop()
    const { info } = await agentOf(url, desktop)
    const answer = await fetch(new URL('/gateway/rpc/agentTokens.raise', url), {
      method: 'POST',
      headers: { origin: new URL(url).origin, authorization: `Bearer ${desktop}` },
      body: JSON.stringify([info.id]),
    })
    expect([answer.status, await answer.text()]).toEqual([403, expect.stringContaining('系统对话框')])
  })

  it('has a new token begin with the mode its person chose for new agents, and one raised by them reach all they may', async () => {
    const { url, cookie, desktop, own, memberId } = await withDesktop()
    await opened(url, own, cookie)
    await ask(url, own, cookie, { op: 'patch', account: memberId, patch: { preferences: { newAgentMode: 'review' } } })
    const { token, info } = await agentOf(url, desktop)
    const raised = await fetch(new URL('/gateway/rpc/agentTokens.raise', url), {
      method: 'POST',
      headers: { 'x-picreation-client': 'desktop', authorization: `Bearer ${desktop}`, ...SHELL },
      body: JSON.stringify([info.id]),
    })
    expect(raised.status).toBe(200)
    const heard = (await (await mcp(url, own, { authorization: `Bearer ${token}` })).json()) as { headers: Record<string, string> }
    expect(JSON.parse(heard.headers['x-picreation-principal']!)).toMatchObject({
      mode: { is: 'review' },
      scopes: ['view', 'edit', 'run', 'own'],
    })
  })

  it("tells the person's other devices of a token made on a page, and not the device that made it", async () => {
    const { url, cookie, desktop } = await withDesktop()
    const [made, other] = await Promise.all([gatewayEvents(url, cookie), gatewayEvents(url, '', { authorization: `Bearer ${desktop}` })])
    const answer = await fetch(new URL('/gateway/rpc/agentTokens.create', url), {
      method: 'POST',
      headers: { cookie, origin: new URL(url).origin },
      body: JSON.stringify([{ name: 'Claude Code', kind: 'agent', scopes: ['view'], ttlMs: DAY }]),
    })
    const { info } = (await answer.json()) as { info: { id: string } }
    expect(await other.next('agentTokenMade')).toEqual({ name: 'Claude Code', device: '书房的电脑' })
    // The token's news, told after the notice where there is one.
    await callGateway(url, cookie, 'agentTokens.revoke', info.id)
    await made.next('agentTokens')
    await made.next('agentTokens')
    expect(made.passed).not.toContain('agentTokenMade')
  })

  it("closes an agent's open MCP stream once its token is revoked, and lets it in no more", async () => {
    const { url, desktop, cookie, own } = await withDesktop()
    const { token, info } = await agentOf(url, desktop)
    const stream = (await get(url, `/p/${own}/mcp`, '', { authorization: `Bearer ${token}` })).body!.getReader()
    expect(new TextDecoder().decode((await stream.read()).value)).toContain('event: hello')
    expect((await callGateway(url, cookie, 'agentTokens.revoke', info.id)).status).toBe(200)
    expect(
      await stream.read().then(
        ({ done }) => done,
        () => true,
      ),
    ).toBe(true)
    expect((await mcp(url, own, { authorization: `Bearer ${token}` })).status).toBe(401)
  })

  it.each([
    ['token is revoked', 'cookie', 'agentTokens.revoke', 'token'],
    ['person is disabled', 'owner', 'members.disable', 'memberId'],
  ] as const)("passes on no MCP request of an agent whose %s while the project's kernel starts", async (_, by, call, of) => {
    const people = await withDesktop()
    const { url, cookie, desktop, own } = people
    const { token, info } = await agentOf(url, desktop)
    // The kernel waits for its folder's lock before it starts.
    const release = await takeLock(join(root, 'kernels', own, '.lock'))
    const answer = mcp(url, own, { authorization: `Bearer ${token}` })
    await vi.waitFor(async () => expect(await (await get(url, `/p/${own}/`, cookie)).json()).toMatchObject({ error: '正在准备这个项目' }))
    expect((await callGateway(url, people[by], call, of === 'token' ? info.id : people.memberId)).status).toBe(200)
    await release()
    expect((await answer).status).toBe(401)
  })

  it("revokes a member's agent tokens as the owner disables them", async () => {
    const { url, owner, desktop, own, memberId } = await withDesktop()
    const { token } = await agentOf(url, desktop)
    expect((await callGateway(url, owner, 'members.disable', memberId)).status).toBe(200)
    expect((await callGateway(url, owner, 'agentTokens.list', memberId)).body).toEqual([])
    expect((await mcp(url, own, { authorization: `Bearer ${token}` })).status).toBe(401)
  })

  it("lets the owner list and revoke a member's agent tokens, and a member see no one else's", async () => {
    const { url, owner, cookie, desktop, ownerId, memberId } = await withDesktop()
    const { info } = await agentOf(url, desktop)
    expect((await callGateway(url, owner, 'agentTokens.list', memberId)).body).toEqual([expect.objectContaining({ id: info.id })])
    expect((await callGateway(url, cookie, 'agentTokens.list', ownerId)).status).toBe(404)
    expect((await callGateway(url, owner, 'agentTokens.revoke', info.id)).status).toBe(200)
    expect((await callGateway(url, cookie, 'agentTokens.list', null)).body).toEqual([])
  })
})
