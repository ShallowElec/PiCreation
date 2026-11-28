import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackendCatalog, Capabilities } from '@picreation/plugin-api'
import type { ModelLibrary } from './modelLibrary'
import { Net } from './net/service'
import type { HostedPlugin } from './plugin-host/protocol'
import { pluginApi, PluginApiError, type PluginApiServices } from './pluginApi'
import { HOST_READS, PluginError, PluginHost, type HostEvents, type ProcessPermissions } from './pluginHost'
import { permissionFlags, type PermissionPaths } from './pluginPermissions'
import { DEFAULT_NET } from './shared/prefs'

let dir: string
let host: PluginHost | undefined
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-host-'))
})
afterEach(async () => {
  vi.useRealTimers()
  await host?.stop()
  host = undefined
  await rm(dir, { recursive: true, force: true })
})

/** Events that do nothing, with `overrides`. */
function events(overrides: Partial<HostEvents> = {}): HostEvents {
  return {
    catalog: () => {},
    library: () => {},
    status: () => {},
    log: () => {},
    shared: () => ({ models: { dir, models: [] }, downloads: [], proxy: '' }),
    api: async () => undefined,
    emit: () => {},
    exited: () => {},
    ...overrides,
  }
}

/** A facade that takes the catalogs the plugin reports. */
const reports =
  (take: (backend: string, catalog: BackendCatalog) => void): HostEvents['api'] =>
  async (_, method, args) => {
    if (method === 'backends.catalog') take(args[0] as string, args[1] as BackendCatalog)
  }

/** Starts a host for a plugin whose host entry is `source`. */
async function start(
  source: string,
  on: HostEvents,
  plugin: Partial<HostedPlugin> = {},
  permissions?: ProcessPermissions,
): Promise<PluginHost> {
  const entry = join(dir, 'plugin.mjs')
  await writeFile(entry, source)
  host = new PluginHost(
    {
      id: 'test.c',
      entry,
      dataDir: dir,
      settings: {},
      credentials: {},
      backends: [],
      editSteps: [],
      exporters: [],
      importers: [],
      commands: [],
      agentTools: [],
      components: [],
      env: [],
      ...plugin,
    },
    'Test',
    on,
    permissions,
  )
  return host
}

/** The folders of a plugin in the test's folder, which is its data folder too, with `more` of them. */
const allowed = (more: Partial<PermissionPaths> = {}): PermissionPaths => ({
  plugin: dir,
  host: HOST_READS,
  data: dir,
  requests: join(dir, 'requests'),
  models: [],
  toolFolders: [],
  project: [],
  programs: [],
  picked: { folders: [], files: [] },
  ...more,
})
const NO_NEEDS = { media: false, calls: false }

/** A plugin whose backend's note is the `url` credential it reads, and that reports again when its credentials change. */
const NOTES = `export function activate(context) {
  context.backends.register({
    id: 'b',
    catalog: () => ({ ready: true, note: context.credentials.get('url') ?? 'none', models: [], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }),
    onCatalog: (listener) => context.credentials.onChange(listener),
    generate: async () => { throw new Error('not used') },
  })
}`

/** A plugin whose process exits as soon as it activates. */
const CRASHES = 'export function activate() { process.exit(3) }'

describe('PluginHost', () => {
  it('gives a plugin its saved credentials when it starts, and again when the user changes them', { timeout: 20_000 }, async () => {
    let note: string | undefined
    const noted = () => expect.poll(() => note, { timeout: 10_000 })
    const host = await start(NOTES, events({ api: reports((_, catalog) => (note = catalog.note)) }), {
      credentials: { url: 'http://a' },
      backends: ['b'],
    })
    await noted().toBe('http://a')
    host.credentials({})
    await noted().toBe('none')
    host.credentials({ url: 'http://b' })
    await noted().toBe('http://b')
  })

  it('reports its backends as not ready when it fails to activate, so nothing waits for them to start', async () => {
    const seen: [string, unknown][] = []
    await start("export function activate() { throw new Error('boom') }", events({ catalog: (b, c) => seen.push([b, c?.problem]) }), {
      backends: ['b'],
    })
    await expect.poll(() => seen, { timeout: 10_000 }).toEqual([['b', '插件启动失败']])
  })

  it('restarts a crashed plugin after a backoff that doubles, and strikes it at the third crash within ten minutes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const host = await start(CRASHES, events())
    const status = () => expect.poll(() => host.status(), { timeout: 10_000 })
    await status().toEqual({ state: 'crashed', restartIn: 1_000 })
    vi.advanceTimersByTime(1_000)
    await status().toEqual({ state: 'crashed', restartIn: 2_000 })
    vi.advanceTimersByTime(2_000)
    await status().toEqual({ state: 'struck' })
  })

  it('does not strike a plugin whose crashes are more than ten minutes apart', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const host = await start(CRASHES, events())
    const status = () => expect.poll(() => host.status(), { timeout: 10_000 })
    await status().toEqual({ state: 'crashed', restartIn: 1_000 })
    vi.advanceTimersByTime(1_000)
    await status().toEqual({ state: 'crashed', restartIn: 2_000 })
    vi.advanceTimersByTime(10 * 60_000)
    await status().toEqual({ state: 'crashed', restartIn: 1_000 })
  })

  it('calls the plugin module’s deactivate before its process exits on stop', async () => {
    const said = join(dir, 'deactivated')
    const source = `import { writeFile } from 'node:fs/promises'
export function activate() {}
export async function deactivate() { await writeFile(${JSON.stringify(said)}, 'bye') }`
    const host = await start(source, events())
    await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
    await host.stop()
    expect(await readFile(said, 'utf8')).toBe('bye')
  })

  it('sends no event to a process it asked to exit', { timeout: 20_000 }, async () => {
    let heard = false
    // Its deactivate waits for a change of the models, or its process's time limit for it.
    const source = `let context
export function activate(c) { context = c }
export function deactivate() {
  return new Promise((resolve) => context.models.onChange(() => { context.log('heard'); resolve() }))
}`
    const host = await start(source, events({ log: (from, _, line) => (heard ||= from === 'test.c' && line === 'heard') }))
    await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
    const stopped = host.stop()
    host.event('models', { dir, models: [] })
    await stopped
    expect(heard).toBe(false)
  })

  it('keeps a stopped plugin’s backend gone when its deactivate reports a catalog change', async () => {
    const catalogs: unknown[] = []
    let said = false
    const source = `let report, log, off = false
export function activate(context) {
  log = context.log
  context.backends.register({
    id: 'b',
    catalog: () => ({ ready: !off, models: [], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }),
    onCatalog: (listener) => { report = listener; return () => {} },
    generate: async () => { throw new Error('not used') },
  })
}
export function deactivate() { off = true; report(); log('deactivated') }`
    const host = await start(
      source,
      events({
        catalog: (_, catalog) => catalogs.push(catalog),
        api: reports((_, catalog) => catalogs.push(catalog)),
        log: (from, _, line) => (said ||= from === 'test.c' && line === 'deactivated'),
      }),
      { backends: ['b'] },
    )
    await expect.poll(() => catalogs.length, { timeout: 10_000 }).toBeGreaterThan(0)
    await host.stop()
    // The log line follows the catalog message down the same channel, so by then that message has been handled.
    await expect.poll(() => said, { timeout: 10_000 }).toBe(true)
    expect(catalogs.at(-1)).toBeNull()
  })

  describe('invoke', () => {
    /**
     * Backend `b`: its check answers with the request's prompt; its generate hands the job over, reports halfway, and
     * finishes, unless the prompt is `wait`, then it waits to be cancelled and logs that it was, or `oom`, then it fails
     * out of memory with a fix and something that is none.
     */
    const BACKEND = `export function activate(context) {
  context.backends.register({
    id: 'b',
    catalog: () => ({ ready: true, models: [], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }),
    onCatalog: () => () => {},
    check: async (request) => ({ ok: true, prompt: request.prompt }),
    generate: (request, job) => request.prompt === 'oom'
      ? Promise.reject(Object.assign(new Error('显存不足'), {
          code: 'out_of_memory',
          fixes: [{ label: '改用省显存模式', setting: 'vram', value: 'low' }, { label: 7 }],
        }))
      : new Promise((resolve) => {
      job.submitted({ id: 'j1' })
      job.progress({ fraction: 0.5 })
      if (request.prompt !== 'wait') resolve({ outputs: [] })
      else job.signal.addEventListener('abort', () => { context.log('aborted'); resolve({ outputs: [] }) })
    }),
  })
}`
    async function active(on: HostEvents = events()): Promise<PluginHost> {
      const host = await start(BACKEND, on, { backends: ['b'] })
      await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
      return host
    }

    it('routes to a registered target and returns its value', async () => {
      const host = await active()
      expect(await host.invoke('backend:b', 'check', [{ prompt: 'a fox' }, {}])).toEqual({ ok: true, prompt: 'a fox' })
    })

    it('answers describe with null for a backend that leaves the optional method out', async () => {
      const host = await active()
      expect(await host.invoke('backend:b', 'describe', [{ prompt: 'a fox' }])).toBeNull()
    })

    it.each([
      ['backend:none', 'check', '插件没有提供 backend:none'],
      ['library:b', 'download', '插件没有提供 library:b'],
      ['backend:b', 'paint', 'backend:b 不支持 paint'],
    ])('answers %s %s with an error naming what is missing', async (target, method, error) => {
      const host = await active()
      await expect(host.invoke(target, method, [{}, {}])).rejects.toThrow(error)
    })

    it("rejects with the code of the plugin's error and those of its fixes that have the contract's form", async () => {
      const host = await active()
      const failed = await host.invoke('backend:b', 'generate', [{ prompt: 'oom' }, {}]).catch((error: unknown) => error)
      expect(failed).toBeInstanceOf(PluginError)
      expect(failed).toMatchObject({
        message: '显存不足',
        plugin: 'test.c',
        code: 'out_of_memory',
        fixes: [{ label: '改用省显存模式', setting: 'vram', value: 'low' }],
      })
    })

    it('passes progress of kind submitted and progress to the caller', async () => {
      const host = await active()
      const seen: unknown[] = []
      await host.invoke('backend:b', 'generate', [{ prompt: 'a fox' }, {}], { progress: (kind, value) => seen.push([kind, value]) })
      expect(seen).toEqual([
        ['submitted', { id: 'j1' }],
        ['progress', { fraction: 0.5 }],
      ])
    })

    it('aborts the target’s signal when the caller cancels', async () => {
      const said: string[] = []
      const host = await active(events({ log: (from, _, line) => from === 'test.c' && said.push(line) }))
      const abort = new AbortController()
      const running = host.invoke('backend:b', 'generate', [{ prompt: 'wait' }, {}], {
        signal: abort.signal,
        progress: () => abort.abort(),
      })
      await expect(running).rejects.toThrow()
      await expect.poll(() => said, { timeout: 10_000 }).toEqual(['aborted'])
    })

    it('cancels a call the plugin leaves unanswered for 60 s, rejects it as unavailable and logs it under the plugin', async () => {
      const said: string[] = []
      const host = await active(events({ log: (from, _, line) => from === 'test.c' && said.push(line) }))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const running = host.invoke('backend:b', 'generate', [{ prompt: 'wait' }, {}])
      const failed = expect(running).rejects.toMatchObject({ code: 'unavailable', message: '插件「Test」没有在 60 秒内回应' })
      vi.advanceTimersByTime(59_999)
      expect(said).toEqual([])
      vi.advanceTimersByTime(1)
      await failed
      await expect
        .poll(() => said, { timeout: 10_000 })
        .toEqual(['backend:b generate did not answer within 60 s, so it was cancelled', 'aborted'])
    })
  })

  describe('edit steps', () => {
    /** Step `cut`, whose run redraws its input and answers what the redraw drew; it also tries to register `paint`. */
    const STEPS = `export function activate(context) {
  const runner = {
    plan: (call) => ({ output: { width: call.input.width, height: call.input.height }, calls: [] }),
    run: async (call, ctx) => ({ outputs: await ctx.redraw({ input: call.input.path, prompt: '', strength: 0.5, seed: null }) }),
  }
  context.editSteps.register('cut', runner)
  try { context.editSteps.register('paint', runner) } catch (error) { context.log(error.message) }
}`

    it('lets a plugin register only the edit steps its manifest declares', async () => {
      const said: string[] = []
      const host = await start(STEPS, events({ log: (from, _, line) => from === 'test.c' && said.push(line) }), { editSteps: ['cut'] })
      await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
      expect(said).toEqual(['edit step paint is not declared in the manifest'])
      const plan = await host.invoke('editStep:cut', 'plan', [{ input: { path: '', kind: 'image', width: 8, height: 4 } }])
      expect(plan).toEqual({ output: { width: 8, height: 4 }, calls: [] })
    })

    it('sends a run’s redraw to the kernel under the run’s id', async () => {
      const asked: unknown[][] = []
      const api: HostEvents['api'] = async (_, method, args) => {
        asked.push([method, ...args])
        return [{ file: join(dir, 'drawn.png'), width: 8, height: 4 }]
      }
      const host = await start(STEPS, events({ api }), { editSteps: ['cut'] })
      await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
      const call = { settings: {}, input: { path: join(dir, 'in.png'), kind: 'image', width: 8, height: 4 }, description: '', assets: {} }
      const made = await host.invoke('editStep:cut', 'run', [call, { run: 'r1', dir }])
      expect(asked).toEqual([['edit.redraw', 'r1', { input: join(dir, 'in.png'), prompt: '', strength: 0.5, seed: null }]])
      expect(made).toEqual({ outputs: [{ file: join(dir, 'drawn.png'), width: 8, height: 4 }] })
    })
  })

  it('gives a plugin the GPUs the kernel reports through context.gpu', async () => {
    const said: string[] = []
    const gpu = [{ index: 0, name: 'NVIDIA GeForce RTX 4090 Laptop GPU', vendor: 'nvidia', totalBytes: 2 ** 34 }]
    const source = 'export async function activate(context) { context.log(JSON.stringify(await context.gpu.devices())) }'
    await start(
      source,
      events({
        api: async (_, method) => (method === 'gpu.devices' ? gpu : undefined),
        log: (from, _, line) => from === 'test.c' && said.push(line),
      }),
    )
    await expect.poll(() => said, { timeout: 10_000 }).toEqual([JSON.stringify(gpu)])
  })

  it('answers a failed api request with its error and logs it under the plugin', async () => {
    const lines: string[][] = []
    const source = `export async function activate(context) {
  await context.models.register({ path: 'model.safetensors' }).catch((error) => context.log('answered: ' + error.code + ' ' + error.message))
}`
    await start(
      source,
      events({
        api: async () => {
          throw new PluginApiError('invalid', 'bad path')
        },
        log: (from, level, line) => lines.push([from, level, line]),
      }),
    )
    await expect
      .poll(() => lines.filter(([from]) => from === 'test.c'), { timeout: 10_000 })
      .toEqual([
        ['test.c', 'error', 'models.register failed: bad path'],
        ['test.c', 'info', 'answered: invalid bad path'],
      ])
  })

  it('drops the answer to a request of a process that was replaced, which numbers its requests anew', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const first = join(dir, 'first')
    // The first process asks, then exits when the model library changes; the one restarted after it asks again.
    const source = `import { existsSync, writeFileSync } from 'node:fs'
export function activate(context) {
  if (existsSync(${JSON.stringify(first)})) {
    context.downloads.enqueue({}).then((id) => context.log('got ' + id))
    return
  }
  writeFileSync(${JSON.stringify(first)}, '')
  context.models.onChange(() => process.exit(3))
  void context.downloads.enqueue({})
}`
    const answers: ((id: string) => void)[] = []
    const said: string[] = []
    const host = await start(
      source,
      events({
        api: (_, method) => new Promise((resolve) => method === 'downloads.enqueue' && answers.push(resolve)),
        log: (from, _, line) => from === 'test.c' && said.push(line),
      }),
    )
    await expect.poll(() => answers.length, { timeout: 10_000 }).toBe(1)
    host.event('models', { dir, models: [] })
    await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('crashed')
    vi.advanceTimersByTime(1_000)
    await expect.poll(() => answers.length, { timeout: 10_000 }).toBe(2)
    answers[0]!('first')
    answers[1]!('second')
    await expect.poll(() => said, { timeout: 10_000 }).toEqual(['got second'])
  })

  describe('permission audit', () => {
    let outside: string
    beforeEach(async () => {
      outside = await mkdtemp(join(tmpdir(), 'picreation-outside-'))
    })
    afterEach(() => rm(outside, { recursive: true, force: true }))

    /**
     * The audit lines naming the test's folders, of a plugin whose activate runs `body`, with `outside` as the path
     * outside its own folders and the flags of `capabilities` with `models` as the library's folders.
     */
    async function audited(body: string, capabilities: Capabilities = {}, models: string[] = []): Promise<string[]> {
      const said: string[] = []
      const source = `import { readFileSync } from 'node:fs'
export function activate() { const outside = ${JSON.stringify(outside)}; ${body} }`
      const flags = permissionFlags(capabilities, allowed({ models }), NO_NEEDS)
      const host = await start(source, events({ log: auditLines(said) }), {}, { mode: 'audit', flags: () => flags })
      // Its process reports what it touched before it says it activated, over one channel, so all of it is in by then.
      expect(await host.settled(10_000)).toEqual({ state: 'active' })
      return said.filter((line) => line.includes(outside) || line.includes(dir))
    }

    /** Takes the audit lines the kernel logs into `said`. */
    const auditLines =
      (said: string[]): HostEvents['log'] =>
      (from, level, line) =>
        from === 'kernel' && level === 'warn' && line.startsWith('permission audit:') && said.push(line)

    it('reports an access outside the allowed folders once', async () => {
      await Promise.all(['a.txt', 'b.txt'].map((name) => writeFile(join(outside, name), '')))
      await writeFile(join(dir, 'inside.txt'), '')
      // Two reads of one file and one of another beside it are one access of that folder; its own folder is no access.
      const lines = await audited(`
  for (const name of ['a.txt', 'a.txt', 'b.txt']) readFileSync(outside + '/' + name)
  readFileSync(${JSON.stringify(join(dir, 'inside.txt'))})`)
      expect(lines).toEqual([`permission audit: test.c FileSystemRead ${join(outside, 'a.txt')}`])
    })

    it('allows a declared folder that does not exist yet when the process starts', async () => {
      const library = join(outside, 'models')
      const lines = await audited(
        `try { readFileSync(${JSON.stringify(join(library, 'model.json'))}) } catch {}`,
        { fs: { read: ['models'], reason: '读取模型' } },
        [library],
      )
      expect(lines).toEqual([])
    })

    it('does not report what the plugin host reads and loads itself, whatever the plugin', async () => {
      const said: string[] = []
      const flags = permissionFlags({}, allowed(), NO_NEEDS)
      const host = await start(
        'export function activate() {}',
        events({ log: auditLines(said) }),
        {},
        { mode: 'audit', flags: () => flags },
      )
      expect(await host.settled(10_000)).toEqual({ state: 'active' })
      // Sharp, the packages it needs, the Node binary it reads to tell the C library, and its addon: the kernel decodes
      // pictures, so no plugin's process loads them.
      expect(said.filter((line) => /sharp|@img|detect-libc|semver|\/proc\/self\/exe| Addon /.test(line))).toEqual([])
    })

    it('allows a restarted process the tool folders found after the first start', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const tool = join(outside, 'ComfyUI', 'models')
      await mkdir(tool, { recursive: true })
      await writeFile(join(tool, 'model.json'), '')
      const first = join(dir, 'first')
      // The first process exits before it reads anything; the one restarted after it reads the tool's folder.
      const source = `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
export function activate() {
  if (!existsSync(${JSON.stringify(first)})) {
    writeFileSync(${JSON.stringify(first)}, '')
    process.exit(3)
  }
  readFileSync(${JSON.stringify(join(tool, 'model.json'))})
}`
      const found: string[] = []
      const flags = () => permissionFlags({ fs: { read: ['tool-folders'], reason: '读取模型' } }, allowed({ toolFolders: found }), NO_NEEDS)
      const said: string[] = []
      const host = await start(source, events({ log: auditLines(said) }), {}, { mode: 'audit', flags })
      await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('crashed')
      found.push(tool)
      vi.advanceTimersByTime(1_000)
      await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
      expect(said.filter((line) => line.includes(outside))).toEqual([])
    })
  })

  describe('permission enforcement', () => {
    let outside: string
    beforeEach(async () => {
      outside = await mkdtemp(join(tmpdir(), 'picreation-outside-'))
    })
    afterEach(() => rm(outside, { recursive: true, force: true }))

    /** Starts a plugin whose activate runs `body` under the permission model, with the flags `flags` gives. */
    const enforced = (body: string, flags = () => permissionFlags({}, allowed(), NO_NEEDS), on: Partial<HostEvents> = {}) =>
      start(
        `import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
export function activate() { ${body} }`,
        events(on),
        {},
        { mode: 'enforce', flags },
      )

    it('enforce mode refuses writes outside the data folder', async () => {
      const file = join(outside, 'note.txt')
      const host = await enforced(`writeFileSync(${JSON.stringify(join(dir, 'own.txt'))}, ''); writeFileSync(${JSON.stringify(file)}, '')`)
      expect(await host.settled(10_000)).toEqual({ state: 'failed', reason: `插件「Test」没有声明的访问：写入 ${file}` })
      await expect(stat(file)).rejects.toThrow()
      await stat(join(dir, 'own.txt'))
    })

    it('enforce mode refuses child_process', async () => {
      const host = await enforced(`execFileSync(process.execPath, ['--version'])`)
      expect(await host.settled(10_000)).toEqual({ state: 'failed', reason: `插件「Test」没有声明的访问：启动程序 ${process.execPath}` })
    })

    it('a plugin cannot read the folder of another plugin’s calls', async () => {
      const root = join(outside, 'requests')
      const [mine, theirs] = [join(root, 'test.c', 'run-1', 'in.png'), join(root, 'other.p', 'run-2', 'in.png')]
      for (const file of [mine, theirs]) {
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, '')
      }
      const flags = () => permissionFlags({}, allowed({ requests: join(root, 'test.c') }), { media: false, calls: true })
      const host = await enforced(`readFileSync(${JSON.stringify(mine)}); readFileSync(${JSON.stringify(theirs)})`, flags)
      expect(await host.settled(10_000)).toEqual({ state: 'failed', reason: `插件「Test」没有声明的访问：读取 ${theirs}` })
    })

    it('fails a process denied what its flags do not allow, though they changed since it started', async () => {
      const file = join(outside, 'secret.txt')
      await writeFile(file, '')
      // Other at each derivation, as when the user opens a project between the plugin's calls.
      const found: string[] = []
      const flags = () => {
        found.push(join(outside, `models-${found.length}`))
        return permissionFlags({ fs: { read: ['tool-folders'], reason: '读取模型' } }, allowed({ toolFolders: found }), NO_NEEDS)
      }
      const host = await enforced(`readFileSync(${JSON.stringify(file)})`, flags)
      expect(await host.settled(10_000)).toEqual({ state: 'failed', reason: `插件「Test」没有声明的访问：读取 ${file}` })
    })

    it('starts a process denied what its flags allow by now again with them, which is no crash', async () => {
      const tool = join(outside, 'models')
      await mkdir(tool)
      await writeFile(join(tool, 'model.json'), '')
      const found: string[] = []
      const flags = () => permissionFlags({ fs: { read: ['tool-folders'], reason: '读取模型' } }, allowed({ toolFolders: found }), NO_NEEDS)
      const statuses: string[] = []
      const host = await enforced(`readFileSync(${JSON.stringify(join(tool, 'model.json'))})`, flags, {
        status: () => statuses.push(host.status().state),
      })
      // Found after the process started with its flags, as the library's scan finds other tools' folders.
      found.push(tool)
      await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
      expect(statuses).not.toContain('crashed')
      expect(statuses).not.toContain('failed')
    })
  })

  describe('renewing permissions', () => {
    /** Backend `b`: its check answers with the text of the file its prompt names; its generate waits for a GPU list. */
    const READER = `import { readFileSync } from 'node:fs'
export function activate(context) {
  context.backends.register({
    id: 'b',
    catalog: () => ({ ready: true, models: [], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }),
    onCatalog: () => () => {},
    check: async (request) => ({ ok: true, text: readFileSync(request.prompt, 'utf8') }),
    generate: async () => { await context.gpu.devices(); return { outputs: [] } },
  })
}`
    let tool: string
    const found: string[] = []
    beforeEach(async () => {
      tool = await mkdtemp(join(tmpdir(), 'picreation-tool-'))
      await writeFile(join(tool, 'model.json'), 'model')
      found.length = 0
    })
    afterEach(() => rm(tool, { recursive: true, force: true }))

    /** The host of READER under enforcement, active, reading the tool folders found, and the GPU lists it waits for. */
    async function reader(): Promise<{ host: PluginHost; waiting: ((devices: unknown[]) => void)[] }> {
      const waiting: ((devices: unknown[]) => void)[] = []
      const api: HostEvents['api'] = (_, method) =>
        method === 'gpu.devices' ? new Promise((resolve) => waiting.push(resolve)) : Promise.resolve()
      const flags = () => permissionFlags({ fs: { read: ['tool-folders'], reason: '读取模型' } }, allowed({ toolFolders: found }), NO_NEEDS)
      const host = await start(READER, events({ api }), { backends: ['b'] }, { mode: 'enforce', flags })
      await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
      return { host, waiting }
    }

    it('lets a call read a folder found after its process started, once the process is renewed', async () => {
      const { host } = await reader()
      found.push(tool)
      host.renew()
      expect(await host.invoke('backend:b', 'check', [{ prompt: join(tool, 'model.json') }, {}])).toEqual({ ok: true, text: 'model' })
      expect(host.status()).toEqual({ state: 'active' })
    })

    it('renews a process only once the call under way has ended, which it does as it would have', async () => {
      const { host, waiting } = await reader()
      const running = host.invoke('backend:b', 'generate', [{}, {}])
      await expect.poll(() => waiting.length, { timeout: 10_000 }).toBe(1)
      found.push(tool)
      host.renew()
      waiting[0]!([])
      await expect(running).resolves.toEqual({ outputs: [] })
      expect(await host.invoke('backend:b', 'check', [{ prompt: join(tool, 'model.json') }, {}])).toEqual({ ok: true, text: 'model' })
    })

    it('sends a call queued for a renewal once the new process, renewed again while it starts, is up', { timeout: 20_000 }, async () => {
      const later = await mkdtemp(join(tmpdir(), 'picreation-later-'))
      const file = join(later, 'model.json')
      await writeFile(file, '')
      // The first process reads nothing; the next is told to read a folder found only once it started, as when a
      // folder is imported just after a project opened.
      let asked = 0
      const api: HostEvents['api'] = async (_, method) => {
        if (method !== 'gpu.devices') return undefined
        if (++asked === 1) return []
        if (!found.includes(later)) found.push(later)
        return [file]
      }
      const source = `import { readFileSync } from 'node:fs'
export async function activate(context) {
  for (const file of await context.gpu.devices()) readFileSync(file)
  context.backends.register({
    id: 'b',
    catalog: () => ({ ready: true, models: [], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }),
    onCatalog: () => () => {},
    check: async (request) => ({ ok: true, text: readFileSync(request.prompt, 'utf8') }),
    generate: async () => ({ outputs: [] }),
  })
}`
      const flags = () => permissionFlags({ fs: { read: ['tool-folders'], reason: '读取模型' } }, allowed({ toolFolders: found }), NO_NEEDS)
      try {
        const host = await start(source, events({ api }), { backends: ['b'] }, { mode: 'enforce', flags })
        await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
        found.push(tool)
        host.renew()
        const queued = host.invoke('backend:b', 'check', [{ prompt: join(tool, 'model.json') }, {}])
        await expect(queued).resolves.toEqual({ ok: true, text: 'model' })
        expect(asked).toBe(3)
      } finally {
        await rm(later, { recursive: true, force: true })
      }
    })
  })

  describe('context.net', () => {
    const CONTENT = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz')
    const SHA256 = createHash('sha256').update(CONTENT).digest('hex')
    let server: Server
    let origin: string
    /** Set once the kernel let go of a `/slow` transfer. */
    let slowClosed = false
    beforeEach(async () => {
      slowClosed = false
      server = createServer((request, response) => {
        // No size: the file comes in one piece, as from a server that does not say.
        if (request.method === 'HEAD') return response.writeHead(405).end()
        if (request.url === '/file') return response.end(CONTENT)
        if (request.url === '/meta.json') return response.writeHead(200, { 'content-type': 'application/json' }).end('{"name":"fox"}')
        // Sends a first piece, then nothing until the kernel lets go.
        response.writeHead(200).write(CONTENT)
        response.on('close', () => (slowClosed = true))
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    })
    afterEach(async () => {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    })

    /** The kernel's Net service and facade for plugin `test.c`, which declares this machine, with its data in `<dir>/plugins/test.c`. */
    function kernel(proxy = '') {
      const net = new Net({
        rules: async () => ({ upstreams: [], mirrors: [], problems: [] }),
        settings: () => ({ ...DEFAULT_NET, proxy }),
        error: () => {},
      })
      const services: Partial<PluginApiServices> = {
        dataDir: dir,
        library: { dir: join(dir, 'models'), unreachable: async () => undefined } as unknown as ModelLibrary,
        net,
        tell: (_, topic, payload) => host?.event(topic, payload),
      }
      const api = pluginApi(services as PluginApiServices)
      const caller = { id: 'test.c', actor: 'plugin:test.c' as const, dir, capabilities: { net: { hosts: ['loopback'], reason: '下载' } } }
      return { net, api: (async (_, method, args) => api.call(caller, method, args)) satisfies HostEvents['api'] }
    }

    /** Runs `body` in the activate of a plugin whose data folder is `<dir>/plugins/test.c`, and gives what it logged. */
    async function logged(body: string, api: HostEvents['api'] = kernel().api): Promise<string[]> {
      const said: string[] = []
      const source = `export async function activate(context) { const origin = ${JSON.stringify(origin)}; ${body} }`
      await start(source, events({ api, log: (from, _, line) => from === 'test.c' && said.push(line) }), {
        dataDir: join(dir, 'plugins', 'test.c'),
      })
      await expect.poll(() => host?.status().state, { timeout: 10_000 }).toBe('active')
      return said
    }

    it('downloads into its data folder through the kernel, telling onProgress how far it got', async () => {
      const said = await logged(`
  const seen = []
  await context.net.download(origin + '/file', context.dataDir + '/a.bin', { sha256: ${JSON.stringify(SHA256)}, onProgress: (bytes) => seen.push(bytes) })
  context.log(seen.join(','))`)
      expect(said).toEqual([String(CONTENT.length)])
      expect(await readFile(join(dir, 'plugins', 'test.c', 'a.bin'))).toEqual(CONTENT)
    })

    it('stops the kernel’s transfer when the plugin aborts its signal, and keeps the part file to resume', async () => {
      const said = await logged(`
  const abort = new AbortController()
  await context.net.download(origin + '/slow', context.dataDir + '/b.bin', { signal: abort.signal, onProgress: () => abort.abort(new Error('called off')) })
    .catch((error) => context.log(error.message))`)
      expect(said).toEqual(['called off'])
      await expect.poll(() => slowClosed, { timeout: 10_000 }).toBe(true)
      expect((await stat(join(dir, 'plugins', 'test.c', 'b.bin.part'))).size).toBe(CONTENT.length)
      await expect(stat(join(dir, 'plugins', 'test.c', 'b.bin'))).rejects.toThrow()
    })

    it('ends only that download with what its onProgress threw, stopping the kernel’s transfer', async () => {
      const said = await logged(`
  await context.net.download(origin + '/slow', context.dataDir + '/c.bin', { onProgress: () => { throw new Error('listener broke') } })
    .catch((error) => context.log(error.message))`)
      expect(said).toEqual(['listener broke'])
      await expect.poll(() => slowClosed, { timeout: 10_000 }).toBe(true)
    })

    it('answers fetch with the status, headers and body, readable as text and JSON', async () => {
      const said = await logged(`
  const answer = await context.net.fetch(origin + '/meta.json')
  context.log([answer.status, answer.headers['content-type'], answer.text(), answer.json().name].join(' '))`)
      expect(said).toEqual(['200 application/json {"name":"fox"} fox'])
    })

    it('gives the plugin the variables the kernel’s env gives for the upstreams it names', async () => {
      const { net, api } = kernel('http://127.0.0.1:7890')
      const said = await logged(`context.log(JSON.stringify(await context.net.env(['huggingface'])))`, api)
      expect(JSON.parse(said[0]!)).toEqual(await net.env(['huggingface']))
      expect(JSON.parse(said[0]!)).toMatchObject({ HTTPS_PROXY: 'http://127.0.0.1:7890' })
    })
  })

  describe('a plugin process does not inherit kernel secrets', () => {
    const SET = {
      PICREATION_TOKEN: 'kernel-token',
      OPENAI_API_KEY: 'sk-kernel',
      MOSS_SERVER: '/opt/moss-server',
      NODE_OPTIONS: '--no-deprecation',
      LANG: 'zh_CN.UTF-8',
      LC_ALL: 'zh_CN.UTF-8',
      XDG_CACHE_HOME: '/tmp/cache',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      CUDA_VISIBLE_DEVICES: '1',
      LD_LIBRARY_PATH: '/opt/lib',
      SSL_CERT_FILE: '/etc/ssl/corp.pem',
      USERNAME: 'someone',
    }
    let saved: Record<string, string | undefined>
    beforeEach(() => {
      saved = Object.fromEntries(Object.keys(SET).map((name) => [name, process.env[name]]))
      Object.assign(process.env, SET)
    })
    afterEach(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    })

    // MOSS_SERVER is for a plugin that declares it, not every plugin.
    it.each([
      ['PICREATION_TOKEN', false],
      ['OPENAI_API_KEY', false],
      ['MOSS_SERVER', false],
      ['NODE_OPTIONS', false],
      ['LANG', true],
      ['LC_ALL', true],
      ['XDG_CACHE_HOME', true],
      ['HTTPS_PROXY', true],
      ['CUDA_VISIBLE_DEVICES', true],
      ['LD_LIBRARY_PATH', true],
      ['SSL_CERT_FILE', true],
      ['USERNAME', true],
    ] as const)('%s reaches it: %s', async (name, passed) => {
      expect((await seen())[name]).toBe(passed ? SET[name] : undefined)
    })

    // Declared under capabilities.env, a variable reaches the plugin, in any case; the kernel's token never does.
    it.each([
      ['MOSS_SERVER', true],
      ['moss_server', true],
      ['PICREATION_TOKEN', false],
    ] as const)('declared as %s, it reaches the plugin: %s', async (declared, passed) => {
      const env = await seen([declared])
      expect(env[declared.toUpperCase()]).toBe(passed ? SET[declared.toUpperCase() as keyof typeof SET] : undefined)
    })

    /** The environment a plugin whose manifest declares `env` sees in its process. */
    async function seen(env: string[] = []): Promise<Record<string, string>> {
      let logged: Record<string, string> | undefined
      const source = 'export function activate(context) { context.log(JSON.stringify(process.env)) }'
      await start(source, events({ log: (source, _, line) => source === 'test.c' && (logged = JSON.parse(line)) }), { env })
      await expect.poll(() => logged, { timeout: 10_000 }).toBeDefined()
      return logged!
    }
  })
})
