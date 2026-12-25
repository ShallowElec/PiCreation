import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { serve, type Server } from './http'
import { createKernel, type Kernel } from './kernel'
import { Shares } from './shares'
import type { ShareInfo, ShareView } from './shared/delivery'
import { defaultRecipe, IMAGE, readImage, type ImageParams } from './shared/image'

const TOKEN = 'owner-token'
let dir = ''
let kernel: Kernel
let server: Server
let base = ''
let shown = ''
let other = ''
let share: ShareInfo

const options = (dataDir: string) => ({ dataDir, projectsDir: join(dir, 'projects'), version: '1.0.0', token: TOKEN })

/** Adds an imported picture; returns its node id and asset. */
async function picture(name: string, background: string): Promise<{ id: string; asset: string }> {
  const png = await sharp({ create: { width: 40, height: 30, channels: 3, background } })
    .png()
    .toBuffer()
  const asset = await kernel.importImage(new Uint8Array(png))
  const params: ImageParams = {
    name,
    recipe: null,
    results: [{ asset, width: 40, height: 30 }],
    current: 0,
    size: 260,
    steps: [],
    outputs: {},
  }
  const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
  if (!outcome.ok) throw new Error(outcome.message)
  return { id: (outcome.result as { id: string }).id, asset }
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-shares-'))
  await mkdir(join(dir, 'web', 'static'), { recursive: true })
  await writeFile(join(dir, 'web', 'index.html'), '<!doctype html><title>PiCreation</title>')
  await writeFile(
    join(dir, 'web', 'share.html'),
    '<!doctype html><title>分享</title><script type="module" src="./static/share-1.js"></script>',
  )
  await writeFile(join(dir, 'web', 'static', 'share-1.js'), 'console.log(1)')
  await writeFile(join(dir, 'web', 'static', 'main-1.js'), 'console.log(2)')
  kernel = await createKernel(options(join(dir, 'data')))
  server = await serve(kernel, { host: '127.0.0.1', port: 0, webRoot: join(dir, 'web') })
  base = `http://127.0.0.1:${server.port}`
  const a = await picture('灯塔', '#c0603a')
  const b = await picture('海', '#3a7ac0')
  shown = a.asset
  other = b.asset
  share = await kernel.createShare([{ node: a.id }], '作品')
})

afterAll(async () => {
  await server.close()
  await kernel.close()
  await rm(dir, { recursive: true, force: true })
})

const at = (path: string, key = share.key) => `${base}/s/${share.id}${path}${path.includes('?') ? '&' : '?'}k=${encodeURIComponent(key)}`
const like = (body: object) => fetch(at('/like'), { method: 'POST', body: JSON.stringify(body) })

describe('share links', () => {
  it('open the share page, its pictures and what it says about them with the share key alone', async () => {
    const page = await fetch(at(''))
    expect(await page.text()).toContain('<title>分享</title>')
    expect(page.headers.get('referrer-policy')).toBe('no-referrer')
    expect((await fetch(`${base}/static/share-1.js`)).status).toBe(200)
    const view = (await (await fetch(at('/data?v=viewer-one'))).json()) as ShareView
    expect(view).toMatchObject({ title: '作品', pictures: [{ name: '灯塔', width: 40, height: 30, likes: 0, liked: false }] })
    const full = await fetch(at('/p/0'))
    expect((await sharp(Buffer.from(await full.arrayBuffer())).metadata()).width).toBe(40)
    expect((await fetch(at('/t/0'))).headers.get('content-type')).toBe('image/webp')
    expect((await kernel.listShares())[0]?.views).toBeGreaterThan(0)
  })

  it.each([
    ['a call, with the key in the address', () => fetch(`${base}/rpc/session?k=${share.key}`, { method: 'POST' }), 401],
    [
      'a call, with the key as the token',
      () => fetch(`${base}/rpc/session`, { method: 'POST', headers: { authorization: `Bearer ${share.key}` } }),
      401,
    ],
    ['the event stream', () => fetch(`${base}/events?k=${share.key}`), 401],
    ['a picture of the project that is not shared', () => fetch(`${base}/assets/${other}?k=${share.key}`), 401],
    ['the shared picture by its asset id', () => fetch(`${base}/assets/${shown}?k=${share.key}`), 401],
    ['a picture number the share does not have', () => fetch(at('/p/1')), 404],
    ['the app page', () => fetch(`${base}/?k=${share.key}`), 401],
    ['a file of the app that the share page does not load', () => fetch(`${base}/static/main-1.js`), 401],
    ['the share with a wrong key', () => fetch(at('/data', 'x'.repeat(share.key.length))), 404],
  ])('reach nothing else: %s is refused', async (_, request, status) => {
    expect((await request()).status).toBe(status)
  })

  it('keep viewers’ likes, with the names they give, on the share and not in the project', async () => {
    expect((await like({ picture: 0, liked: true, viewer: 'viewer-one', name: '小王' })).status).toBe(200)
    const two = (await (await like({ picture: 0, liked: true, viewer: 'viewer-two' })).json()) as ShareView
    expect(two.pictures[0]).toMatchObject({ likes: 2, liked: true })
    expect((await kernel.listShares())[0]?.pictures[0]?.likes).toEqual([{ name: '小王' }, {}])
    await like({ picture: 0, liked: false, viewer: 'viewer-one' })
    const one = (await (await fetch(at('/data?v=viewer-one'))).json()) as ShareView
    expect(one.pictures[0]).toMatchObject({ likes: 1, liked: false })
    const doc = (await kernel.session()).document
    expect(Object.values(doc.nodes).flatMap((n) => readImage(n)?.results.map((r) => r.liked) ?? [])).toEqual([undefined, undefined])
    expect((await like({ picture: 0, liked: true, viewer: 'x' })).status).toBe(400)
  })

  it('are kept across restarts, and stop working once revoked', async () => {
    const later = await kernel.createShare([{ node: Object.keys((await kernel.session()).document.nodes)[0] ?? '' }], '')
    // Closed first, as an app quits: until then the project it has open is locked to it.
    await server.close()
    await kernel.close()
    kernel = await createKernel(options(join(dir, 'data')))
    server = await serve(kernel, { host: '127.0.0.1', port: 0, webRoot: join(dir, 'web') })
    base = `http://127.0.0.1:${server.port}`
    expect((await kernel.listShares()).map((s) => s.id)).toEqual([later.id, share.id])
    expect(later.title).toBe('未命名项目')
    await kernel.revokeShare(later.id)
    const gone = await fetch(`${base}/s/${later.id}/data?k=${encodeURIComponent(later.key)}`, { headers: { accept: 'text/html' } })
    expect(gone.status).toBe(404)
    expect(await gone.text()).toContain('无效或已被撤销')
    expect((await kernel.listShares()).map((s) => s.id)).toEqual([share.id])
  })

  const workflow = `${'b'.repeat(64)}.json`
  const recipe = defaultRecipe(
    { model: 'm', tier: 'high', width: 64, height: 64, count: 1 },
    { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
  )
  it.each([
    ['as its picture', { asset: workflow }],
    ['as its video’s poster', { kind: 'video', asset: `${'c'.repeat(64)}.mp4`, poster: workflow }],
    [
      'as an input of its run',
      { asset: `${'d'.repeat(64)}.png`, made: { recipe, inputs: [{ role: 'reference', node: 'n', asset: workflow }] } },
    ],
  ])('never serve a project’s workflow file, as no card may name one %s', async (_, result) => {
    const params = {
      name: '工作流',
      recipe: null,
      results: [{ width: 40, height: 30, ...result }],
      current: 0,
      size: 260,
      steps: [],
      outputs: {},
    }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    expect(outcome.ok).toBe(false)
  })
})

describe('share links on the local network', () => {
  let lan: Server
  let at = (path: string) => path

  beforeAll(async () => {
    lan = await serve(kernel, { host: '127.0.0.1', port: 0, webRoot: join(dir, 'web'), sharesOnly: true })
    at = (path) => `http://127.0.0.1:${lan.port}${path}`
  })

  afterAll(() => lan.close())

  const link = (path: string, key = share.key) => at(`/s/${share.id}${path}?k=${encodeURIComponent(key)}`)
  const owner = { authorization: `Bearer ${TOKEN}` }

  it('open the share page, the files it loads, its data and its pictures with the share key', async () => {
    expect(await (await fetch(link(''))).text()).toContain('<title>分享</title>')
    expect((await fetch(at('/static/share-1.js'))).status).toBe(200)
    expect(((await (await fetch(link('/data'))).json()) as ShareView).title).toBe('作品')
    expect((await fetch(link('/p/0'))).status).toBe(200)
  })

  it.each([
    ['the hello', () => fetch(at('/hello'))],
    ['the app page', () => fetch(at('/'), { headers: owner })],
    ['the app page with the launch token in the address', () => fetch(at(`/?token=${TOKEN}`))],
    ['a call with the launch token', () => fetch(at('/rpc/session'), { method: 'POST', headers: owner })],
    ['the event stream with the launch token', () => fetch(at('/events'), { headers: owner })],
    ['a picture of the project with the launch token', () => fetch(at(`/assets/${shown}`), { headers: owner })],
    ['a small picture of the project with the launch token', () => fetch(at(`/thumbs/64/${other}`), { headers: owner })],
    ['a file of the app that the share page does not load', () => fetch(at('/static/main-1.js'))],
    ['pairing', () => fetch(at('/pair'), { method: 'POST', body: JSON.stringify({ code: '123456' }) })],
    ['the admin channel', () => fetch(at('/admin/tokens.list'), { method: 'POST' })],
    ['MCP', () => fetch(at('/mcp'), { method: 'POST', headers: owner })],
    ['the share with a wrong key', () => fetch(link('/data', 'x'.repeat(share.key.length)))],
  ])('serve nothing else, %s', async (_, request) => {
    expect((await request()).status).toBe(404)
  })
})

describe('share links of a project moved to another folder', () => {
  it('keep showing its pictures, from there, and its share card lists them', async () => {
    const before = (await kernel.session()).project.dir
    await kernel.newProject()
    await mkdir(join(dir, 'bigger'))
    const [moved] = await kernel.relocateProjects([before], join(dir, 'bigger'))
    const full = await fetch(at('/p/0'))
    const width = full.ok ? (await sharp(Buffer.from(await full.arrayBuffer())).metadata()).width : full.status
    await kernel.openProject(moved?.to ?? '')
    expect([width, (await kernel.listShares()).map((s) => s.id)]).toEqual([40, [share.id]])
  })
})

it('a share link opens nothing while its project is in the trash, and its pictures again once that is restored', async () => {
  const data = await mkdtemp(join(tmpdir(), 'picreation-share-trash-'))
  try {
    const [from, trashed] = [join(data, '海边'), join(data, '.trash', '海边-20261223120000')]
    const shares = new Shares(join(data, 'shares'), () => {})
    await shares.load()
    const { id, key } = await shares.create(from, '作品', [{ name: '灯塔', asset: `${'a'.repeat(64)}.png`, width: 40, height: 30 }])
    await shares.move(from, trashed)
    expect(shares.open(id, key)).toBeNull()
    await shares.move(trashed, from)
    expect(shares.open(id, key)?.picture(0)?.path).toContain(from)
  } finally {
    await rm(data, { recursive: true, force: true })
  }
})

describe('replaying a project share move', () => {
  it('keeps the destination’s newer activity and clears the stale source copy', async () => {
    const data = await mkdtemp(join(tmpdir(), 'picreation-share-move-'))
    try {
      const from = join(data, 'from')
      const to = join(data, 'to')
      const source = new Shares(data, () => {})
      await source.load()
      const made = await source.create(from, '作品', [{ name: '灯塔', asset: `${'a'.repeat(64)}.png`, width: 40, height: 30 }])
      const stale = new Shares(data, () => {})
      await stale.load()
      await source.move(from, to)
      const target = source.open(made.id, made.key)!
      await target.visit()
      await target.visit()
      await target.like(0, 'viewer-one', true, '小王')
      await stale.open(made.id, made.key)!.visit()
      const replay = new Shares(data, () => {})
      await replay.load()
      await replay.move(from, to)
      expect([replay.list(from), replay.list(to)]).toEqual([
        [],
        [expect.objectContaining({ id: made.id, views: 2, pictures: [expect.objectContaining({ likes: [{ name: '小王' }] })] })],
      ])
    } finally {
      await rm(data, { recursive: true, force: true })
    }
  })
})
