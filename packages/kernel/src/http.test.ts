import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { get as getPlain, request } from 'node:http'
import { get } from 'node:https'
import { Server as NetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SKILLS_DIR } from '@picreation/agent/skills'
import type { NodeRecord } from '@picreation/core'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { triangle } from './fakeMesh'
import { lies, photo, UPRIGHT } from './fakePhoto'
import { basePath, platform, RPC_BODY_LIMIT, serve, type Server } from './http'
import { FORMAT } from './formats'
import type { KernelReport, ShellMessage } from './cli'
import { GatewayLink, type GatewayAsk } from './gatewayLink'
import { createKernel, type Kernel } from './kernel'
import { bindCalls } from './routes'
import type { AskRequest, PendingAsk } from './shared/ask'
import { ROLES, type Presence, type Principal, type Scope } from './shared/auth'
import {
  CALLS,
  materialThumbUrl,
  materialUrl,
  PROTOCOL,
  thumbUrl,
  type BackendInfo,
  type ContributionsState,
  type LogBatch,
  type LogState,
  type ImportReport,
  type ProjectSummary,
  type HistoryNews,
  type PersonNews,
  type Session,
  type Update,
} from './shared/api'
import { activeCut, filmId, readFilm } from './shared/film'
import { defaultRecipe, fitRecipe, IMAGE, readImage, type ImageParams } from './shared/image'
import type { MaterialsPage, MaterialsState } from './shared/materials'
import { DEFAULT_NET } from './shared/prefs'
import { call as defineCall, CLIENT_HEADER, KernelError, PATH_KEYWORD } from './shared/rpc'
import { Unreachable } from './machines/client'
import type { AgentMode } from './shared/agentMode'
import { replying } from './fixtures/decided'
import type { AgentQuestion } from './shared/question'
import { patched, type Person } from './workspace'

const TOKEN = 'test-token'
const TEST = { plumbing: 'a test' }
const auth = { authorization: `Bearer ${TOKEN}` }
const ADMIN = 'admin-secret'
/** The smallest PNG there is: one transparent pixel. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==', 'base64')
/** A valid ISO BMFF file signature; Project.putFile validates the header before accepting media. */
const MP4 = Buffer.from([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])

let dir = ''
let kernel: Kernel
let server: Server
let base = ''
/** The fake backend, once the plugin host has started it. */
let backendReady: Promise<BackendInfo>

beforeAll(async () => {
  // Resolved, as the gateway holds folders, so the fake gateway's own-folder check agrees with the kernel's (`jailed`)
  // where the temp folder is reached through a link, as macOS's is.
  dir = await realpath(await mkdtemp(join(tmpdir(), 'picreation-http-')))
  // Only the fake backend, which paints without a GPU or network; the plugin host inherits how fast it pretends to be.
  // A picture's 30 steps take 0.6 s: long enough to outlast the quarter second the kernel holds progress back, so its
  // previews are announced before it is made.
  process.env['PICREATION_MOCK_STEP_MS'] = '20'
  await mkdir(join(dir, 'plugins'))
  await symlink(fileURLToPath(new URL('../../../plugins/fake-backend', import.meta.url)), join(dir, 'plugins', 'fake-backend'))
  // A plugin of declarations only, as a site plugin is: no host code, a credential to fill in.
  await mkdir(join(dir, 'plugins', 'keys-only'))
  await writeFile(
    join(dir, 'plugins', 'keys-only', 'manifest.json'),
    JSON.stringify({
      schemaVersion: 2,
      id: 'acme.keys-only',
      version: '0.1.0',
      name: '只有凭据',
      engines: { '@picreation/plugin-api': '^0.7.0' },
      contributes: { credentials: { token: { type: 'secret', title: '令牌' } } },
    }),
  )
  // A plugin of mirror rules only: one upstream with no probe file, so its status shows without a request leaving.
  await mkdir(join(dir, 'plugins', 'rules-only'))
  await writeFile(
    join(dir, 'plugins', 'rules-only', 'manifest.json'),
    JSON.stringify({
      schemaVersion: 2,
      id: 'acme.rules-only',
      version: '0.1.0',
      name: '只有镜像规则',
      engines: { '@picreation/plugin-api': '^0.7.0' },
      contributes: { mirrors: ['rules.json'] },
    }),
  )
  await writeFile(
    join(dir, 'plugins', 'rules-only', 'rules.json'),
    JSON.stringify({ schemaVersion: 1, upstreams: [{ id: 'acme', name: 'Acme', match: ['https://acme.invalid/{path*}'] }], mirrors: [] }),
  )
  // Settings that name paths on the kernel's machine, which a person on a server may only point into their own folder.
  await mkdir(join(dir, 'plugins', 'paths-only'))
  await writeFile(
    join(dir, 'plugins', 'paths-only', 'manifest.json'),
    JSON.stringify({
      schemaVersion: 2,
      id: 'acme.paths-only',
      version: '0.1.0',
      name: '只有路径设置',
      engines: { '@picreation/plugin-api': '^0.7.0' },
      contributes: { settings: { workflow: { type: 'file', title: '工作流' }, models: { type: 'folders', title: '模型文件夹' } } },
    }),
  )
  // Commands of each effect with no host code to handle them, so a call that passes the scope check answers unavailable.
  await mkdir(join(dir, 'plugins', 'commands-only'))
  await writeFile(
    join(dir, 'plugins', 'commands-only', 'manifest.json'),
    JSON.stringify({
      schemaVersion: 2,
      id: 'acme.commands-only',
      version: '0.1.0',
      name: '只有命令',
      engines: { '@picreation/plugin-api': '^0.7.0' },
      contributes: {
        commands: [
          { id: 'peek', title: '查看', effect: 'read' },
          { id: 'tidy', title: '整理', effect: 'edit' },
          { id: 'render', title: '生成', effect: 'run' },
        ],
      },
    }),
  )
  // Plugins with a page module and nothing else, with files beside its ui folder and links out of it: one to use, one to
  // turn off, and one whose manifest does not declare the module.
  await writeFile(join(dir, 'outside.js'), 'export const outside = true\n')
  for (const [name, ui] of [
    ['ui-panel', true],
    ['ui-off', true],
    ['ui-undeclared', false],
  ] as const) {
    const plugin = join(dir, 'plugins', name)
    await mkdir(join(plugin, 'ui'), { recursive: true })
    await writeFile(
      join(plugin, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 2,
        id: `acme.${name}`,
        version: '0.1.0',
        name: '面板',
        engines: { '@picreation/plugin-api': '^0.7.0' },
        ...(ui ? { ui: 'ui/index.js' } : {}),
      }),
    )
    await writeFile(join(plugin, 'ui', 'index.js'), 'export const Panel = () => null\n')
    await writeFile(join(plugin, 'ui', 'page.html'), '<!doctype html><script>alert(1)</script>')
    await writeFile(join(plugin, 'secret.js'), 'export const secret = true\n')
    await symlink(join(plugin, 'secret.js'), join(plugin, 'ui', 'linked.js'))
    await symlink(join(dir, 'outside.js'), join(plugin, 'ui', 'escape.js'))
    // Icons anywhere in the plugin folder, and links that pass a script or a file outside it off as one.
    await mkdir(join(plugin, 'icons'))
    await writeFile(join(plugin, 'icons', 'site.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    await symlink(join(plugin, 'secret.js'), join(plugin, 'icons', 'secret.svg'))
    await symlink(join(dir, 'outside.svg'), join(plugin, 'icons', 'escape.svg'))
  }
  await writeFile(join(dir, 'outside.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
  await mkdir(join(dir, 'web'))
  await writeFile(join(dir, 'web', 'index.html'), '<!doctype html><title>PiCreation</title>')
  kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    // Built in, so there is a plugin that cannot be removed.
    builtInPlugins: join(dir, 'plugins'),
    version: '1.2.3',
    fakeBackend: true,
    token: TOKEN,
  })
  backendReady = new Promise((resolve) => kernel.on('backend', (backend) => backend.backends.some((b) => b.ready) && resolve(backend)))
  server = await serve(kernel, { host: '127.0.0.1', port: 0, adminSecret: ADMIN, webRoot: join(dir, 'web') })
  base = `http://127.0.0.1:${server.port}`
})

afterAll(async () => {
  await server.close()
  await kernel.close()
  await rm(dir, { recursive: true, force: true })
})

/** Calls the kernel with the launch token, or with `token`. */
const callAs = async (token: string, name: string, ...args: unknown[]) => {
  const res = await fetch(`${base}/rpc/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(args),
  })
  return { status: res.status, body: (await res.json()) as unknown }
}
const call = (name: string, ...args: unknown[]) => callAs(TOKEN, name, ...args)

/** Makes a token through the admin channel's handlers. */
const makeToken = async (scopes: Scope[], ttlMs: number | null = null) =>
  (await kernel.admin('tokens.create', [{ name: '测试', kind: 'person', scopes, ttlMs }])) as { principal: Principal; token: string }

/**
 * Opens the event stream, as the page `client` when given and with `token`, and any other `headers`, with `method`;
 * resolves once the kernel listens.
 */
async function openStream(client?: string, token = TOKEN, at = base, headers: Record<string, string> = {}, method = 'GET') {
  const res = await fetch(`${at}/events${client ? `?client=${client}` : ''}`, {
    method,
    headers: { ...headers, authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw new Error(`the event stream was refused with ${res.status}`)
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
  let text = ''
  // The stream says it is connected before anything else, so nothing the test does next can run before the kernel listens.
  while (!text.includes('\n\n')) text += (await reader.read()).value ?? ''
  /** Every channel heard so far, in order. */
  const heard: string[] = []
  return {
    heard,
    /** Reads until `match` takes an event on `channel`. */
    async next<T>(channel: string, match: (payload: T) => boolean): Promise<T> {
      for (;;) {
        for (const block of text.split('\n\n').slice(0, -1)) {
          const [, name, data] = block.match(/^event: (.+)\ndata: (.+)$/) ?? []
          if (name) heard.push(name)
          if (name === channel && data && match(JSON.parse(data) as T)) {
            text = text.slice(text.indexOf(block) + block.length + 2)
            return JSON.parse(data) as T
          }
        }
        text = text.slice(text.lastIndexOf('\n\n') + 2)
        const { value, done } = await reader.read()
        if (done) throw new Error('the event stream ended')
        text += value
      }
    },
    /** Resolves once the kernel has ended the stream, whether cleanly or by dropping the connection. */
    async ended(): Promise<void> {
      for (;;) if ((await reader.read().catch(() => ({ done: true }))).done) return
    },
    close: () => reader.cancel(),
  }
}

/** Reads the event stream, opened with `method`, until `match` takes an event, then stops reading. */
async function nextEvent<T>(channel: string, match: (payload: T) => boolean, cause: () => Promise<unknown>, method = 'GET'): Promise<T> {
  const stream = await openStream(undefined, TOKEN, base, {}, method)
  await cause()
  try {
    return await stream.next(channel, match)
  } finally {
    await stream.close()
  }
}

const picture = (prompt: string, backend: BackendInfo): ImageParams => ({
  name: prompt,
  recipe: defaultRecipe({ model: '', tier: '', width: 256, height: 256, count: 1 }, backend, prompt),
  results: [],
  current: 0,
  size: 260,
  steps: [],
  outputs: {},
})

describe('the HTTP layer', () => {
  it('says what it is without a token, so a client can refuse a kernel of another protocol', async () => {
    const res = await fetch(`${base}/hello`)
    expect(await res.json()).toEqual({ app: 'PiCreation', version: '1.2.3', protocol: PROTOCOL })
  })

  it.each([
    ['a call', '/rpc/session', 'POST'],
    ['the event stream', '/events', 'GET'],
    ['a picture', '/assets/x.png', 'GET'],
    ['a preview', '/previews/x', 'GET'],
    ['the page', '/', 'GET'],
  ])('refuses %s without the token', async (_, path, method) => {
    expect((await fetch(`${base}${path}`, { method })).status).toBe(401)
  })

  it('tells a person in a browser why, on a page, when the address has no token', async () => {
    const res = await fetch(`${base}/index.html`, { headers: { accept: 'text/html' } })
    expect(res.status).toBe(401)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(await res.text()).toContain('缺少访问令牌')
  })

  it('answers calls with the token', async () => {
    const session = await call('session')
    expect(session.status).toBe(200)
    expect((session.body as Session).app.version).toBe('1.2.3')
  })

  it.each([
    ['removing a built-in plugin', 'removePlugin', ['picreation.fake-backend'], 422, 'refused', '内置插件无法卸载，可将其停用'],
    ['removing a plugin that is not there', 'removePlugin', ['nobody.nothing'], 404, 'not-found', 'no plugin nobody.nothing'],
    ['a call that is not there', 'noSuchCall', [], 404, 'not-found', 'no call noSuchCall'],
    ['revoking a share that is not there', 'revokeShare', ['nobody'], 404, 'not-found', '没有这个分享'],
  ])('answers %s with its message and the status and code of why it failed', async (_, name, args, status, code, error) => {
    // The plugins are found after the kernel starts.
    await backendReady
    expect(await call(name, ...args)).toEqual({ status, body: { error, code } })
  })

  it.each([
    ['a project folder given as a relative path', 'openProject', ['relative/dir'], '[0]'],
    ['nodes to run that are not a list', 'run', ['n1'], '[0]'],
    ['a model card with a field it does not have', 'setModelCard', ['m1', { colour: 'red' }], '[1]'],
    ['a malformed recipe', 'check', ['n1', { width: 'big' }], '[1]'],
    ['an undo naming a step by something other than a revision', 'undo', [0, { step: 'last' }], '[1].step'],
    ['a run of edit steps marked free by something other than true', 'runSteps', ['n1', 's', { free: 'yes' }], '[2].free'],
  ])('refuses %s as invalid, naming the argument', async (_, name, args, at) => {
    const { status, body } = await call(name, ...args)
    expect(status).toBe(400)
    expect(body).toMatchObject({ code: 'invalid', error: expect.stringContaining(`at ${at}`) as string })
  })

  it('checks the arguments of an in-process call as it does over HTTP', async () => {
    await expect(kernel.openProject('relative/dir')).rejects.toMatchObject({ name: 'KernelError', code: 'invalid' })
  })

  it('refuses a call whose body is over the limit', async () => {
    const res = await fetch(`${base}/rpc/session`, { method: 'POST', headers: auth, body: Buffer.alloc(RPC_BODY_LIMIT + 1) })
    expect(res.status).toBe(413)
    expect(await res.json()).toMatchObject({ code: 'invalid' })
  })

  it('tells a handler which tab called, by its x-picreation-client header, and no tab for an in-process call', async () => {
    const echo = bindCalls({ whoCalled: defineCall('view').returns<string | undefined>(TEST) }, { whoCalled: (ctx) => ctx.client })
    const own = await serve({ ...kernel, dispatch: echo.dispatch }, { host: '127.0.0.1', port: 0 })
    try {
      const res = await fetch(`http://127.0.0.1:${own.port}/rpc/whoCalled`, {
        method: 'POST',
        headers: { ...auth, [CLIENT_HEADER]: 'tab-1' },
      })
      expect(await res.json()).toBe('tab-1')
      expect(await echo.calls.whoCalled()).toBeUndefined()
    } finally {
      await own.close()
    }
  })

  it.each(['ENOSPC', 'EDQUOT'])('answers a call that %s failed in words for the person, and the system’s own beside them', async (code) => {
    const full = Object.assign(new Error(`${code}: no room, open '/home/ming/prefs.json'`), { code })
    const failing = bindCalls({ fail: defineCall('view').returns(TEST) }, { fail: () => Promise.reject(full) })
    const own = await serve({ ...kernel, dispatch: failing.dispatch }, { host: '127.0.0.1', port: 0 })
    const logged = vi.spyOn(console, 'error').mockReturnValue()
    try {
      const res = await fetch(`http://127.0.0.1:${own.port}/rpc/fail`, { method: 'POST', headers: auth })
      const said = { error: '磁盘空间不足，腾出空间后重试', code: 'unavailable', detail: full.message }
      expect([res.status, await res.json()]).toEqual([503, said])
      expect(logged.mock.calls).toEqual([['[rpc]', 'fail', full]])
    } finally {
      logged.mockRestore()
      await own.close()
    }
  })

  // The messages quote a machine's user and address, as an ssh failure does, which the log is not to hold.
  const refused = new KernelError('unavailable', '远程机器不再接受这台电脑的密钥：root@203.0.113.7: Permission denied (publickey).')
  const away = new Unreachable('连不上远程机器：ssh: connect to host 203.0.113.7 port 22: Connection timed out')
  const bug = new Error('坏了')
  it.each([
    ['a failure it can name in one line, by its code', refused, 503, 'warn', ['[rpc] fail: unavailable']],
    ['a machine out of reach in one line, by its code', away, 503, 'warn', ['[rpc] fail: unavailable']],
    ['a bug with its stack', bug, 500, 'error', ['[rpc]', 'fail', bug]],
  ] as const)('logs %s', async (_, error, status, level, line) => {
    const failing = bindCalls({ fail: defineCall('view').returns(TEST) }, { fail: () => Promise.reject(error) })
    const own = await serve({ ...kernel, dispatch: failing.dispatch }, { host: '127.0.0.1', port: 0 })
    const logged = { warn: vi.spyOn(console, 'warn').mockReturnValue(), error: vi.spyOn(console, 'error').mockReturnValue() }
    try {
      const res = await fetch(`http://127.0.0.1:${own.port}/rpc/fail`, { method: 'POST', headers: auth })
      expect(res.status).toBe(status)
      expect(logged[level === 'warn' ? 'error' : 'warn']).not.toHaveBeenCalled()
      expect(logged[level]).toHaveBeenCalledOnce()
      expect(logged[level].mock.calls[0]).toEqual(line)
    } finally {
      logged.warn.mockRestore()
      logged.error.mockRestore()
      await own.close()
    }
  })

  it('puts a question to a page only while its event stream is open, and takes the answer its calls give', async () => {
    const question: AskRequest = { title: '继续吗？', accept: '继续', origin: { kind: 'plugin', label: '测试' }, client: 'tab-a' }
    expect(await kernel.ask(question)).toEqual({ action: 'unavailable' })
    const page = await openStream('tab-a')
    try {
      const answer = kernel.ask(question)
      const [shown] = await page.next<PendingAsk[]>('asks', (list) => list.length === 1)
      const res = await fetch(`${base}/rpc/answerAsk`, {
        method: 'POST',
        headers: { ...auth, [CLIENT_HEADER]: 'tab-a' },
        body: JSON.stringify([shown?.id, { action: 'accept', values: {} }]),
      })
      expect(res.status).toBe(200)
      expect(await answer).toEqual({ action: 'accept', values: {} })
      expect(await page.next<PendingAsk[]>('asks', (list) => list.length === 0)).toEqual([])
    } finally {
      await page.close()
    }
  })

  it('cancels the questions put to a page when its event stream closes', async () => {
    const page = await openStream('tab-b')
    const answer = kernel.ask({ title: '继续吗？', accept: '继续', origin: { kind: 'plugin', label: '测试' }, client: 'tab-b' })
    await page.close()
    expect(await answer).toEqual({ action: 'cancel' })
  })

  // A POST stream is for a page behind a proxy that holds a GET's answer back until it ends.
  it.each(['GET', 'POST'])('pushes the change a call made to the event stream opened with %s', async (method) => {
    const update = await nextEvent<Update>(
      'update',
      (u) => u.broadcast.changes.some((c) => c.table === 'nodes'),
      () =>
        call('execute', { command: 'node.create', args: { type: 'note', position: { x: 1, y: 2 }, params: { name: '便签', text: '' } } }),
      method,
    )
    expect(update.broadcast.changes[0]?.after).toMatchObject({ type: 'note', position: { x: 1, y: 2 } })
  })

  it('stores an uploaded picture and serves it back for good', async () => {
    const upload = await fetch(`${base}/assets`, { method: 'POST', headers: auth, body: PNG })
    const { id } = (await upload.json()) as { id: string }
    const res = await fetch(`${base}/assets/${id}`, { headers: auth })
    expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('cache-control')).toContain('immutable')
  })

  it('serves validated models by authenticated asset URL with byte ranges but no thumbnail or media upload', async () => {
    const bytes = triangle()
    const id = `${createHash('sha256').update(bytes).digest('hex')}.glb`
    const path = kernel.assetPath(id)!
    await writeFile(path, bytes)
    try {
      const url = `${base}/assets/${id}`
      expect((await fetch(url)).status).toBe(401)
      const file = await fetch(url, { headers: auth })
      expect(file.headers.get('content-type')).toBe('model/gltf-binary')
      expect(file.headers.get('x-content-type-options')).toBe('nosniff')
      expect(Buffer.from(await file.arrayBuffer())).toEqual(bytes)
      const part = await fetch(url, { headers: { ...auth, range: 'bytes=0-11' } })
      expect([part.status, part.headers.get('content-range')]).toEqual([206, `bytes 0-11/${bytes.length}`])
      expect(Buffer.from(await part.arrayBuffer())).toEqual(bytes.subarray(0, 12))
      expect((await fetch(`${base}/thumbs/256/${id}`, { headers: auth })).status).toBe(404)
      expect((await fetch(`${base}/media`, { method: 'POST', headers: auth, body: new Uint8Array(bytes) })).status).toBe(400)
      await writeFile(path, triangle(2))
      expect((await fetch(url, { headers: auth })).status).toBe(404)
    } finally {
      await rm(path, { force: true })
    }
  })

  it('streams a supported media upload into the project while leaving picture-only /assets validation unchanged', async () => {
    const upload = await fetch(`${base}/media`, { method: 'POST', headers: auth, body: MP4 })
    const { id } = (await upload.json()) as { id: string }
    expect(id).toMatch(/^[0-9a-f]{64}\.mp4$/)
    expect(Buffer.from(await (await fetch(`${base}/assets/${id}`, { headers: auth })).arrayBuffer())).toEqual(MP4)

    const invalid = await fetch(`${base}/media`, { method: 'POST', headers: auth, body: 'not media' })
    expect([invalid.status, await invalid.json()]).toEqual([400, { error: '不支持的媒体格式', code: 'invalid' }])
  })

  it('serves a thumbnail in the width asked for, made once and then read from the data folder', async () => {
    const wide = await sharp({ create: { width: 600, height: 300, channels: 3, background: '#3060a0' } })
      .png()
      .toBuffer()
    const { id } = (await (await fetch(`${base}/assets`, { method: 'POST', headers: auth, body: wide })).json()) as { id: string }
    const thumb = () => fetch(`${base}/thumbs/256/${id}`, { headers: auth })
    const made = await thumb()
    expect([made.headers.get('content-type'), made.headers.get('cache-control')]).toEqual([
      'image/webp',
      expect.stringContaining('immutable'),
    ])
    const bytes = Buffer.from(await made.arrayBuffer())
    expect((await sharp(bytes).metadata()).width).toBe(256)
    const kept = join(dir, 'data', 'thumbs', '256', `${id}.webp`)
    expect(await readFile(kept)).toEqual(bytes)
    // Whatever is kept is what is served, so the picture is not made again.
    const marked = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#000' } })
      .webp()
      .toBuffer()
    await writeFile(kept, marked)
    expect(Buffer.from(await (await thumb()).arrayBuffer())).toEqual(marked)
  })

  it('serves the thumbnail of a photo upright, though one of it was kept as the camera stored it', async () => {
    const id = await kernel.importImage(new Uint8Array(await photo(6).jpeg().toBuffer()))
    await mkdir(join(dir, 'data', 'thumbs', '256'), { recursive: true })
    await photo(6)
      .webp()
      .toFile(join(dir, 'data', 'thumbs', '256', `${id}.webp`))
    const made = await fetch(`${base}/${thumbUrl(id)}`, { headers: auth })
    expect(await lies(Buffer.from(await made.arrayBuffer()))).toEqual(UPRIGHT)
  })

  it.each(['300/', '2048/', ''])('answers 404 for a thumbnail at /thumbs/%s<id>, a width it is not made in', async (width) => {
    const { id } = (await (await fetch(`${base}/assets`, { method: 'POST', headers: auth, body: PNG })).json()) as { id: string }
    expect((await fetch(`${base}/thumbs/${width}${id}`, { headers: auth })).status).toBe(404)
  })

  it('serves a library thumbnail only for a listed key', async () => {
    const id = `${createHash('sha256').update(PNG).digest('hex')}.png`
    const other = join(dir, 'projects', 'Other')
    await mkdir(join(other, 'assets'), { recursive: true })
    await writeFile(join(other, 'assets', id), PNG)
    const node = {
      id: 'n',
      type: IMAGE,
      position: { x: 0, y: 0 },
      params: { name: 'n', recipe: null, results: [{ asset: id, width: 1, height: 1 }], current: 0, size: 100 },
    }
    await writeFile(
      join(other, 'project.json'),
      JSON.stringify({ version: FORMAT, name: 'Other', document: { nodes: { n: node }, edges: {} } }),
    )
    const { body } = await call('listProjects')
    const listed = (body as ProjectSummary[]).find((p) => p.dir === other)
    expect(listed?.cover).toBe(id)
    const thumb = (key: string, asset: string) => fetch(`${base}/library/${key}/thumbs/256/${asset}`, { headers: auth })
    const served = await thumb(listed!.key, id)
    expect([served.status, served.headers.get('content-type')]).toEqual([200, 'image/webp'])
    expect((await thumb('0123456789abcdef', id)).status).toBe(404)
    expect((await thumb(listed!.key, 'project.json')).status).toBe(404)
  })

  it('takes a file for 素材库, tells its pages, and serves it by its hash whole, in ranges and small', async () => {
    const wide = await sharp({ create: { width: 600, height: 300, channels: 3, background: '#a06030' } })
      .png()
      .toBuffer()
    const { upload } = (await (await fetch(`${base}/materials`, { method: 'POST', headers: auth, body: wide })).json()) as {
      upload: string
    }
    const hash = createHash('sha256').update(wide).digest('hex')
    await nextEvent<MaterialsState>(
      'materials',
      (state) => state.counts.all > 0,
      async () =>
        expect((await call('addMaterials', [{ upload, name: '沙丘.png' }])).body).toEqual([{ id: expect.any(String), was: 'new' }]),
    )
    expect((await call('queryMaterials', { text: '沙丘' })).body).toMatchObject({ tiles: [{ name: '沙丘', hash }], total: 1 })
    const at = (path: string, headers = {}) => fetch(`${base}/${path}`, { headers: { ...auth, ...headers } })
    const whole = await at(materialUrl(hash))
    expect([whole.headers.get('content-type'), Buffer.from(await whole.arrayBuffer())]).toEqual(['image/png', wide])
    const part = await at(materialUrl(hash), { range: 'bytes=10-19' })
    expect([part.status, Buffer.from(await part.arrayBuffer())]).toEqual([206, wide.subarray(10, 20)])
    const small = await at(materialThumbUrl(hash, 256))
    expect((await sharp(Buffer.from(await small.arrayBuffer())).metadata()).width).toBe(256)
    for (const none of [materialUrl('0'.repeat(64)), 'materials/index.sqlite']) expect((await at(none)).status).toBe(404)
    // One that is not there now may be soon.
    const later = await at(materialThumbUrl('0'.repeat(64), 256))
    expect([later.status, later.headers.get('cache-control')]).toEqual([404, 'no-store'])
  })

  it('serves the files of a folder linked to 素材库 from there, and what small picture it has while the folder is away', async () => {
    const [folder, elsewhere] = [join(dir, 'linked'), join(dir, 'elsewhere')]
    await mkdir(folder)
    const grass = await sharp({ create: { width: 2000, height: 10, channels: 3, background: '#206040' } })
      .png()
      .toBuffer()
    await writeFile(join(folder, '草地.png'), grass)
    // A file written just now would be left alone for a moment.
    await utimes(join(folder, '草地.png'), 1, 1)
    const hash = createHash('sha256').update(grass).digest('hex')
    const id = (await call('linkMaterials', folder)).body
    const stands = (state: object) =>
      vi.waitFor(async () => expect((await call('openMaterials')).body).toMatchObject({ left: 0, folders: [state] }), { timeout: 4_000 })
    const at = (path: string) => fetch(`${base}/${path}`, { headers: auth })
    await stands({ id, path: folder, count: 1 })
    expect(Buffer.from(await (await at(materialUrl(hash))).arrayBuffer())).toEqual(grass)
    await rename(folder, elsewhere)
    await stands({ missing: true, count: 1 })
    expect((await at(materialUrl(hash))).status).toBe(404)
    const small = await at(materialThumbUrl(hash, 1024))
    expect([small.headers.get('cache-control'), (await sharp(await small.arrayBuffer()).metadata()).width]).toEqual(['no-store', 512])
    await call('relocateMaterials', id, elsewhere)
    await stands({ path: elsewhere, count: 1 })
    expect((await at(materialThumbUrl(hash, 1024))).headers.get('cache-control')).toContain('immutable')
    await call('unlinkMaterials', id)
    expect((await call('openMaterials')).body).toMatchObject({ folders: [] })
  })

  it('serves an SVG of 素材库 so that no script in it runs when it is opened by itself', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    const { upload } = (await (await fetch(`${base}/materials`, { method: 'POST', headers: auth, body: svg })).json()) as { upload: string }
    await call('addMaterials', [{ upload }])
    const { headers } = await fetch(`${base}/${materialUrl(createHash('sha256').update(svg).digest('hex'))}`, { headers: auth })
    expect([headers.get('content-type'), headers.get('content-security-policy')]).toEqual([
      'image/svg+xml',
      expect.stringMatching(/^default-src 'none';.*\bsandbox$/),
    ])
  })

  it('serves the skills MCP offers as files with the token, and no other file', async () => {
    const skill = await fetch(`${base}/skills/picreation/SKILL.md`, { headers: auth })
    expect([skill.status, skill.headers.get('content-type'), await skill.text()]).toEqual([
      200,
      'text/markdown; charset=utf-8',
      await readFile(join(SKILLS_DIR, 'picreation', 'SKILL.md'), 'utf8'),
    ])
    const whole = await fetch(`${base}/skills/picreation.zip`, { headers: auth })
    expect([whole.status, whole.headers.get('content-type')]).toEqual([200, 'application/zip'])
    expect((await fetch(`${base}/skills/picreation/SKILL.md`)).status).toBe(401)
    expect((await fetch(`${base}/skills/picreation/nothing.md`, { headers: auth })).status).toBe(404)
  })

  it('lets a page in by the token in its address, with a cookie its pictures and events carry too', async () => {
    const login = await fetch(`${base}/?token=${TOKEN}`, { redirect: 'manual' })
    expect(login.status).toBe(302)
    const cookie = login.headers.get('set-cookie')!
    expect(cookie).toMatch(/HttpOnly; SameSite=Strict/)
    const page = await fetch(`${base}/`, { headers: { cookie: cookie.split(';')[0]! } })
    expect(await page.text()).toContain('<title>PiCreation</title>')
    expect(cookie).not.toMatch(/Secure/)
  })

  it('marks the cookie Secure under TLS', async () => {
    const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/tls/${name}`, import.meta.url))
    const secure = await serve(kernel, { host: '127.0.0.1', port: 0, tls: { cert: fixture('cert.pem'), key: fixture('key.pem') } })
    try {
      expect(secure.url).toBe(`https://127.0.0.1:${secure.port}/`)
      const cookie = await new Promise<string | undefined>((resolve, reject) => {
        get(`${secure.url}?token=${TOKEN}`, { rejectUnauthorized: false }, (res) => {
          res.resume()
          resolve(res.headers['set-cookie']?.[0])
        }).on('error', reject)
      })
      expect(cookie).toMatch(/HttpOnly; SameSite=Strict; Path=\/; Secure$/)
    } finally {
      await secure.close()
    }
  })

  it('listens on the next free port above a taken one when told to', async () => {
    const next = await serve(kernel, { host: '127.0.0.1', port: server.port, nextFree: true })
    try {
      expect(next.port).toBeGreaterThan(server.port)
      expect((await fetch(`${next.url}?token=${TOKEN}`, { redirect: 'manual' })).status).toBe(302)
    } finally {
      await next.close()
    }
  })

  it('listens on the next port when Windows keeps the one asked for from it', async () => {
    const listen = vi.spyOn(NetServer.prototype, 'listen')
    listen.mockImplementationOnce(function (this: NetServer) {
      process.nextTick(() => this.emit('error', Object.assign(new Error('listen EACCES'), { code: 'EACCES' })))
      return this
    })
    const next = await serve(kernel, { host: '127.0.0.1', port: server.port - 1, nextFree: true })
    listen.mockRestore()
    await next.close()
    expect(next.port).toBeGreaterThan(server.port)
  })

  it('fails on a taken port when not told to look further', async () => {
    await expect(serve(kernel, { host: '127.0.0.1', port: server.port })).rejects.toMatchObject({ code: 'EADDRINUSE' })
  })

  it('makes a picture with the fake backend in the plugin host', { timeout: 20_000 }, async () => {
    const params = picture('灯塔', await backendReady)
    const created = await call('execute', { command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    const id = (created.body as { result: { id: string } }).result.id
    const made = (u: Update) => {
      const change = u.broadcast.changes.find((c) => c.table === 'nodes' && c.id === id)
      return readImage(change?.after as NodeRecord | undefined)?.results[0]
    }
    const update = await nextEvent<Update>(
      'update',
      (u) => made(u) !== undefined,
      () => call('run', [id]),
    )
    expect(made(update)).toMatchObject({ width: 256, height: 256 })
  })

  it('finds in 素材库 what a run made in the open project, and keeps it when asked', { timeout: 20_000 }, async () => {
    const params = picture('雾中的灯塔', await backendReady)
    const created = await call('execute', { command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    const node = (created.body as { result: { id: string } }).result.id
    await call('run', [node])
    const result = await vi.waitFor(
      async () => {
        await call('openMaterials')
        const { tiles } = (await call('queryMaterials', { in: 'results', text: '雾中的灯塔' })).body as MaterialsPage
        expect(tiles).toMatchObject([{ name: '雾中的灯塔', state: 'ready', width: 256 }])
        return tiles[0]!
      },
      { timeout: 15_000, interval: 100 },
    )
    expect((await fetch(`${base}/${materialUrl(result.hash)}`, { headers: auth })).status).toBe(200)
    const [kept] = (await call('addMaterials', [{ result: result.id }])).body as { id: string }[]
    expect((await call('readMaterials', [kept!.id])).body).toMatchObject([
      { name: '雾中的灯塔', recipe: { prompt: '雾中的灯塔' }, sources: [{ how: 'result', project: { node } }] },
    ])
  })

  it('gives pages what a plugin logs, with its level, on the event stream and when asked', { timeout: 20_000 }, async () => {
    const params = picture('海边的灯塔', await backendReady)
    const created = await call('execute', { command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    const id = (created.body as { result: { id: string } }).result.id
    const drawn = (b: LogBatch) => b.entries.find((e) => e.message.includes('海边的灯塔'))
    const batch = await nextEvent<LogBatch>(
      'log',
      (b) => drawn(b) !== undefined,
      () => call('run', [id]),
    )
    expect(drawn(batch)).toMatchObject({ source: 'picreation.fake-backend', level: 'info' })
    expect(((await call('logs')).body as LogState).entries).toContainEqual(drawn(batch))
  })

  it('shows the previews of a running picture and drops them when it is made', { timeout: 20_000 }, async () => {
    const params = picture('夜晚的灯塔', await backendReady)
    const created = await call('execute', { command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    const id = (created.body as { result: { id: string } }).result.id
    const previews: Uint8Array[] = []
    // Read as each preview is announced: the runs stay fast, so the next one may already have replaced it a moment later.
    const stop = kernel.on('runs', (runs) => {
      const run = runs.find((r) => r.node === id)
      const png = run?.state === 'running' && run.preview !== undefined ? kernel.preview(id) : null
      if (png && png !== previews.at(-1)) previews.push(png)
    })
    const finished = new Promise<void>((resolve) => kernel.on('runs', (runs) => previews.length && !runs.length && resolve()))
    await call('run', [id])
    await finished
    stop()
    expect(previews.length).toBeGreaterThan(0)
    expect(Buffer.from(previews[0]!.subarray(1, 4)).toString('latin1')).toBe('PNG')
    expect(kernel.preview(id)).toBeNull()
    expect((await fetch(`${base}/previews/${id}`, { headers: auth })).status).toBe(404)
  })

  it('serves a video in the byte range a player asks for, so it can seek', { timeout: 20_000 }, async () => {
    const backend = await backendReady
    const still = picture('海浪', backend)
    const params = { ...still, recipe: fitRecipe({ ...still.recipe!, output: 'video', duration: 2, fps: 8 }, backend) }
    const created = await call('execute', { command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    const id = (created.body as { result: { id: string } }).result.id
    const made = (u: Update) => readImage(u.broadcast.changes.find((c) => c.id === id)?.after as NodeRecord | undefined)?.results[0]
    const update = await nextEvent<Update>(
      'update',
      (u) => made(u) !== undefined,
      () => call('run', [id], { prices: { [id]: { cost: { amount: 0.5, currency: 'CNY' } } } }),
    )
    const url = `${base}/assets/${made(update)?.asset}`
    const whole = Buffer.from(await (await fetch(url, { headers: auth })).arrayBuffer())
    const part = await fetch(url, { headers: { ...auth, range: 'bytes=100-199' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe(`bytes 100-199/${whole.length}`)
    expect(Buffer.from(await part.arrayBuffer())).toEqual(whole.subarray(100, 200))
  })

  it('keeps a plugin’s API key encrypted and away from pages, and hands it to the backend', { timeout: 20_000 }, async () => {
    await backendReady
    const key = 'sk-test-0123456789'
    expect((await call('saveCredential', 'picreation.fake-backend', 'apiKey', key)).status).toBe(200)
    // The check reaches the backend with the key, and what it found comes back to pages without it.
    expect((await call('checkKey', 'fake')).body).toEqual({ state: 'valid', balance: { amount: 100, currency: 'CNY' } })
    const session = (await call('session')).body as Session
    const fake = session.plugins.plugins.find((p) => p.id === 'picreation.fake-backend')
    expect(fake?.credentials).toMatchObject([{ key: 'apiKey', type: 'secret', saved: true }])
    expect(session.backend.backends.find((b) => b.id === 'fake')?.key).toEqual({
      state: 'valid',
      balance: { amount: 100, currency: 'CNY' },
    })
    expect(JSON.stringify(session)).not.toContain(key)
    expect((await call('credentialHint', 'picreation.fake-backend', 'apiKey')).body).toBe('6789')
    const data = join(dir, 'data')
    for (const file of await readdir(data, { recursive: true }).then((f) => f.filter((name) => /\.(json|bin)$/.test(name))))
      expect((await readFile(join(data, file))).includes(key)).toBe(false)
  })

  it('keeps how a backend takes newer engine builds, and shows it with the backend', async () => {
    await backendReady
    expect((await call('setEngineUpdate', 'fake', 'pinned')).status).toBe(200)
    const session = (await call('session')).body as Session
    expect(session.backend.backends.find((b) => b.id === 'fake')?.update).toBe('pinned')
    expect(JSON.parse(await readFile(join(dir, 'data', 'prefs.json'), 'utf8'))).toMatchObject({ engineUpdates: { fake: 'pinned' } })
    expect((await call('setEngineUpdate', 'fake', 'notify')).status).toBe(200)
  })

  it('indexes a plugin without host code that declares credentials as enabled, and saves its credential', async () => {
    await backendReady
    const before = (await call('session')).body as Session
    expect(before.contributions.entries).toContainEqual(
      expect.objectContaining({ plugin: 'acme.keys-only', kind: 'credentials', id: 'token', enabled: true }),
    )
    expect((await call('saveCredential', 'acme.keys-only', 'token', 'tok-1')).status).toBe(200)
    const after = (await call('session')).body as Session
    expect(after.plugins.plugins.find((p) => p.id === 'acme.keys-only')?.credentials).toMatchObject([{ key: 'token', saved: true }])
  })

  it('the contributions channel carries the plugins’ declarations after a plugin is turned off', { timeout: 20_000 }, async () => {
    await backendReady
    const state = await nextEvent<ContributionsState>(
      'contributions',
      () => true,
      () => call('enablePlugin', 'acme.keys-only', false),
    )
    expect(state.entries).toContainEqual(expect.objectContaining({ plugin: 'acme.keys-only', id: 'token', enabled: false }))
    expect(state.entries).toContainEqual(expect.objectContaining({ plugin: 'picreation.fake-backend', id: 'fake', enabled: true }))
  })
})

describe('a device named by its browser', () => {
  it.each([
    ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 'Chrome（Linux）'],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      'Edge（Windows）',
    ],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15', 'Safari（Mac）'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0', 'Firefox（Linux）'],
    ['curl/8.11.0', '新设备'],
  ])('names %s as %s', (userAgent, name) => {
    expect(platform(userAgent)).toBe(name)
  })
})

describe('plugin page modules', () => {
  /** The status of a GET of `path` exactly as written, with the launch token; fetch would resolve `..` and `%2e` first. */
  const statusOf = (path: string, headers: Record<string, string> = auth) =>
    new Promise<number>((resolve, reject) => {
      getPlain({ host: '127.0.0.1', port: server.port, path, headers }, (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      }).on('error', reject)
    })
  const infoOf = async (id: string) => ((await call('session')).body as Session).plugins.plugins.find((p) => p.id === id)

  it('a plugin’s ui module is served with its type', async () => {
    await backendReady
    const entry = (await infoOf('acme.ui-panel'))?.ui?.entry
    expect(entry).toBe('/plugins/acme.ui-panel@0.1.0/ui/index.js')
    // What a page adds after the version, to import the module afresh, names the same files.
    expect(await statusOf('/plugins/acme.ui-panel@0.1.0~2/ui/index.js')).toBe(200)
    const res = await fetch(`${base}${entry}`, { headers: auth })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('cache-control')).toBe('no-cache')
    expect(await res.text()).toBe('export const Panel = () => null\n')
  })

  // The folders are made in beforeAll, after the table is read, so a path naming one is made when its row runs.
  it.each<[string, string | (() => string)]>([
    ['a parent step', '../secret.js'],
    ['an encoded slash', '..%2fsecret.js'],
    ['encoded dots and slash', '%2e%2e%2fsecret.js'],
    ['an encoded backslash', '..%5csecret.js'],
    ['an absolute path', () => encodeURIComponent(join(dir, 'outside.js'))],
    ['a link to the plugin folder', 'linked.js'],
    ['a link out of the plugin', 'escape.js'],
    ['a NUL byte', 'index.js%00'],
    ['malformed escapes', '%zz.js'],
    ['an HTML page', 'page.html'],
  ])('paths outside the ui folder, and files of other types, are not served: %s', async (_, path) => {
    await backendReady
    expect(await statusOf(`/plugins/acme.ui-panel/ui/${typeof path === 'string' ? path : path()}`)).toBe(404)
  })

  it('an icon file of a plugin is served with its type, whether or not the plugin has a page module', async () => {
    await backendReady
    const res = await fetch(`${base}/plugins/acme.ui-undeclared@0.1.0/icons/icons/site.svg`, { headers: auth })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/svg+xml')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it.each([
    ['a script', 'secret.js'],
    ['an HTML page', 'ui/page.html'],
    ['a parent step', '..%2foutside.svg'],
    ['a link to a script', 'icons/secret.svg'],
    ['a link out of the plugin', 'icons/escape.svg'],
  ])('the icons route serves no other file of the plugin: %s', async (_, path) => {
    await backendReady
    expect(await statusOf(`/plugins/acme.ui-panel/icons/${path}`)).toBe(404)
  })

  it('files of disabled plugins are not served', { timeout: 20_000 }, async () => {
    await backendReady
    expect(await statusOf('/plugins/acme.ui-off/ui/index.js')).toBe(200)
    expect(await statusOf('/plugins/acme.ui-off/icons/icons/site.svg')).toBe(200)
    expect((await call('enablePlugin', 'acme.ui-off', false)).status).toBe(200)
    expect(await statusOf('/plugins/acme.ui-off/ui/index.js')).toBe(404)
    expect(await statusOf('/plugins/acme.ui-off/icons/icons/site.svg')).toBe(404)
    expect((await infoOf('acme.ui-off'))?.ui).toBeUndefined()
  })

  it('files of a plugin that does not declare ui are not served', async () => {
    await backendReady
    expect(await statusOf('/plugins/acme.ui-undeclared/ui/index.js')).toBe(404)
    expect((await infoOf('acme.ui-undeclared'))?.ui).toBeUndefined()
  })

  it('the route needs the token', async () => {
    await backendReady
    expect(await statusOf('/plugins/acme.ui-panel/ui/index.js', {})).toBe(401)
  })

  it("a plugin's page components edit the document as the plugin", async () => {
    await backendReady
    const update = await nextEvent<Update>(
      'update',
      (u) => u.broadcast.command === 'node.create',
      () =>
        call('pluginExecute', 'acme.ui-panel', {
          command: 'node.create',
          args: { type: 'note', position: { x: 3, y: 4 }, params: { name: '便签', text: '' } },
        }),
    )
    expect(update.broadcast.actor).toBe('plugin:acme.ui-panel')
  })

  it.each([
    ['does not declare ui', 'acme.ui-undeclared', 422],
    ['is not there', 'acme.missing', 404],
  ])('a plugin that %s cannot edit the document from the page', async (_, plugin, status) => {
    await backendReady
    const note = { command: 'node.create', args: { type: 'note', position: { x: 5, y: 6 }, params: { name: '便签', text: '' } } }
    expect((await call('pluginExecute', plugin, note)).status).toBe(status)
  })

  it("a page's error in a plugin's module goes to that plugin's own log file, and only a plugin's id names a file", async () => {
    expect((await call('pluginLog', 'acme.ui-panel', 'Panel: it failed')).status).toBe(200)
    expect((await call('pluginLog', '../outside', 'it failed')).status).toBe(404)
    const file = join(dir, 'data', 'logs', 'plugins', 'acme.ui-panel.log')
    await expect.poll(() => readFile(file, 'utf8').catch(() => '')).toContain('[acme.ui-panel] page: Panel: it failed')
  })
})

describe('tokens and their scopes', () => {
  const note = { command: 'node.create', args: { type: 'note', position: { x: 0, y: 0 }, params: { name: '便签', text: '' } } }
  const expired = { error: '访问链接已过期或无效：请向项目所有者重新获取。' }

  it.each([
    ['viewer', 'session', [], 200, undefined],
    ['viewer', 'execute', [note], 403, 'forbidden'],
    ['viewer', 'run', [[]], 403, 'forbidden'],
    ['viewer', 'enablePlugin', ['acme.keys-only', true], 403, 'forbidden'],
    ['viewer', 'listFolder', ['/'], 403, 'forbidden'],
    ['editor', 'execute', [note], 200, undefined],
    ['editor', 'run', [[]], 200, undefined],
    ['editor', 'saveCredential', ['acme.keys-only', 'token', 'x'], 403, 'forbidden'],
    ['editor', 'enablePlugin', ['acme.keys-only', true], 403, 'forbidden'],
    ['editor', 'listFolder', ['/'], 403, 'forbidden'],
    ['editor', 'probeMirrors', [], 403, 'forbidden'],
    ['viewer', 'siteRules', [], 200, undefined],
    ['editor', 'siteStep', ['acme', 'https://acme.invalid/m/1', {}], 403, 'forbidden'],
    ['editor', 'siteOffer', ['https://acme.invalid/m/1'], 403, 'forbidden'],
    ['editor', 'downloadModel', [{ offer: 'o', files: ['f'] }], 403, 'forbidden'],
    ['editor', 'captureDownload', [{ site: 'acme', page: 'p', url: 'u', filename: 'f' }], 403, 'forbidden'],
    ['editor', 'clearSiteLogin', ['acme'], 403, 'forbidden'],
    ['editor', 'savePreferences', [{}], 403, 'forbidden'],
    ['editor', 'credentialHint', ['acme.keys-only', 'token'], 403, 'forbidden'],
    ['editor', 'revokeDevice', ['nobody'], 403, 'forbidden'],
    ['member', 'installPlugin', ['/nowhere'], 403, 'forbidden'],
    ['member', 'probeMirrors', [], 403, 'forbidden'],
    // Not on a server's worker, what a site's page offers is for this machine's library, its owner's.
    ['member', 'siteStep', ['acme', 'https://acme.invalid/m/1', {}], 403, 'forbidden'],
    ['member', 'siteOffer', ['https://acme.invalid/m/1'], 403, 'forbidden'],
  ] as const)('refuses a call outside the principal’s scopes with 403: a %s calling %s', async (role, name, args, status, code) => {
    const { token } = await makeToken([...ROLES[role]])
    const { status: got, body } = await callAs(token, name, ...args)
    expect([got, (body as { code?: string } | null)?.code]).toEqual([status, code])
  })

  // Past the scope check, calls on a site or an offer the kernel does not have answer as such, never forbidden.
  it.each([
    ['siteRules', [], true],
    ['siteStep', ['acme', 'https://acme.invalid/m/1', {}], true],
    ['siteOffer', ['https://acme.invalid/m/1'], true],
    ['downloadModel', [{ offer: 'o', files: ['f'] }], true],
    ['captureDownload', [{ site: 'acme', page: 'p', url: 'u', filename: 'f' }], true],
    ['session', [], false],
    ['saveCredential', ['acme.keys-only', 'token', 'x'], false],
    ['installPlugin', ['/nowhere'], false],
    ['reproduceExample', ['o', 0], false],
    ['clearSiteLogin', ['acme'], false],
    ['devices', [], false],
  ] as const)('a sites-scoped token reaches only the sites calls: %s', async (name, args, reaches) => {
    const { token } = await makeToken(['sites'])
    const { body } = await callAs(token, name, ...args)
    expect((body as { code?: string } | null)?.code === 'forbidden').toBe(!reaches)
  })

  it('lets a viewer load pictures and events, but not upload one', async () => {
    const { token } = await makeToken([...ROLES.viewer])
    const { id } = (await (await fetch(`${base}/assets`, { method: 'POST', headers: auth, body: PNG })).json()) as { id: string }
    const headers = { authorization: `Bearer ${token}` }
    expect((await fetch(`${base}/assets/${id}`, { headers })).status).toBe(200)
    expect((await fetch(`${base}/assets`, { method: 'POST', headers, body: PNG })).status).toBe(403)
    expect((await fetch(`${base}/media`, { method: 'POST', headers, body: MP4 })).status).toBe(403)
    await (await openStream(undefined, token)).close()
  })

  it('keeps 素材库 from someone the project is only shared with', async () => {
    const { token } = await makeToken([...ROLES.editor])
    const headers = { authorization: `Bearer ${token}` }
    expect((await fetch(`${base}/materials`, { method: 'POST', headers, body: PNG })).status).toBe(403)
    expect((await fetch(`${base}/${materialUrl('0'.repeat(64))}`, { headers })).status).toBe(403)
  })

  it.each([
    [['view', 'edit'], 'node.create', 200],
    [['view', 'run'], 'node.create', 403],
    [['view', 'edit'], 'node.delete', 200],
    [['view', 'run'], 'node.delete', 403],
    [['view'], 'no.such', 403],
  ] as const)('maps a command’s effect to the scope execute needs: %j sending %s', async (scopes, command, status) => {
    const { token } = await makeToken([...scopes])
    const args = command === 'node.create' ? note.args : { ids: ['nobody'] }
    expect((await callAs(token, 'execute', { command, args })).status).toBe(status)
  })

  // Past the scope check, a command with no host code to handle it answers unavailable (503).
  it.each([
    [['view'], 'peek', 403],
    [['view'], 'tidy', 403],
    [['view', 'edit'], 'peek', 503],
    [['view', 'edit'], 'tidy', 503],
    [['view', 'edit'], 'render', 403],
    [['view', 'edit', 'run'], 'render', 503],
  ] as const)('needs edit to run a plugin command, and run as well for one that runs: %j running %s', async (scopes, command, status) => {
    const { token } = await makeToken([...scopes])
    expect((await callAs(token, 'runPluginCommand', `acme.commands-only.${command}`)).status).toBe(status)
  })

  it('lets a member save their own preferences', async () => {
    const { token } = await makeToken([...ROLES.member])
    const { preferences } = (await call('session')).body as Session
    expect((await callAs(token, 'savePreferences', preferences)).status).toBe(200)
  })

  it('tells every page of a person what one of them changed of their preferences, the machine’s too', async () => {
    const other = await openStream('tab-other')
    try {
      const { preferences } = (await call('session')).body as Session
      const changed = { recentAdds: ['text'], pluginsNoticed: !preferences.pluginsNoticed }
      expect((await call('savePreferences', changed)).status).toBe(200)
      const { preferences: heard } = await other.next<PersonNews>('person', () => true)
      expect(heard).toEqual({ ...preferences, ...changed })
      await call('savePreferences', { recentAdds: preferences.recentAdds, pluginsNoticed: preferences.pluginsNoticed })
    } finally {
      await other.close()
    }
  })

  it.each(['viewer', 'editor'] as const)('sends a %s only the channels it may see, no admin one', async (role) => {
    const { token } = await makeToken([...ROLES[role]])
    const guest = await openStream(undefined, token)
    const owner = await openStream()
    try {
      await call('clearDownloads')
      await call('execute', note)
      await owner.next('update', () => true)
      await guest.next('update', () => true)
      expect(owner.heard).toContain('downloads')
      expect(guest.heard).not.toContain('downloads')
    } finally {
      await guest.close()
      await owner.close()
    }
  })

  it('gives a viewer a session without what its channels withhold or the paths on the kernel’s machine', async () => {
    const { token } = await makeToken([...ROLES.viewer])
    const net = { proxy: '', bandwidth: 123_456, parallel: 3, mirrors: 'off' as const, picks: { acme: 'origin' } }
    expect((await call('saveNetSettings', net)).status).toBe(200)
    try {
      // The plugins' mirror rules are read after the kernel starts.
      await vi.waitFor(async () => expect(((await call('session')).body as Session).downloads.upstreams).not.toEqual([]))
      const owner = (await call('session')).body as Session
      const viewer = (await callAs(token, 'session')).body as Session
      expect(owner.plugins.plugins).not.toEqual([])
      expect(owner.components).not.toEqual([])
      expect(owner.downloads.net).toEqual(net)
      expect(viewer.downloads).toEqual({ downloads: [], net: DEFAULT_NET, upstreams: [] })
      expect(viewer).toMatchObject({
        plugins: { plugins: [], problems: [] },
        components: [],
        asks: [],
        unseenLogs: 0,
        project: { name: owner.project.name, dir: '' },
        app: { projects: '' },
      })
    } finally {
      await call('saveNetSettings', DEFAULT_NET)
    }
  })

  it('undoes only the steps of the person who asks, and names only theirs to them', async () => {
    const [a, b] = [await makeToken([...ROLES.editor]), await makeToken([...ROLES.editor])]
    const send = async (token: string, command: string, args: unknown) =>
      ((await callAs(token, 'execute', { command, args })).body as { result: { id: string } }).result
    const mine = (await send(a.token, 'node.create', note.args)).id
    const theirs = (await send(b.token, 'node.create', note.args)).id
    const page = await openStream('tab-a', a.token)
    try {
      await send(b.token, 'node.setParams', { id: theirs, params: { name: 'B 改的' } })
      const heard = await page.next<Update>('update', (u) => u.broadcast.command === 'node.setParams')
      expect(heard.history.undo).toBe('添加卡片')
    } finally {
      await page.close()
    }
    const history = async (token: string) => ((await callAs(token, 'session')).body as Session).history.undo
    expect([await history(a.token), await history(b.token)]).toEqual(['添加卡片', '修改'])
    expect((await callAs(a.token, 'undo')).body).toMatchObject({ ok: true, result: { label: '添加卡片' } })
    const { document } = (await call('session')).body as Session
    expect([document.nodes[mine], document.nodes[theirs]?.params]).toEqual([undefined, { name: 'B 改的', text: '' }])
  })

  it('tells each page its own next step when 小派 ends a turn, never the owner’s', async () => {
    const guest = await makeToken([...ROLES.editor])
    await callAs(guest.token, 'execute', { command: 'node.create', args: note.args })
    const listening: ((news: HistoryNews) => void)[] = []
    const on: Kernel['on'] = (channel, listener, ...rest) => {
      if (channel === 'history') listening.push(listener as (news: HistoryNews) => void)
      return kernel.on(channel, listener, ...rest)
    }
    const own = await serve({ ...kernel, on }, { host: '127.0.0.1', port: 0 })
    const page = await openStream('tab-a', guest.token, `http://127.0.0.1:${own.port}`)
    try {
      for (const listener of listening) listener({ rev: 1, history: { undo: '小派：改了 1 处' } })
      expect((await page.next<HistoryNews>('history', () => true)).history.undo).toBe('添加卡片')
    } finally {
      await page.close()
      await own.close()
    }
  })

  it('undoes, when a page names the step it means, only the step that last wrote at that revision', async () => {
    const { rev } = (await call('execute', note)).body as { rev: number }
    expect((await call('undo', rev, { step: rev + 1 })).body).toMatchObject({ ok: false, code: 'other_step' })
    expect((await call('undo', rev, { step: rev })).body).toMatchObject({ ok: true, result: { label: '添加卡片' } })
  })

  it('redoes, when a page names the step it means, only the step that was taken back at that revision', async () => {
    await call('execute', note)
    const { rev } = (await call('undo')).body as { rev: number }
    expect(((await call('session')).body as Session).history).toMatchObject({ redo: '添加卡片', redoRev: rev })
    expect((await call('redo', rev, { step: rev + 1 })).body).toMatchObject({ ok: false, code: 'other_step' })
    expect((await call('redo', rev, { step: rev })).body).toMatchObject({ ok: true, result: { label: '添加卡片' } })
  })

  it('tells the other pages who opened another project and from which page', async () => {
    const { token } = await makeToken([...ROLES.editor])
    const page = await openStream('editor-tab', token)
    try {
      const res = await fetch(`${base}/rpc/newProject`, { method: 'POST', headers: { ...auth, [CLIENT_HEADER]: 'owner-tab' }, body: '[]' })
      expect(res.status).toBe(200)
      expect(await page.next('project', () => true)).toEqual({ by: '所有者', client: 'owner-tab' })
    } finally {
      await page.close()
    }
  })

  it('lists each connected principal once on clients', async () => {
    const { principal, token } = await makeToken([...ROLES.viewer])
    const tabs = [await openStream('viewer-tab-1', token), await openStream('viewer-tab-2', token)]
    const owner = await openStream('owner-tab')
    try {
      const joined = await owner.next<Presence[]>('clients', () => true)
      expect(joined.filter((p) => p.principalId === principal.id)).toEqual([expect.objectContaining({ name: '测试', kind: 'person' })])
      expect(joined.filter((p) => p.kind === 'owner')).toHaveLength(1)
      for (const tab of tabs) await tab.close()
      await owner.next<Presence[]>('clients', (list) => !list.some((p) => p.principalId === principal.id))
    } finally {
      await owner.close()
    }
  })

  it('closes the event stream of a revoked token, and refuses the token from then on', async () => {
    const { principal, token } = await makeToken([...ROLES.viewer])
    const stream = await openStream(undefined, token)
    expect((await call('revokeDevice', principal.id)).status).toBe(200)
    await stream.ended()
    expect(await callAs(token, 'session')).toEqual({ status: 401, body: expired })
  })

  it('runs no call of a device removed before its body came', async () => {
    const { principal, token } = await makeToken([...ROLES.editor])
    const note = { command: 'node.create', args: { type: 'note', position: { x: 0, y: 0 }, params: { name: '迟到的便签', text: '' } } }
    const late = request(`${base}/rpc/execute`, { method: 'POST', headers: { authorization: `Bearer ${token}`, expect: '100-continue' } })
    const ended = once(late, 'response').then(
      () => 'answered',
      () => 'cut',
    )
    late.flushHeaders()
    // The kernel asks for the body as it takes the request, whose token it looks up at once.
    await once(late, 'continue')
    expect((await call('revokeDevice', principal.id)).status).toBe(200)
    late.end(JSON.stringify([note]))
    expect(await ended).toBe('cut')
    expect(JSON.stringify(((await call('session')).body as Session).document)).not.toContain('迟到的便签')
  })

  it('closes the event stream of a token that expires, and refuses the token from then on', async () => {
    // Only the clock and the server's sweep of its streams are faked; the sockets run as they do.
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    const own = await serve(kernel, { host: '127.0.0.1', port: 0 })
    try {
      const { token } = await makeToken([...ROLES.viewer], 60 * 60 * 1000)
      const stream = await openStream(undefined, token, `http://127.0.0.1:${own.port}`)
      vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000)
      vi.advanceTimersByTime(60_000)
      await stream.ended()
      expect(await callAs(token, 'session')).toEqual({ status: 401, body: expired })
    } finally {
      await own.close()
      vi.useRealTimers()
    }
  })

  it.each([
    ['no credentials', {}, 403],
    ['the launch token', auth, 403],
    ['a wrong secret', { authorization: 'Admin wrong' }, 403],
    ['the secret', { authorization: `Admin ${ADMIN}` }, 200],
  ])('answers the admin channel only with its secret: %s', async (_, headers, status) => {
    expect((await fetch(`${base}/admin/tokens.list`, { method: 'POST', headers, body: '[]' })).status).toBe(status)
  })

  it('offers pages no call that makes a token', async () => {
    const request = { name: '页面', kind: 'person', scopes: ['view'], ttlMs: null }
    expect((await call('tokens.create', request)).status).toBe(404)
  })
})

describe('a gateway naming the person a request is for', () => {
  // A header carries bytes, so a name in it is written with JSON's escapes.
  const person = (account: string, scopes: Scope[], device = 'laptop', more: { projectOwner?: string; granted?: string[] } = {}) =>
    JSON.stringify({
      device: { id: device, name: device, kind: 'browser' },
      account: { id: account, name: account },
      scopes,
      root: join(dir, account),
      ...more,
    }).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
  const at = (url: string, token: string | null, header: string | null, name: string, ...args: unknown[]) =>
    fetch(`${url}rpc/${name}`, {
      method: 'POST',
      headers: {
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...(header === null ? {} : { 'x-picreation-principal': header }),
      },
      body: JSON.stringify(args),
    }).then(async (res) => ({ status: res.status, body: (await res.json()) as unknown }))
  /** A refusal to use a path outside the person's folders, which names no path. */
  const OUTSIDE_ERROR = { code: 'refused', error: '只能使用你自己的文件夹' }
  let gated: Server
  beforeAll(async () => {
    gated = await serve(kernel, { host: '127.0.0.1', port: 0, principalHeader: { people: dir } })
  })
  afterAll(() => gated.close())

  it('tells a person that the server’s disk is full, which only its owner can make room on, and none of its folders', async () => {
    const full = Object.assign(new Error("ENOSPC: no space left on device, open '/srv/owner/models/index.db'"), { code: 'ENOSPC' })
    const failing = bindCalls({ fail: defineCall('view').returns(TEST) }, { fail: () => Promise.reject(full) })
    const own = await serve({ ...kernel, dispatch: failing.dispatch }, { host: '127.0.0.1', port: 0, principalHeader: { people: dir } })
    const logged = vi.spyOn(console, 'error').mockReturnValue()
    try {
      const answer = await at(own.url, TOKEN, person('小明', [...ROLES.member]), 'fail')
      const detail = "ENOSPC: no space left on device, open 'index.db'"
      expect(answer).toEqual({ status: 503, body: { error: '服务器磁盘空间不足，请所有者腾出空间', code: 'unavailable', detail } })
    } finally {
      logged.mockRestore()
      await own.close()
    }
  })

  it.each([
    ['a member, whose folder it is not', 'member', 'flux'],
    ['its owner', 'owner', '/srv/模型/flux'],
  ] as const)('names a folder of a server’s in a sentence as %s may know it, and leaves its other slashes', async (_, role, folder) => {
    const said = (at: string) => `图片/视频（9:16/3:4，2026/12/23）不能放在 ${at}`
    const refused = new KernelError('refused', said('/srv/模型/flux'))
    const failing = bindCalls({ fail: defineCall('view').returns(TEST) }, { fail: () => Promise.reject(refused) })
    const own = await serve({ ...kernel, dispatch: failing.dispatch }, { host: '127.0.0.1', port: 0, principalHeader: { people: dir } })
    const logged = vi.spyOn(console, 'warn').mockReturnValue()
    try {
      const { body } = await at(own.url, TOKEN, person('小明', [...ROLES[role]]), 'fail')
      expect(body).toEqual({ error: said(folder), code: 'refused' })
    } finally {
      logged.mockRestore()
      await own.close()
    }
  })

  it.each([
    ['the launch token, to a kernel told to heed it: the person', true, 'launch', 200, '小明'],
    ['the launch token, to a kernel not told to: the owner', false, 'launch', 200, '所有者'],
    ['another token: refused', true, 'editor', 403, undefined],
    ['no token: refused', true, null, 403, undefined],
  ] as const)('serves a request naming a person with %s', async (_, heeds, token, status, name) => {
    const editor = (await makeToken([...ROLES.editor])).token
    const sent = token === 'launch' ? TOKEN : token === 'editor' ? editor : null
    const { status: got, body } = await at(heeds ? gated.url : `${base}/`, sent, person('小明', [...ROLES.member]), 'session')
    expect([got, (body as Session).principal?.name]).toEqual([status, name])
  })

  it("tells the person's page their account, by which their own agent's writes are known", async () => {
    const { body } = await at(gated.url, TOKEN, person('小明', [...ROLES.member]), 'session')
    expect((body as Session).principal.account).toBe('小明')
  })

  it.each([
    ['another person’s folder', 'a', 'b'],
    ['the folder of everyone’s, through an account named ..', '..', ''],
    ['the kernel’s own account, named owner', 'owner', 'owner'],
  ])('refuses a header that gives the person %s', async (_, account, folder) => {
    // `dir` is made in `beforeAll`, after the table is read.
    const root = join(dir, folder)
    const header = JSON.stringify({
      device: { id: 'd', name: 'd', kind: 'browser' },
      account: { id: account, name: account },
      scopes: ['view'],
      root,
    })
    expect((await at(gated.url, TOKEN, header, 'session')).status).toBe(403)
  })

  it("gives the person the browser extension's sites scope, which the launch token's admin covers", async () => {
    const { body } = await at(gated.url, TOKEN, person('小明', ['view', 'sites']), 'session')
    expect((body as Session).principal.scopes).toEqual(['view', 'sites'])
  })

  it('keeps the person to their own folder', async () => {
    const outside = await at(gated.url, TOKEN, person('小明', [...ROLES.member]), 'listFolder', '../小红')
    await mkdir(join(dir, '小明'), { recursive: true })
    const inside = await at(gated.url, TOKEN, person('小明', [...ROLES.member]), 'listFolder', '.')
    expect([outside.status, (outside.body as { error: string }).error, inside.status]).toEqual([422, '只能使用你自己的文件夹', 200])
  })

  it('names the paths of a member’s own folder from it, both ways', async () => {
    await mkdir(join(dir, '小明', 'projects', '海报'), { recursive: true })
    const { body } = await at(gated.url, TOKEN, person('小明', [...ROLES.member]), 'listFolder', 'projects')
    expect(body).toMatchObject({
      path: './projects',
      trail: [{ name: '我的文件夹', path: '.' }, { path: './projects' }],
      entries: [{ name: '海报', path: './projects/海报' }],
    })
  })

  it.each([
    ['a step up out of it', () => '../x'],
    ['an absolute path, even of their own folder', () => join(dir, '小明')],
    ['a link out of it', () => 'away'],
  ])('refuses a member %s, without a path in why', async (_, path) => {
    await mkdir(join(dir, '小明'), { recursive: true })
    await symlink(tmpdir(), join(dir, '小明', 'away')).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    })
    const { status, body } = await at(gated.url, TOKEN, person('小明', [...ROLES.member]), 'listFolder', path())
    expect([status, body]).toEqual([422, { code: 'refused', error: '只能使用你自己的文件夹' }])
  })

  it('tells a member their folder and where their new projects go from that folder', async () => {
    const { body } = await at(gated.url, TOKEN, person('小明', [...ROLES.member]), 'session')
    expect([(body as Session).principal.root, (body as Session).app.projects]).toEqual(['.', './projects'])
  })

  it('names a path of a member’s own folder from it in what the system said of a failure', async () => {
    await mkdir(join(dir, '小明'), { recursive: true })
    // A link to itself, which the system refuses in words that quote it.
    await symlink('loop', join(dir, '小明', 'loop'))
    const { body } = await at(gated.url, TOKEN, person('小明', [...ROLES.member]), 'listFolder', 'loop')
    const { error, detail } = body as { error: string; detail: string }
    expect([error, detail.includes('./loop'), detail.includes(dir)]).toEqual(['操作未完成，请重试', true, false])
  })

  it.each([
    ['the owner of a single-user kernel', null],
    ['a server’s owner, who runs the machine', 'owner'],
  ] as const)('names paths whole to %s', async (_, who) => {
    const own = join(dir, '小明')
    await mkdir(own, { recursive: true })
    const header = who === null ? null : person('小明', [...ROLES.owner])
    const { body } = await at(who === null ? `${base}/` : gated.url, TOKEN, header, 'listFolder', own)
    expect((body as { path: string }).path).toBe(own)
  })

  const outside = join(tmpdir(), 'elsewhere')
  // Both deliveries check the saved cut and revision before the destination.
  async function filmDelivery(request: object) {
    const { documentId, document, rev } = await kernel.session()
    const episode = readFilm(document.nodes).film.episodes[0]!
    return [{ documentId, episodeId: episode.id, cut: activeCut(episode), rev, ...request, folder: outside }, 'job']
  }
  /** Every call that takes a path on the kernel's machine, with that path outside the person's folder. */
  const PATH_CALLS: [string, keyof typeof CALLS, unknown[] | (() => Promise<unknown[]>)][] = [
    ['addMaterials', 'addMaterials', [[{ upload: '00000000-0000-4000-8000-000000000000' }, { path: join(outside, 'x.png') }]]],
    [
      'exportPictures',
      'exportPictures',
      [
        {
          pictures: [{ node: 'n' }],
          format: 'png',
          quality: 90,
          size: { kind: 'original' },
          naming: '{name}',
          metadata: false,
          mark: false,
        },
        outside,
        'job',
      ],
    ],
    ['exportProject to a folder', 'exportProject', [{ folder: outside }]],
    ['exportProject of a project', 'exportProject', [{ dir: outside }]],
    ['handoffFilm', 'handoffFilm', () => filmDelivery({ options: { otio: true } })],
    ['importModels', 'importModels', [[outside]]],
    ['importProject', 'importProject', [{ path: join(outside, 'x.picreation') }]],
    ['installPlugin', 'installPlugin', [outside]],
    ['linkMaterials', 'linkMaterials', [outside]],
    ['listFolder', 'listFolder', [outside]],
    ['moveModels', 'moveModels', [['m'], outside]],
    ['moveProjects', 'moveProjects', [outside]],
    ['produceFilm', 'produceFilm', () => filmDelivery({ operation: { type: 'frameFiles', action: 'export', format: 'png' } })],
    ['relocateMaterials', 'relocateMaterials', ['00000000-0000-4000-8000-000000000000', outside]],
    ['relocateProjects', 'relocateProjects', [[outside], outside]],
    ['projectsIn', 'projectsIn', [outside]],
    ['openProject', 'openProject', [outside]],
    ['renameProject', 'renameProject', ['新名字', outside]],
    [
      'saveSheet',
      'saveSheet',
      [{ pictures: [{ node: 'n' }], title: '', columns: 4, tile: 256, background: 'dark', format: 'png', mark: false }, outside],
    ],
    ['saveRecipes', 'saveRecipes', [['n'], outside]],
    ['saveFilm', 'saveFilm', ['render', outside]],
    ['savePluginSetting of a file', 'savePluginSetting', ['acme.paths-only', 'workflow', join(outside, 'flow.json')]],
    ['savePluginSetting of folders', 'savePluginSetting', ['acme.paths-only', 'models', [dir, outside]]],
    ['setDownloadFolder', 'setDownloadFolder', [outside]],
    ['trashProject', 'trashProject', [outside]],
  ]
  /** Calls that take a path only to drop it from a list, touching no file. */
  const LIST_ONLY: (keyof typeof CALLS)[] = ['forgetModels', 'forgetProject']

  it.each(PATH_CALLS)('keeps the person to their own folder in %s', async (_, name, input) => {
    const args = typeof input === 'function' ? await input() : input
    const { status, body } = await at(gated.url, TOKEN, person('小明', [...ROLES.owner]), name, ...args)
    expect([status, (body as { error: string }).error]).toEqual([422, '只能使用你自己的文件夹'])
  })

  it.each([
    ['finds it in a project shared with them, even one they may only view', 'shared', 'file', [] as string[]],
    ['does not look in a project outside their folder that is not shared with them', 'unshared', 'file', ['the asset']],
    ['does not follow a link in a shared project to the owner’s file', 'shared', 'link', ['the asset']],
  ])('of the pictures a person pastes, %s', async (_, sharing, kind, missing) => {
    // Bytes of their own for each row, so a picture one row brought over is not already in the open project.
    const bytes = await sharp({
      create: { width: 2, height: 2, channels: 3, background: { r: missing.length, g: kind.length, b: sharing.length } },
    })
      .png()
      .toBuffer()
    const asset = `${createHash('sha256').update(bytes).digest('hex')}.png`
    const project = join(dir, 'projects', `paste-${sharing}-${kind}`)
    const owners = join(dir, 'owners-files')
    await mkdir(join(project, 'assets'), { recursive: true })
    await mkdir(owners, { recursive: true })
    try {
      if (kind === 'file') await writeFile(join(project, 'assets', asset), bytes)
      else {
        await writeFile(join(owners, asset), bytes)
        await symlink(join(owners, asset), join(project, 'assets', asset))
      }
      const granted = sharing === 'shared' ? { granted: [project] } : {}
      const { body } = await at(gated.url, TOKEN, person('小明', [...ROLES.owner], 'laptop', granted), 'adoptAssets', [asset])
      expect(body).toEqual(missing.map(() => asset))
    } finally {
      await rm(project, { recursive: true, force: true })
      await rm(owners, { recursive: true, force: true })
    }
  })

  it('has every call that takes a path keep the person to their own folder', () => {
    const takePaths = Object.entries(CALLS)
      .filter(([, def]) => JSON.stringify(z.toJSONSchema(def.args, { io: 'input', unrepresentable: 'any' })).includes(PATH_KEYWORD))
      .map(([name]) => name)
    const checked = new Set<string>([...PATH_CALLS.map(([, name]) => name), ...LIST_ONLY])
    expect(takePaths.length).toBeGreaterThan(0)
    expect(takePaths.filter((name) => !checked.has(name))).toEqual([])
  })

  it('starts the person browsing in their own folder', async () => {
    const { body } = await at(gated.url, TOKEN, person('小明', [...ROLES.member]), 'folderRoots')
    expect(body).toEqual([{ name: '我的文件夹', path: '.' }])
  })

  it('keeps each person’s preferences their own', async () => {
    const [a, b] = [person('a', [...ROLES.member]), person('b', [...ROLES.member])]
    const mine = ((await at(gated.url, TOKEN, a, 'session')).body as Session).preferences
    expect((await at(gated.url, TOKEN, a, 'savePreferences', { ...mine, sky: !mine.sky })).status).toBe(200)
    const sky = async (header: string | null) => ((await at(gated.url, TOKEN, header, 'session')).body as Session).preferences.sky
    expect([await sky(a), await sky(b), await sky(null)]).toEqual([!mine.sky, mine.sky, mine.sky])
  })

  it('keeps both of two defaults for new pictures one person changed on two pages, and leaves the others', async () => {
    const member = person('a', [...ROLES.member])
    const settings = async () => ((await at(gated.url, TOKEN, member, 'session')).body as Session).settings
    const before = await settings()
    const changes = [{ count: 4 }, { width: 512 }]
    const saved = await Promise.all(changes.map((change) => at(gated.url, TOKEN, member, 'saveSettings', change)))
    expect([saved.map((s) => s.status), await settings()]).toEqual([[200, 200], { ...before, count: 4, width: 512 }])
  })

  it('saves a member’s own preferences and leaves the machine’s as they are, however old the page’s copy', async () => {
    const member = person('a', [...ROLES.member])
    const mine = ((await at(gated.url, TOKEN, member, 'session')).body as Session).preferences
    const saved = { ...mine, sky: !mine.sky, remoteMachines: !mine.remoteMachines }
    expect((await at(gated.url, TOKEN, member, 'savePreferences', saved)).status).toBe(200)
    const after = ((await at(gated.url, TOKEN, member, 'session')).body as Session).preferences
    expect([after.sky, ((await call('session')).body as Session).preferences.remoteMachines]).toEqual([!mine.sky, mine.remoteMachines])
  })

  it('never shows another person the keys, their checks and hints the kernel holds for its owner', { timeout: 20_000 }, async () => {
    await backendReady
    const other = person('b', [...ROLES.owner])
    const page = await openStream('tab-other', TOKEN, gated.url.replace(/\/$/, ''), { 'x-picreation-principal': other })
    try {
      const key = 'sk-owner-0123456789'
      const heard = page.next<Session['plugins']>('plugins', (state) => state.plugins.some((p) => p.id === 'picreation.fake-backend'))
      expect((await call('saveCredential', 'picreation.fake-backend', 'apiKey', key)).status).toBe(200)
      expect((await call('checkKey', 'fake')).status).toBe(200)
      const owner = (await call('session')).body as Session
      const theirs = (await at(gated.url, TOKEN, other, 'session')).body as Session
      const fake = (s: Session) => s.plugins.plugins.find((p) => p.id === 'picreation.fake-backend')?.credentials
      expect([fake(owner), fake(theirs)]).toMatchObject([[{ saved: true }], [{ saved: false }]])
      expect([owner, theirs].map((s) => s.backend.backends.find((b) => b.id === 'fake')?.key?.state)).toEqual(['valid', undefined])
      expect((await at(gated.url, TOKEN, other, 'credentialHint', 'picreation.fake-backend', 'apiKey')).body).toBeNull()
      expect((await heard).plugins.find((p) => p.id === 'picreation.fake-backend')?.credentials).toMatchObject([{ saved: false }])
    } finally {
      await page.close()
    }
  })

  it('puts a person’s question to their pages alone, and takes only their answer', async () => {
    const [a, b] = [person('a', [...ROLES.member]), person('b', [...ROLES.member])]
    const page = await openStream('tab-b', TOKEN, gated.url.replace(/\/$/, ''), { 'x-picreation-principal': b })
    try {
      const answer = kernel.ask({ title: '继续吗？', accept: '继续', origin: { kind: 'plugin', label: '测试' }, account: 'b' })
      const [shown] = await page.next<PendingAsk[]>('asks', (list) => list.length === 1)
      expect(((await at(gated.url, TOKEN, a, 'session')).body as Session).asks).toEqual([])
      const reply = (header: string) =>
        fetch(`${gated.url}rpc/answerAsk`, {
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN}`, 'x-picreation-principal': header, [CLIENT_HEADER]: 'tab-b' },
          body: JSON.stringify([shown?.id, { action: 'accept', values: {} }]),
        })
      expect([(await reply(a)).status, (await reply(b)).status]).toEqual([422, 200])
      expect(await answer).toEqual({ action: 'accept', values: {} })
    } finally {
      await page.close()
    }
  })

  it('undoes a person’s steps from any of their devices, and no one else’s', async () => {
    const note = { command: 'node.create', args: { type: 'note', position: { x: 0, y: 0 }, params: { name: '便签', text: '' } } }
    const { body } = await at(gated.url, TOKEN, person('小明', [...ROLES.member], 'laptop'), 'execute', note)
    const made = (body as { result: { id: string } }).result.id
    expect((await at(gated.url, TOKEN, person('小红', [...ROLES.member]), 'undo')).body).toMatchObject({
      ok: false,
      code: 'nothing_to_undo',
    })
    expect((await at(gated.url, TOKEN, person('小明', [...ROLES.member], 'phone'), 'undo')).body).toMatchObject({
      ok: true,
      result: { label: '添加卡片' },
    })
    expect(((await call('session')).body as Session).document.nodes[made]).toBeUndefined()
  })

  describe('on a server’s kernel, which asks no one for no one in particular', () => {
    let server: Kernel
    let served: Server
    beforeAll(async () => {
      server = await createKernel({
        dataDir: join(dir, 'server-data'),
        projectsDir: join(dir, 'server-projects'),
        version: '1.2.3',
        token: TOKEN,
        principalHeader: true,
        vaultKey: join(dir, 'server-vault.key'),
        serverName: '工作室',
      })
      served = await serve(server, { host: '127.0.0.1', port: 0, principalHeader: { people: dir } })
    })
    afterAll(async () => {
      await served.close()
      await server.close()
    })

    it.each([
      ['a member', [...ROLES.member], 'member'],
      ['the owner', [...ROLES.owner], 'owner'],
    ] as const)("tells %s's page the server and their role on it", async (_, scopes, role) => {
      const { body } = await at(served.url, TOKEN, person('a', [...scopes]), 'session')
      expect((body as Session).server).toEqual({ name: '工作室', role })
    })

    it('asks the person whose undo deletes another’s later edits, at their page, and undoes once they agree', async () => {
      const [a, b] = [person('a', [...ROLES.member]), person('b', [...ROLES.member])]
      const note = { command: 'node.create', args: { type: 'note', position: { x: 0, y: 0 }, params: { name: '便签', text: '' } } }
      const made = ((await at(served.url, TOKEN, a, 'execute', note)).body as { result: { id: string } }).result.id
      await at(served.url, TOKEN, b, 'execute', { command: 'node.setParams', args: { id: made, params: { name: 'B 改的' } } })
      const page = await openStream('tab-a', TOKEN, served.url.replace(/\/$/, ''), { 'x-picreation-principal': a })
      try {
        const asA = (name: string, ...args: unknown[]) =>
          fetch(`${served.url}rpc/${name}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${TOKEN}`, 'x-picreation-principal': a, [CLIENT_HEADER]: 'tab-a' },
            body: JSON.stringify(args),
          }).then(async (res) => (await res.json()) as unknown)
        const undone = asA('undo')
        // An undo that ends without asking ends the race with nothing shown.
        const shown = await Promise.race([page.next<PendingAsk[]>('asks', (list) => list.length === 1), undone.then(() => [])])
        expect(shown.map((ask) => ask.title)).toEqual(['撤销这一步会删掉别人之后改过的 1 处'])
        await asA('answerAsk', shown[0]?.id, { action: 'accept', values: {} })
        expect(await undone).toMatchObject({ ok: true, result: { label: '添加卡片' } })
      } finally {
        await page.close()
      }
    })

    /**
     * B's picture, which B started, with one result, and a page of A's: `deleting` sends A's deletion of it, `removing`
     * of its result, `answer` gives what A is asked and answers it, `exists` says whether the picture is still there and
     * `results` how many results it has.
     */
    async function othersPicture() {
      const [a, b] = [person('a', [...ROLES.member]), person('b', [...ROLES.member])]
      const params = {
        ...picture('灯塔', await backendReady),
        results: [{ asset: `${'a'.repeat(64)}.png`, width: 64, height: 64 }],
        startedBy: { account: 'b', name: '小红' },
        shotId: 's1',
      }
      const words = { action: '灯塔', number: '', source: '', people: '', scene: '', sound: '', duration: '', references: '' }
      const story = { title: '', script: '', shots: [{ id: 's1', ...words, imageIds: [] }] }
      const film = { put: [{ id: filmId('story', 'episode-1'), params: story }], remove: [] }
      await at(served.url, TOKEN, b, 'execute', { command: 'film.save', args: film })
      const create = { command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } }
      const made = ((await at(served.url, TOKEN, b, 'execute', create)).body as { result: { id: string } }).result.id
      const page = await openStream('tab-a', TOKEN, served.url.replace(/\/$/, ''), { 'x-picreation-principal': a })
      const asA = (name: string, ...args: unknown[]) =>
        fetch(`${served.url}rpc/${name}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN}`, 'x-picreation-principal': a, [CLIENT_HEADER]: 'tab-a' },
          body: JSON.stringify(args),
        }).then(async (res) => (await res.json()) as unknown)
      const answer = async (action: 'accept' | 'decline') => {
        const [shown] = await page.next<PendingAsk[]>('asks', (list) => list.length === 1)
        await asA('answerAsk', shown?.id, action === 'accept' ? { action, values: {} } : { action })
        return shown?.title
      }
      const document = async () => ((await at(served.url, TOKEN, a, 'session')).body as Session).document
      return {
        page,
        asA,
        answer,
        exists: async () => (await document()).nodes[made] !== undefined,
        results: async () => readImage((await document()).nodes[made])?.results.length,
        deleting: () => asA('execute', { command: 'node.delete', args: { ids: [made] } }),
        takingOut: () => asA('execute', { command: 'shot.delete', args: { shots: ['s1'] } }),
        replacing: () => asA('execute', { command: 'shot.replace', args: { episode: 'episode-1', shots: [] } }),
        removing: () => asA('execute', { command: 'image.removeResults', args: { id: made, assets: [`${'a'.repeat(64)}.png`] } }),
      }
    }

    it.each([
      ['取消 keeps it', 'deleting', 'decline', { ok: false, code: 'declined' }, true],
      ['删除 deletes it', 'deleting', 'accept', { ok: true }, false],
      ['取消 keeps it with its shot', 'takingOut', 'decline', { ok: false, code: 'declined' }, true],
      ['删除 deletes it with a shot table read over its own', 'replacing', 'accept', { ok: true }, false],
    ] as const)('asks at their page a person deleting a picture someone else started: %s', async (_, by, action, outcome, stays) => {
      const { page, answer, exists, ...ways } = await othersPicture()
      try {
        const deleted = ways[by]()
        expect(await answer(action)).toBe('这是 小红 做的图，删除后他不能撤销')
        expect(await deleted).toMatchObject(outcome)
        expect(await exists()).toBe(stays)
      } finally {
        await page.close()
      }
    })

    it.each([
      ['取消 keeps it', 'decline', { ok: false, code: 'declined' }, 1],
      ['删除 removes it', 'accept', { ok: true }, 0],
    ] as const)('asks at their page a person removing a result of a picture someone else started: %s', async (_, action, outcome, left) => {
      const { page, answer, results, removing } = await othersPicture()
      try {
        const removed = removing()
        expect(await answer(action)).toBe('这是 小红 做的图，删除后他不能撤销')
        expect(await removed).toMatchObject(outcome)
        expect(await results()).toBe(left)
      } finally {
        await page.close()
      }
    })

    it('brings back with the deleter’s own undo a picture someone else started', async () => {
      const { page, asA, answer, exists, deleting } = await othersPicture()
      try {
        const deleted = deleting()
        await answer('accept')
        await deleted
        expect(await asA('undo')).toMatchObject({ ok: true, result: { label: '删除' } })
        expect(await exists()).toBe(true)
      } finally {
        await page.close()
      }
    })
  })

  describe('on a project kernel the gateway started, which keeps each person and the projects', () => {
    let project: Kernel
    let served: Server
    /** What the kernel asked the gateway, and what it answered the gateway, in order. */
    const asked: GatewayAsk[] = []
    const answered: KernelReport[] = []
    const listeners: ((message: ShellMessage) => void)[] = []
    const push = (message: ShellMessage) => {
      for (const listener of listeners) listener(message)
    }
    const people = new Map<string, Person>()
    /** What the gateway waits for before it answers who someone is. */
    let personHeld = Promise.resolve()
    /** Each person's projects in the gateway's index, beside the open one, which 阿明 shared. */
    const indexed = new Map<string, string[]>()
    const theirs = (account: string) => (indexed.get(account) ?? []).map((dir) => ({ dir, name: basename(dir) }))
    const gateway = new GatewayLink(
      (report) => {
        if (report.type === 'answer') return void answered.push(report)
        if (report.type !== 'ask') return
        const { ask } = report
        asked.push(ask)
        if (ask.op === 'open') {
          // As the gateway registers a folder only in the person's own folder, as theirs (`Lifecycle`).
          const own = !relative(join(dir, ask.account), ask.dir).startsWith('..')
          if (own) indexed.set(ask.account, [...(indexed.get(ask.account) ?? []), ask.dir])
          const answer = own
            ? { value: { navigate: '/p/fedcba9876543210/' } }
            : { error: { code: 'refused' as const, message: OUTSIDE_ERROR.error } }
          return void queueMicrotask(() => push({ type: 'answer', id: report.id, ...answer }))
        }
        const value =
          ask.op === 'person'
            ? (people.get(ask.account) ?? {})
            : ask.op === 'patch'
              ? patched(people.get(ask.account) ?? {}, ask.patch)
              : ask.op === 'create'
                ? { navigate: '/p/0123456789abcdef/' }
                : ask.op === 'list'
                  ? [{ dir: dirOf(), name: '海边', owner: '阿明' }, ...theirs(ask.account)]
                  : null
        void (ask.op === 'person' ? personHeld : Promise.resolve()).then(() => push({ type: 'answer', id: report.id, value }))
      },
      (listener) => listeners.push(listener),
    )
    const dirOf = () => join(dir, 'gateway-projects', '海边')
    /** The sample board the app came with, outside every person's folder. */
    const sampleOf = () => join(dir, 'sample.picreation')
    beforeAll(async () => {
      await mkdir(dirOf(), { recursive: true })
      const empty = { version: FORMAT, name: '海边', document: { nodes: {}, edges: {} } }
      await writeFile(join(dirOf(), 'project.json'), JSON.stringify(empty))
      project = await createKernel({
        dataDir: join(dir, 'gateway-data'),
        projectsDir: join(dir, 'gateway-projects'),
        version: '1.2.3',
        token: TOKEN,
        principalHeader: true,
        vaultKey: join(dir, 'gateway-vault.key'),
        project: dirOf(),
        gateway,
        sampleBoard: sampleOf(),
      })
      served = await serve(project, { host: '127.0.0.1', port: 0, principalHeader: { people: dir } })
    })
    afterAll(async () => {
      await served.close()
      await project.close()
    })
    const pageOf = (header: string, client: string) =>
      openStream(client, TOKEN, served.url.replace(/\/$/, ''), { 'x-picreation-principal': header })

    it('tells a person’s own pages alone of their preferences changed at another kernel', async () => {
      const [a, b] = [person('a', [...ROLES.member]), person('b', [...ROLES.member])]
      const [pageA, pageB] = [await pageOf(a, 'tab-a'), await pageOf(b, 'tab-b')]
      try {
        push({ type: 'person', account: 'a', person: { preferences: { sky: false } } })
        push({ type: 'person', account: 'b', person: { preferences: { sky: true } } })
        const heardA = await pageA.next<PersonNews>('person', () => true)
        const heardB = await pageB.next<PersonNews>('person', () => true)
        expect([heardA.account, heardA.preferences.sky, heardB.account, heardB.preferences.sky]).toEqual(['a', false, 'b', true])
      } finally {
        await Promise.all([pageA.close(), pageB.close()])
      }
    })

    it('cancels the questions of a person the server’s owner disabled, and no one else’s', async () => {
      const [pageA, pageB] = [await pageOf(person('a', [...ROLES.member]), 'tab-a'), await pageOf(person('b', [...ROLES.member]), 'tab-b')]
      try {
        const asked = (account: string) =>
          project.ask({ title: '继续？', accept: '继续', origin: { kind: 'plugin', label: '测试' }, account })
        const [a, b] = [asked('a'), asked('b')]
        push({ type: 'cancelAccount', account: 'a' })
        expect(await a).toEqual({ action: 'cancel' })
        expect(await Promise.race([b, Promise.resolve('waiting')])).toBe('waiting')
        push({ type: 'cancelAccount', account: 'b' })
        await b
      } finally {
        await Promise.all([pageA.close(), pageB.close()])
      }
    })

    it('has the gateway make a new project and answers its page, keeping its own project open', async () => {
      // The open project lies in `gateway-projects`, which is the folder of the account of that name.
      const owner = person('gateway-projects', [...ROLES.member])
      const { status, body } = await at(served.url, TOKEN, owner, 'newProject')
      expect([status, body, asked.at(-1)]).toEqual([
        200,
        { navigate: '/p/0123456789abcdef/' },
        { op: 'create', account: 'gateway-projects' },
      ])
      expect(((await at(served.url, TOKEN, owner, 'session')).body as Session).project.dir).toBe('./海边')
    })

    it('has the gateway take a project removed from the list off its index, which the library lists from', async () => {
      const { status } = await at(served.url, TOKEN, person('gateway-projects', [...ROLES.member]), 'forgetProject', './山间')
      expect([status, asked.at(-1)]).toEqual([
        200,
        { op: 'forget', account: 'gateway-projects', dir: join(dir, 'gateway-projects', '山间') },
      ])
    })

    it('renames its project for the gateway, so its next save keeps the name', async () => {
      push({ type: 'rename', id: 7, name: '海报' })
      await vi.waitFor(() => expect(answered).toContainEqual({ type: 'answer', id: 7 }))
      const note = { command: 'node.create', args: { type: 'note', position: { x: 0, y: 0 }, params: { name: '便签', text: '' } } }
      await at(served.url, TOKEN, person('a', [...ROLES.member]), 'execute', note)
      await vi.waitFor(async () =>
        expect(JSON.parse(await readFile(join(dirOf(), 'project.json'), 'utf8'))).toMatchObject({ name: '海报' }),
      )
    })

    it('ends the streams of a person the project is no longer shared with, telling them why, and no one else’s', async () => {
      const [gone, staying] = [
        await pageOf(person('b', [...ROLES.member]), 'tab-gone'),
        await pageOf(person('a', [...ROLES.member]), 'tab-stay'),
      ]
      try {
        push({ type: 'revokeAccount', account: 'b', closed: '你已不能访问这个项目' })
        expect(await gone.next<string>('closed', () => true)).toBe('你已不能访问这个项目')
        await gone.ended()
        await staying.next<Presence[]>('clients', (list) => !list.some((p) => p.account === 'b'))
      } finally {
        await Promise.all([gone.close(), staying.close()])
      }
    })

    it('counts no one as present whose page left before their stream opened', async () => {
      const { promise, resolve } = Promise.withResolvers<void>()
      personHeld = promise
      const leaves = new AbortController()
      const stream = fetch(`${served.url}events?client=tab-left`, {
        headers: { authorization: `Bearer ${TOKEN}`, 'x-picreation-principal': person('left', [...ROLES.member]) },
        signal: leaves.signal,
      })
      await vi.waitFor(() => expect(asked).toContainEqual({ op: 'person', account: 'left' }))
      leaves.abort()
      await expect(stream).rejects.toThrow()
      // Answered by when the kernel heard that the page's connection closed, which was before.
      await fetch(`${served.url}hello`)
      resolve()
      const page = await pageOf(person('a', [...ROLES.member]), 'tab-a')
      try {
        const present = await page.next<Presence[]>('clients', (list) => list.some((p) => p.account === 'a'))
        expect(present.map((p) => p.account)).not.toContain('left')
      } finally {
        await page.close()
      }
    })

    it('lists a person with pages on two devices once, with both devices and what their pages selected', async () => {
      const header = (device: string) => person('a', [...ROLES.member], device)
      const pages = [await pageOf(header('laptop'), 'tab-laptop'), await pageOf(header('phone'), 'tab-phone')]
      try {
        const view = { viewport: { x: 0, y: 0, width: 800, height: 600, zoom: 1 }, selection: ['n1', 'n2'], focused: true }
        const reported = await fetch(`${served.url}rpc/reportView`, {
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN}`, 'x-picreation-principal': header('phone'), [CLIENT_HEADER]: 'tab-phone' },
          body: JSON.stringify([view]),
        })
        expect(reported.status).toBe(200)
        const present = await pages[0]!.next<Presence[]>('clients', (list) => list.some((p) => p.selected.length > 0))
        expect(present.filter((p) => p.account === 'a')).toEqual([
          expect.objectContaining({
            devices: [expect.objectContaining({ id: 'laptop' }), expect.objectContaining({ id: 'phone' })],
            selected: ['n1', 'n2'],
          }),
        ])
      } finally {
        await Promise.all(pages.map((page) => page.close()))
      }
    })

    it('lists the projects shared with a person with their owner’s name, from the person’s own folder', async () => {
      const { body } = await at(served.url, TOKEN, person('b', [...ROLES.member], 'laptop', { granted: [dirOf()] }), 'listProjects')
      expect(body).toContainEqual(expect.objectContaining({ dir: '../gateway-projects/海边', owner: '阿明' }))
    })

    it('names a project of a member’s that cannot be read, and why, from their own folder', async () => {
      // A folder where the file should be: reading it fails with its path.
      const unreadable = join(dir, 'c', 'projects', '坏')
      await mkdir(join(unreadable, 'project.json'), { recursive: true })
      indexed.set('c', [unreadable])
      people.set('c', { recentProjects: [unreadable] })
      const { body } = await at(served.url, TOKEN, person('c', [...ROLES.member]), 'listProjects')
      expect(body).toContainEqual(expect.objectContaining({ dir: './projects/坏', problem: '需要文件，不是文件夹' }))
      expect(JSON.stringify(body)).not.toContain(dir)
    })

    it.each([
      ['finds it in a project shared with them', '港口', [] as string[]],
      ['does not look in one not shared with them, though the gateway lists it', '溪谷', ['the asset']],
    ])('of the pictures a member pastes, from a folder above their own, %s', async (_, name, missing) => {
      // Bytes of their own for each row, so a picture one row brought over is not already in the open project.
      const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: { r: 9, g: missing.length, b: 3 } } })
        .png()
        .toBuffer()
      const asset = `${createHash('sha256').update(bytes).digest('hex')}.png`
      const other = join(dir, 'gateway-projects', name)
      const before = indexed.get('b')
      await mkdir(join(other, 'assets'), { recursive: true })
      try {
        await writeFile(join(other, 'assets', asset), bytes)
        indexed.set('b', [other])
        const shared = { granted: [dirOf(), join(dir, 'gateway-projects', '港口')] }
        const { body } = await at(served.url, TOKEN, person('b', [...ROLES.member], 'laptop', shared), 'adoptAssets', [asset])
        expect(body).toEqual(missing.map(() => asset))
      } finally {
        if (before === undefined) indexed.delete('b')
        else indexed.set('b', before)
        await rm(other, { recursive: true, force: true })
      }
    })

    it.each([
      [
        'is refused writing into a project shared with them',
        'exportPictures',
        [
          {
            pictures: [{ node: 'n' }],
            format: 'png',
            quality: 90,
            size: { kind: 'original' },
            naming: '{name}',
            metadata: false,
            mark: false,
          },
          '../gateway-projects/海边',
          'job',
        ],
        422,
        OUTSIDE_ERROR,
      ],
    ] as const)('a member naming a folder above their own %s', async (_, name, args, status, answer) => {
      const { status: got, body } = await at(
        served.url,
        TOKEN,
        person('b', [...ROLES.member], 'laptop', { granted: [dirOf()] }),
        name,
        ...args,
      )
      expect([got, body]).toEqual([status, answer])
    })

    /** Person `b`, whom 阿明 shared the open project with. */
    const sharedWith = () => person('b', [...ROLES.member], 'laptop', { projectOwner: '阿明' })

    it.each([
      ['rename it', 'renameProject', [['新名字'], '只有项目所有者阿明能重命名这个项目']],
      ['make a share link of it', 'createShare', [[[{ node: 'n' }], ''], '只有项目所有者阿明能创建分享链接']],
      ['see its share links, whose ids open them', 'listShares', [[], '只有项目所有者阿明能查看分享链接']],
      ['revoke its share link', 'revokeShare', [['k3J9xQ2bLm0p'], '只有项目所有者阿明能撤销分享链接']],
    ] as const)('refuses someone the open project is only shared with to %s, naming its owner', async (_, name, [args, error]) => {
      const { status, body } = await at(served.url, TOKEN, sharedWith(), name, ...args)
      expect([status, (body as { error: string }).error]).toEqual([422, error])
    })

    it.each([
      ['rename it', 'renameProject', ['新名字']],
      ['see its share links', 'listShares', []],
    ] as const)('refuses someone whose folder does not hold the open project to %s, even unnamed as shared', async (_, name, args) => {
      const { status, body } = await at(served.url, TOKEN, person('b', [...ROLES.member]), name, ...args)
      expect([status, (body as { error: string }).error]).toEqual([422, '只能使用你自己的文件夹'])
    })

    it('tells the page of someone the open project is shared with whose project it is', async () => {
      const shared = (await at(served.url, TOKEN, sharedWith(), 'session')).body as Session
      const own = (await at(served.url, TOKEN, person('gateway-projects', [...ROLES.member]), 'session')).body as Session
      expect([shared.project.owner, own.project.owner]).toEqual(['阿明', undefined])
    })

    it('lets the person whose folder holds the open project rename it', async () => {
      // The open project lies in `gateway-projects`, which is the folder of the account of that name.
      const { status } = await at(served.url, TOKEN, person('gateway-projects', [...ROLES.member]), 'renameProject', '海报')
      expect([status, asked.at(-1)]).toEqual([200, { op: 'renamed', name: '海报' }])
    })

    it('makes the projects a member imports or opens the sample as in their own folder, and lists them as theirs alone', async () => {
      const b = person('b', [...ROLES.member], 'laptop', { granted: [dirOf()], projectOwner: '阿明' })
      const a = person('gateway-projects', [...ROLES.member])
      const listed = async (header: string) =>
        ((await at(served.url, TOKEN, header, 'listProjects')).body as ProjectSummary[]).map((p) => p.dir)
      const tree = (folder: string) => readdir(folder, { recursive: true })
      await mkdir(join(dir, 'b'), { recursive: true })
      const [ownersBefore, aBefore] = [await tree(join(dir, 'gateway-projects')), await listed(a)]
      const exported = (await at(served.url, TOKEN, b, 'exportProject', { folder: '.' })).body as { path: string }
      await copyFile(join(dir, 'b', exported.path), sampleOf())
      const imported = await at(served.url, TOKEN, b, 'importProject', { path: exported.path })
      const sample = await at(served.url, TOKEN, b, 'openSampleBoard')
      const inTheirs = expect.stringMatching(/^\.\/projects\/[^/]+$/)
      expect([imported.status, sample.status, imported.body, sample.body]).toEqual([
        200,
        200,
        expect.objectContaining({ dir: inTheirs }),
        expect.objectContaining({ dir: inTheirs }),
      ])
      const made = [imported.body, sample.body].map((report) => (report as ImportReport).dir)
      // With its links followed, as the kernel holds the folder to the person's own (`jailed`).
      const home = await realpath(join(dir, 'b'))
      expect(asked.filter((ask) => ask.op === 'open')).toEqual(made.map((at) => ({ op: 'open', account: 'b', dir: join(home, at) })))
      expect(await listed(b)).toEqual(expect.arrayContaining(made))
      expect([await tree(join(dir, 'gateway-projects')), await listed(a)]).toEqual([ownersBefore, aBefore])
    })

    it('has the gateway make a new project in their own folder for a member the open project is shared with', async () => {
      const b = person('b', [...ROLES.member], 'laptop', { granted: [dirOf()], projectOwner: '阿明' })
      const { status } = await at(served.url, TOKEN, b, 'newProject')
      expect([status, asked.at(-1)]).toEqual([200, { op: 'create', account: 'b' }])
    })

    it('tells its pages why the project closed when the gateway stops it', async () => {
      const page = await pageOf(person('a', [...ROLES.member]), 'tab-closed')
      try {
        push({ type: 'shutdown', closed: '阿明 删除了这个项目' })
        expect(await page.next<string>('closed', () => true)).toBe('阿明 删除了这个项目')
      } finally {
        await page.close()
      }
    })
  })
})

describe('the MCP endpoint', () => {
  type Era = '2025-11-25' | '2026-07-28'
  /**
   * Posts a request of protocol `era` to `/mcp` with `headers`; gives the status and the messages answered, one as JSON or
   * several as an event stream. Node's own client, as fetch sends a Host of its own whatever it is given.
   */
  const post = (headers: Record<string, string>, method: string, params: object = {}, era: Era = '2025-11-25', at = base) =>
    new Promise<{ status: number; messages: { result?: unknown }[] }>((resolve, reject) => {
      const modern = era === '2026-07-28'
      const name = 'name' in params ? { 'mcp-name': String(params.name) } : {}
      const sent = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': era,
        ...(modern ? { 'mcp-method': method, ...name } : {}),
        ...headers,
      }
      const envelope = {
        'io.modelcontextprotocol/protocolVersion': era,
        'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
      }
      request(`${at}/mcp`, { method: 'POST', headers: sent }, (res) => {
        let text = ''
        res
          .setEncoding('utf8')
          .on('data', (chunk: string) => (text += chunk))
          .on('end', () => {
            const bodies = text.startsWith('{') ? [text] : [...text.matchAll(/^data: (.+)$/gm)].map((m) => m[1]!)
            resolve({ status: res.statusCode ?? 0, messages: bodies.map((body) => JSON.parse(body) as { result?: unknown }) })
          })
          .on('error', reject)
      })
        .on('error', reject)
        .end(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: modern ? { ...params, _meta: envelope } : params }))
    })
  /** Calls tool `name` as the holder of `token`. */
  const tool = async (token: string, name: string, args: object, era?: Era) =>
    (await post({ authorization: `Bearer ${token}` }, 'tools/call', { name, arguments: args }, era)).messages[0]?.result as {
      content: { text: string }[]
      isError?: boolean
    }
  const agentToken = async (scopes: Scope[]) =>
    (await kernel.admin('tokens.create', [{ name: '外部 Agent', kind: 'agent', scopes, ttlMs: null }])) as {
      principal: Principal
      token: string
    }

  /** Adds a picture named `name` and gives the handle the holder of `token` knows it by. */
  async function pictureFor(token: string, name: string): Promise<string> {
    const params = picture(name, await backendReady)
    await call('execute', { command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    const found = await tool(token, 'find_items', { text: name })
    return /\bp\d+\b/.exec(found.content[0]!.text)![0]
  }

  it.each<[string, number, () => Promise<Record<string, string>>]>([
    ['no token', 401, () => Promise.resolve({})],
    ['a token the kernel never made', 401, () => Promise.resolve({ authorization: 'Bearer pc_nobody_secret' })],
    ['the launch token', 401, () => Promise.resolve(auth)],
    ['the kernel’s cookie', 401, () => Promise.resolve({ cookie: `picreation-${server.port}=${TOKEN}` })],
    ['a device’s token', 401, async () => ({ authorization: `Bearer ${(await makeToken([...ROLES.editor])).token}` })],
    ['an agent’s token', 200, async () => ({ authorization: `Bearer ${(await agentToken(['view'])).token}` })],
    [
      'an agent’s token, posted by a site',
      403,
      async () => ({ authorization: `Bearer ${(await agentToken(['view'])).token}`, origin: 'https://evil.example' }),
    ],
    [
      'an agent’s token, to a name rebound to this machine',
      403,
      async () => ({ authorization: `Bearer ${(await agentToken(['view'])).token}`, host: `evil.example:${server.port}` }),
    ],
  ])('answers %s with %i', async (_, status, headers) => {
    expect((await post(await headers(), 'tools/list')).status).toBe(status)
  })

  it('offers the selected generation for the library only to agents with edit and personal access', async () => {
    const params = picture('港口定稿', await backendReady)
    const first = await kernel.importImage(new Uint8Array(PNG))
    const latest = await kernel.importImage(await photo(1).jpeg().toBuffer())
    params.results = [first, latest].map((asset, at) => ({ asset, width: 1, height: 1, made: { at, recipe: params.recipe!, inputs: [] } }))
    await call('execute', { command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    await kernel.saved()
    const inspect = async (token: string, result?: number) => {
      const found = await tool(token, 'find_items', { text: params.name })
      const item = /\bp\d+\b/.exec(found.content[0]!.text)![0]
      const reply = await tool(token, 'inspect_item', { item, result })
      expect(reply.isError).toBeUndefined()
      return reply.content[0]!.text
    }
    const { token } = await agentToken(['view', 'edit', 'own'])
    const offered = await inspect(token)
    const result = /"result":"([^"]+)"/.exec(offered)![1]!
    expect(offered).not.toContain(dir)
    expect(offered).not.toContain(latest)
    expect(await inspect(token, 2)).not.toContain('addMaterials')
    for (const scopes of [
      ['view', 'own'],
      ['view', 'edit'],
    ] satisfies Scope[][])
      expect(await inspect((await agentToken(scopes)).token)).not.toContain(result)
    const lines = [{ id: 'addMaterials', args: [[{ result }]] }]
    const preview = await tool(token, 'do_actions', { lines, check: true })
    expect(JSON.parse(preview.content[0]!.text)).toMatchObject([{ id: 'addMaterials', status: 'check' }])
    const [kept] = await kernel.addMaterials([{ result }])
    if (!kept || 'reason' in kept) throw new Error(kept?.reason)
    expect(await kernel.readMaterials([kept.id])).toMatchObject([{ hash: first.slice(0, 64) }])
  })

  it('gives an agent the file of a photo as it shows, not as the camera stored it', async () => {
    const asset = await kernel.importImage(new Uint8Array(await photo(6).jpeg().toBuffer()))
    const headers = { authorization: `Bearer ${(await agentToken(['view'])).token}` }
    const { messages } = await post(headers, 'resources/read', { uri: `picreation://asset/${asset}` })
    const { contents } = messages[0]?.result as { contents: { blob: string }[] }
    expect(await lies(Buffer.from(contents[0]?.blob ?? '', 'base64'))).toEqual(UPRIGHT)
  })

  it.each<[string, (token: string) => [string, RequestInit]]>([
    [
      'an answer to its own question',
      (token) => [
        `${base}/rpc/answerAsk`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, [CLIENT_HEADER]: 'tab-mcp' },
          body: JSON.stringify(['ask', { action: 'accept' }]),
        },
      ],
    ],
    [
      'a command past the dispatcher',
      (token) => [
        `${base}/rpc/execute`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify([{ command: 'node.delete', args: { ids: ['n1'] } }]),
        },
      ],
    ],
    ['the event stream', (token) => [`${base}/events?client=tab-mcp`, { headers: { authorization: `Bearer ${token}` } }]],
    ['the page’s cookie', (token) => [`${base}/?token=${token}`, { headers: { accept: 'text/html' }, redirect: 'manual' }]],
  ])('refuses an agent’s token everywhere but /mcp: %s', async (_, to) => {
    const { token } = await agentToken(['view', 'edit', 'run'])
    const res = await fetch(...to(token))
    expect([res.status, res.headers.get('set-cookie')]).toEqual([401, null])
  })

  it('refuses a read-only agent an edit tool without running it', async () => {
    const { token } = await agentToken(['view'])
    const result = await tool(token, 'create_pictures', { pictures: [{ prompt: '灯塔' }] })
    expect(result).toMatchObject({
      isError: true,
      content: [{ text: 'create_pictures edits the project, which this connection may not do.' }],
    })
  })

  it('goes by the mode its person has the agent in, from its next call on, the one for the open project before its own', async () => {
    const { principal, token } = await agentToken(['view', 'edit'])
    const mode = (mode: AgentMode | null, here: boolean) =>
      call('setAgentMode', { agent: principal.id, mode, here, ...(mode === 'bypass' ? { forMs: 60_000 } : {}) })
    const deletes = async () => {
      const item = await pictureFor(token, `模式 ${Math.random()}`)
      return (await tool(token, 'delete_items', { items: [item] }, '2026-07-28')).content[0]!.text.startsWith('Deleted')
    }
    expect(await deletes()).toBe(true)
    await mode('review', false)
    expect(await deletes()).toBe(false)
    const here = async () => (await call('agentModesHere', [principal.id, 'builtin'])).body
    expect(await here()).toEqual({})
    const asked = async () =>
      ((await call('session')).body as Session).questions.filter((q) => q.lines[0]?.objects[0]?.name.startsWith('模式'))
    expect(await asked()).toHaveLength(1)
    await mode('bypass', true)
    // What it asked about it may do now.
    expect(await asked()).toEqual([])
    expect(await deletes()).toBe(true)
    expect(await here()).toMatchObject({ [principal.id]: { is: 'bypass' } })
    await mode(null, true)
    expect([await deletes(), await here()]).toEqual([false, {}])
  })

  it('has a delete that no page is open for wait for the person, whose yes later lets it through once', { timeout: 20_000 }, async () => {
    const { principal, token } = await agentToken(['view', 'edit', 'run'])
    await call('setAgentMode', { agent: principal.id, mode: 'review', here: false })
    const item = await pictureFor(token, '无人可问')
    const said = async (name: string, args: object) => (await tool(token, name, args, '2026-07-28')).content[0]!.text
    const asked = await said('delete_items', { items: [item] })
    const [, q] = /^Not done yet: it waits for the person to say yes \((q\d+): /.exec(asked)!
    expect(await said('delete_items', { items: [item] })).toContain(`(${q}: `)
    expect(await said('find_items', { text: '无人可问' })).toContain(item)
    const { questions } = (await call('session')).body as Session
    const mine = questions.filter((q) => q.lines[0]?.objects[0]?.name === '无人可问')
    const [question] = mine
    expect([mine.length, question?.agent, question?.lines.length]).toEqual([1, '外部 Agent', 1])
    const reply = [question!.id, replying(question!.lines, true)]
    // The agent's own token says yes to nothing.
    const itself = await fetch(`${base}/rpc/answerQuestion`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(reply),
    })
    expect(itself.status).toBe(401)
    const waiting = said('check_question', { question: q })
    expect([(await call('answerQuestion', ...reply)).status, (await call('answerQuestion', ...reply)).status]).toEqual([200, 409])
    expect(await waiting).toContain(`The person said yes to ${q}`)
    expect(await said('delete_items', { items: [item] })).toMatch(/^Deleted/)
  })

  it(
    'ends a call under way when its token is revoked, withdrawing its question, and refuses the token from then on',
    { timeout: 20_000 },
    async () => {
      const { principal, token } = await agentToken(['view', 'edit'])
      await call('setAgentMode', { agent: principal.id, mode: 'review', here: false })
      const item = await pictureFor(token, '吊销')
      const about = (count: number) => (list: AgentQuestion[]) =>
        list.filter((q) => q.lines[0]?.objects[0]?.name === '吊销').length === count
      const page = await openStream('tab-mcp')
      try {
        const asked = await tool(token, 'delete_items', { items: [item] }, '2026-07-28')
        const [, question] = /\((q\d+): /.exec(asked.content[0]!.text)!
        // Of 2026-07-28, whose calls the SDK stops only by the request's signal, unlike 2025-11-25 ones, which also stop
        // when their event stream is cut. Caught at once: the connection is cut while the revocation is being answered.
        const waiting = tool(token, 'check_question', { question }, '2026-07-28').then(
          () => 'answered',
          () => 'cut off',
        )
        await page.next<AgentQuestion[]>('questions', about(1))
        expect((await call('revokeDevice', principal.id)).status).toBe(200)
        expect(await waiting).toBe('cut off')
        await page.next<AgentQuestion[]>('questions', about(0))
        expect((await post({ authorization: `Bearer ${token}` }, 'tools/list')).status).toBe(401)
      } finally {
        await page.close()
      }
    },
  )

  describe("behind a server's gateway, which names the agent of a person's token", () => {
    let gated: Server
    beforeAll(async () => {
      gated = await serve(kernel, { host: '127.0.0.1', port: 0, principalHeader: { people: dir } })
    })
    afterAll(() => gated.close())
    const AGENT = 'abcdef0123456789'
    const named = {
      agent: () => ({ agent: { id: AGENT, name: 'Claude Code' }, expiresAt: null }),
      person: () => ({ device: { id: 'd', name: 'd', kind: 'browser' } }),
    }
    /** The launch token naming `who` of the account xiaoming, as the gateway sends it from its own public address. */
    const as = (who: keyof typeof named) => ({
      ...auth,
      host: 'picreation.example:47610',
      'x-picreation-principal': JSON.stringify({
        ...named[who](),
        account: { id: 'xiaoming', name: 'xiaoming' },
        scopes: ['view', 'edit', 'run'],
        root: join(dir, 'xiaoming'),
      }),
    })

    it.each([
      ['the agent', 200, 'agent'],
      ['a person', 401, 'person'],
    ] as const)('answers %s it names at /mcp with %i', async (_, status, who) => {
      expect((await post(as(who), 'tools/list', {}, undefined, `http://127.0.0.1:${gated.port}`)).status).toBe(status)
    })

    it('refuses the agent it names everywhere but /mcp', async () => {
      const res = await fetch(`http://127.0.0.1:${gated.port}/rpc/session`, { method: 'POST', headers: as('agent'), body: '[]' })
      expect(res.status).toBe(401)
    })

    it('puts what the agent it names does down to its person, not the owner', async () => {
      await post(as('agent'), 'tools/call', { name: 'find_items', arguments: { text: '账' } }, undefined, `http://127.0.0.1:${gated.port}`)
      const { project } = (await call('session')).body as Session
      const ledger = join(project.dir, 'agent', 'ledger.jsonl')
      await vi.waitFor(async () => {
        const entries = (await readFile(ledger, 'utf8'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { actor: string; account?: string })
        expect(entries.filter((e) => e.actor === `external:${AGENT}`).map((e) => e.account)).toEqual(['xiaoming'])
      })
    })
  })
})

describe('pairing a device', () => {
  const HOUR = 60 * 60 * 1000
  const html = { accept: 'text/html' }
  const EXTENSION = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'
  /** Posts `code` from the pairing page's form, a digit to a box, as a browser does. */
  const post = (code: string, at = base) => {
    const form = new URLSearchParams([...code].map((digit) => ['code', digit]))
    form.set('name', '我的手机')
    return fetch(`${at}/pair`, { method: 'POST', body: form, redirect: 'manual' })
  }

  it.each([
    ['no credentials', () => ({}), false],
    ['the cookie of a token that no longer works', () => ({ cookie: `picreation-${server.port}=pc_0123456789abcdef_gone` }), true],
  ])('serves the pairing page to a browser with %s', async (_, headers, saysWhy) => {
    const res = await fetch(`${base}/`, { headers: { ...html, ...headers() } })
    const page = await res.text()
    expect([res.status, res.headers.get('cache-control')]).toEqual([200, 'no-store'])
    expect(page).toContain('输入配对码')
    expect(page.match(/name="code"/g)).toHaveLength(6)
    expect(page.includes('访问链接已过期或无效')).toBe(saysWhy)
  })

  it('sets the device cookie after a correct code, which lets the browser onto the canvas', async () => {
    const { code } = (await kernel.admin('pair.start', [{ role: 'viewer', ttlMs: HOUR }])) as { code: string }
    const res = await post(code)
    expect([res.status, res.headers.get('location')]).toEqual([303, '/'])
    const cookie = res.headers.get('set-cookie')!
    expect(cookie).toMatch(/HttpOnly; SameSite=Strict; Path=\/; Max-Age=3600$/)
    const headers = { cookie: cookie.split(';')[0]! }
    expect(await (await fetch(`${base}/`, { headers: { ...html, ...headers } })).text()).toContain('<title>PiCreation</title>')
    const session = (await (await fetch(`${base}/rpc/session`, { method: 'POST', headers, body: '[]' })).json()) as Session
    expect(session.principal).toEqual({ id: expect.any(String), name: '我的手机', kind: 'device', scopes: ['view'] })
    expect((await post(code)).status).toBe(400)
  })

  it('gives the browser extension, posting the code as JSON from its origin, a token of the code’s scopes', async () => {
    const { code } = (await kernel.admin('pair.start', [{ scopes: ['sites'], ttlMs: null }])) as { code: string }
    const pairing = (origin: string) =>
      fetch(`${base}/pair`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ code, name: '浏览器扩展' }),
      })
    const res = await pairing(EXTENSION)
    const { token, expiresAt } = (await res.json()) as { token: string; expiresAt: number | null }
    expect([res.status, res.headers.get('access-control-allow-origin'), res.headers.get('set-cookie'), expiresAt]).toEqual([
      200,
      EXTENSION,
      null,
      null,
    ])
    expect([(await callAs(token, 'siteRules')).status, (await callAs(token, 'session')).status]).toEqual([200, 403])
    expect((await pairing(EXTENSION)).status).toBe(400)
  })

  it.each([
    [EXTENSION, '/pair', true],
    [EXTENSION, '/rpc/siteStep', true],
    ['moz-extension://0b8c5e2a-3f1d-4c7e-9a61-2d4f8e0b7c13', '/rpc/downloadModel', true],
    [EXTENSION, '/rpc/saveCredential', false],
    [EXTENSION, '/rpc/session', false],
    ['https://civitai.com', '/rpc/siteStep', false],
    ['https://civitai.com', '/pair', false],
  ])(
    'lets a browser extension, and no site, read pairing and the sites calls across origins: %s asking %s',
    async (origin, path, allowed) => {
      const res = await fetch(`${base}${path}`, {
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, content-type' },
      })
      expect(res.headers.get('access-control-allow-origin')).toBe(allowed ? origin : null)
    },
  )

  it('limits pairing attempts per address to 10 a minute', async () => {
    const own = await serve(kernel, { host: '127.0.0.1', port: 0 })
    try {
      const at = `http://127.0.0.1:${own.port}`
      const statuses = []
      for (let i = 0; i < 11; i++) statuses.push((await post(String(100_000 + i), at)).status)
      expect(statuses).toEqual([...Array<number>(10).fill(400), 429])
    } finally {
      await own.close()
    }
  })
})

describe('under a base', () => {
  let based: Kernel
  let served: Server
  let origin = ''
  /** A picture in the based kernel's project. */
  let asset = ''

  beforeAll(async () => {
    // A site plugin with an icon, beside the plugins the kernel at the root has.
    const site = join(dir, 'based-plugins', 'site')
    await mkdir(join(site, 'icons'), { recursive: true })
    await writeFile(join(site, 'icons', 'hub.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    await writeFile(
      join(site, 'hub.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'hub',
        name: 'Hub',
        icon: 'icons/hub.svg',
        home: 'https://hub.example/',
        hosts: ['hub.example'],
        pages: [
          {
            id: 'model',
            match: { hostname: 'hub.example', pathname: '/m/:id' },
            requests: { model: { url: 'https://hub.example/api/{{params.id}}' } },
            offer: {
              card: { name: '{{model.name}}' },
              files: { each: 'model.files[]', as: 'f', name: '{{f.name}}', path: '{{f.name}}', url: 'https://hub.example/{{f.name}}' },
            },
          },
        ],
      }),
    )
    await writeFile(
      join(site, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 2,
        id: 'acme.hub',
        version: '0.1.0',
        name: 'Hub',
        engines: { '@picreation/plugin-api': '^0.7.0' },
        contributes: { sites: ['hub.json'] },
      }),
    )
    based = await createKernel({
      dataDir: join(dir, 'based-data'),
      projectsDir: join(dir, 'based-projects'),
      builtInPlugins: join(dir, 'plugins'),
      pluginDirs: [join(dir, 'based-plugins')],
      version: '1.2.3',
      token: TOKEN,
      base: '/p/x/',
    })
    served = await serve(based, { host: '127.0.0.1', port: 0, webRoot: join(dir, 'web') })
    origin = `http://127.0.0.1:${served.port}`
    asset = await based.importImage(new Uint8Array(PNG))
  })

  afterAll(async () => {
    await served.close()
    await based.close()
  })

  /** The status `path` answers with the launch token, under the base `/p/x/` or at the root `/`. */
  const statusAt = async (prefix: string, path: string, method: 'GET' | 'POST') => {
    const body = method === 'GET' ? {} : { body: path.startsWith('rpc/') ? '[]' : PNG }
    const res = await fetch(`${origin}${prefix}${path}`, { method, headers: { ...auth, accept: 'text/html' }, ...body })
    await res.body?.cancel()
    return res.status
  }

  // The picture is imported once the kernel runs, after the table is read, so a row names its path when it runs.
  it.each<[string, 'GET' | 'POST', () => string]>([
    ['the page', 'GET', () => ''],
    ['hello', 'GET', () => 'hello'],
    ['a call', 'POST', () => 'rpc/session'],
    ['the event stream', 'GET', () => 'events'],
    ['an upload', 'POST', () => 'assets'],
    ['a picture', 'GET', () => `assets/${asset}`],
    ['a thumbnail', 'GET', () => `thumbs/256/${asset}`],
    ['a plugin’s page module', 'GET', () => 'plugins/acme.ui-panel@0.1.0/ui/index.js'],
    ['a plugin’s icon', 'GET', () => 'plugins/acme.hub/icons/icons/hub.svg'],
  ])('serves %s under the base and nothing at the root', async (_, method, path) => {
    expect([await statusAt('/p/x/', path(), method), await statusAt('/', path(), method)]).toEqual([200, 404])
  })

  it('reaches the previews under the base, and nothing at the root', async () => {
    // No picture is running, so the previews route itself answers that it has none.
    const under = await fetch(`${origin}/p/x/previews/n1`, { headers: auth })
    expect([under.status, await under.json()]).toEqual([404, { error: 'no preview' }])
    const root = await fetch(`${origin}/previews/n1`, { headers: auth })
    expect([root.status, await root.json()]).toEqual([404, { error: 'not found' }])
  })

  it('sends the base without its slash to the base, keeping the query', async () => {
    const res = await fetch(`${origin}/p/x?token=abc`, { redirect: 'manual' })
    expect([res.status, res.headers.get('location')]).toEqual([308, '/p/x/?token=abc'])
  })

  it('lets a browser in at the base, with a cookie for the base alone', async () => {
    const res = await fetch(`${origin}/p/x/?token=${TOKEN}`, { redirect: 'manual' })
    expect([res.status, res.headers.get('location')]).toEqual([302, '/p/x/'])
    expect(res.headers.get('set-cookie')).toContain('; Path=/p/x/')
  })

  it('gives addresses under the base: its own, plugins’ page modules, site icons and downloads', async () => {
    expect(served.url).toBe(`${origin}/p/x/`)
    expect((await based.session()).plugins.plugins.find((p) => p.id === 'acme.ui-panel')?.ui?.entry).toBe(
      '/p/x/plugins/acme.ui-panel@0.1.0/ui/index.js',
    )
    expect((await based.siteRules()).find((s) => s.id === 'hub')?.icon).toBe('/p/x/plugins/acme.hub/icons/icons/hub.svg')
    const { download = '' } = await based.exportProject({})
    expect(download).toMatch(/^\/p\/x\/export\/[0-9a-f-]+\/.+\.picreation$/)
    const res = await fetch(`${origin}${download}`, { headers: auth })
    await res.body?.cancel()
    expect(res.status).toBe(200)
  })
})

it.each([
  ['/', '/'],
  ['/p/x', '/p/x/'],
  ['/p/x/', '/p/x/'],
  ['p/x', null],
  ['/p/../x', null],
  ['/p/a b/', null],
  ['//evil.example/', null],
])('takes %s as the base %s', (given, base) => {
  expect(basePath(given)).toBe(base)
})
