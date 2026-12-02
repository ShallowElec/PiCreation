import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { access, cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import type { Capabilities, GenerateRequest } from '@picreation/plugin-api'
import { APP_MANIFEST } from './appManifest'
import { Backends, type BackendCalls, type Call } from './backend'
import { codec } from './codec'
import { Components } from './components'
import { Contributions } from './contributions'
import { Downloads } from './downloads'
import { EditSteps } from './editSteps'
import { Logs } from './logs'
import { Net } from './net/service'
import { ModelLibrary } from './modelLibrary'
import { PluginCatalog, type CatalogEntry } from './pluginCatalog'
import { PluginManager, type PluginManagerOptions } from './pluginManager'
import { PrefsStore } from './prefs'
import { ProcessSupervisor, READY_TIMEOUT_MS } from './processes'
import { RequestFolders } from './requestFolders'
import type { SecretStore, Secrets } from './secrets'
import type { PluginEvent, Plugins } from './shared/api'
import { DEFAULT_NET } from './shared/prefs'
import { Workspace } from './workspace'

let dir: string
let plugins: PluginManager | undefined
let requests: RequestFolders
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-plugins-'))
  requests = await RequestFolders.create()
})
afterEach(async () => {
  vi.useRealTimers()
  await plugins?.stop()
  plugins = undefined
  await rm(dir, { recursive: true, force: true })
  await requests.close()
})

const CATALOG = '({ ready: true, models: [], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] })'

/** Backend `a`'s check makes its process exit; its generate answers with the credentials it was given, and it has no resume. */
const CRASHES_ON_CHECK = `export function activate(context) {
  context.backends.register({
    id: 'a',
    catalog: () => ${CATALOG},
    onCatalog: () => {},
    check: () => process.exit(3),
    generate: async (request, job) => ({ generated: job.credentials }),
  })
}`

/**
 * Backend `b`'s check tells its process id, first waiting for the model library to change when the request asks it
 * to; its generate and its library's use finish once the model library changes, and its resume answers with the state
 * and credentials it was given.
 */
const WAITS_FOR_MODELS = `export function activate(context) {
  const changed = (value) => new Promise((resolve) => context.models.onChange(() => resolve(value)))
  context.backends.register({
    id: 'b',
    catalog: () => ${CATALOG},
    onCatalog: () => {},
    check: (request) => (request.wait ? changed({ ok: true, pid: process.pid }) : { ok: true, pid: process.pid }),
    generate: () => changed({ pid: process.pid }),
    resume: async (request, state, job) => ({ resumed: state, credentials: job.credentials }),
    library: {
      state: () => ({ items: [] }),
      onChange: () => () => {},
      download: () => {},
      cancel: () => {},
      remove: async () => {},
      use: () => changed(),
      refresh: async () => {},
    },
  })
}`

const BACKENDS: Record<string, string> = { a: CRASHES_ON_CHECK, b: WAITS_FOR_MODELS }

/** Answers `read` with the text of the file it names; plugin `test.picks` declares a `folders` setting `workflows`. */
const PICKS = `import { readFileSync } from 'node:fs'
export function activate(context) {
  context.handle('read', (path) => readFileSync(path, 'utf8'))
}`

/** PICKS, which asks for the GPUs as it activates, so a test can act while the process starts. */
const HOLDS = `import { readFileSync } from 'node:fs'
export async function activate(context) {
  await context.gpu.devices()
  context.handle('read', (path) => readFileSync(path, 'utf8'))
}`

/**
 * Handles `add`, `send`, `burst` and `flood` for the page, and handled `gone` only until it stopped. `send(kind, topic)`
 * emits `topic` with a payload of `kind`: `fits` is a string of exactly 256 KB as JSON, `over` one byte more, `deep`
 * an array nested 2,000 deep. `flood` emits topics t0 to t5, each with the `fits` payload.
 */
const UI = `const deep = () => { let v = []; for (let i = 0; i < 2000; i++) v = [v]; return v }
const PAYLOADS = { fits: 'x'.repeat(${256 * 1024 - 2}), over: 'x'.repeat(${256 * 1024 - 1}), map: new Map([[1, 2]]), none: undefined, deep: deep() }
export function activate(context) {
  context.handle('add', (a, b) => a + b)
  context.handle('gone', () => 'still here')()
  context.handle('map', () => new Map())
  context.handle('send', (kind, topic = 't') => context.events.emit(topic, PAYLOADS[kind]))
  context.handle('burst', () => {
    for (let i = 0; i < 100; i++) context.events.emit('a', i)
    context.events.emit('b', 'last')
  })
  context.handle('flood', () => {
    for (let i = 0; i < 6; i++) context.events.emit('t' + i, PAYLOADS.fits)
  })
}`

/**
 * `start` runs a program that waits forever, through context.process, and answers where it stands once it is up;
 * `replace` lets it go and starts another the same way; `crash` exits.
 */
const PROC = `let program
export function activate(context) {
  const start = async () => {
    program = context.process.supervise({ name: 'idle', command: process.execPath, args: ['-e', 'setInterval(() => {}, 1 << 30)'] })
    await program.ready()
    return program.state()
  }
  context.handle('start', start)
  context.handle('replace', async () => {
    await program.dispose()
    return start()
  })
  context.handle('crash', () => process.exit(3))
}`

/**
 * A manager over a plugin `test.<name>` with each of `sources` as its host code, where `a` and `b` declare backends of
 * those names and `proc` the process capability, in a `--plugins` folder unless `options` say otherwise; resolves once
 * all are active.
 */
async function start(
  sources = BACKENDS,
  options: Partial<PluginManagerOptions> = {},
): Promise<{
  plugins: PluginManager
  calls: BackendCalls
  logs: Logs
  events: PluginEvent[]
  catalog: PluginCatalog
  components: Components
}> {
  for (const [name, source] of Object.entries(sources)) {
    await mkdir(join(dir, 'plugins', name), { recursive: true })
    const manifest = {
      schemaVersion: 2,
      id: `test.${name}`,
      version: '1.0.0',
      name: `test.${name}`,
      engines: { '@picreation/plugin-api': '^0.6.0' },
      host: 'host.mjs',
      contributes:
        name in BACKENDS
          ? { backends: [{ id: name, name }] }
          : name === 'keys'
            ? { credentials: { apiKey: { type: 'secret', title: 'API 密钥' } } }
            : name === 'sox'
              ? { components: [{ id: 'sox', name: 'SoX', purpose: '转换音频格式。' }] }
              : name === 'picks'
                ? { settings: { workflows: { type: 'folders', title: '工作流文件夹' } } }
                : {},
      ...(name === 'proc' ? { capabilities: { process: { reason: '运行测试程序' } } } : {}),
    }
    await writeFile(join(dir, 'plugins', name, 'manifest.json'), JSON.stringify(manifest))
    await writeFile(join(dir, 'plugins', name, 'host.mjs'), source)
  }
  const data = join(dir, 'data')
  const prefs = new PrefsStore(new Workspace(join(dir, 'projects'), join(data, 'prefs.json')))
  const backends = new Backends(
    'b',
    () => [],
    () => ({ fields: [], values: {} }),
    () => {},
    requests,
  )
  const attach = vi.spyOn(backends, 'attach')
  const logs = new Logs(() => {})
  const events: PluginEvent[] = []
  const contributions = new Contributions(APP_MANIFEST, () => {})
  const net = new Net({ rules: async () => ({ upstreams: [], mirrors: [], problems: [] }), settings: () => DEFAULT_NET, error: () => {} })
  const components = new Components(join(data, 'components'), net, () => {}, {
    declared: () => contributions.list('components', { enabled: true }),
    settled: async (plugin) => plugins?.settled(plugin),
  })
  const catalog = new PluginCatalog({
    file: join(data, 'catalog.json'),
    source: join(dir, 'published', 'catalog.json'),
    publicKey: CATALOG_KEY.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    net,
    log: (level, message) => logs.add('kernel', level, message),
    changed: () => void plugins?.load(),
  })
  plugins = new PluginManager({
    dataDir: data,
    pluginDirs: [join(dir, 'plugins')],
    project: () => join(dir, 'projects', 'p'),
    requests,
    vault: { load: async () => ({}), save: async () => {} },
    prefs,
    logs,
    components,
    gpu: { devices: async () => [] },
    arbiter: { acquire: async () => ({ release: () => {} }), holding: () => {}, exited: () => {} },
    backends,
    library: new ModelLibrary(
      join(data, 'library.json'),
      join(data, 'models'),
      () => {},
      () => {},
      contributions,
    ),
    queue: new Downloads(join(data, 'downloads.json'), { changed: () => {}, finished: async () => {}, error: () => {} }, net),
    contributions,
    steps: new EditSteps({
      contributions,
      invoke: () => Promise.reject(new Error('not used')),
      backends,
      codec,
      assetPath: () => null,
      requests,
    }),
    processes: new ProcessSupervisor({
      log: (source, level, message) => logs.add(source, level, message),
      net,
      components,
      changed: () => {},
    }),
    envs: {
      settled: async () => {},
      info: () => undefined,
      python: () => null,
      install: async () => {},
      derive: async () => ({ added: [] }),
      uninstalled: async () => {},
    },
    network: net,
    net: () => DEFAULT_NET,
    ask: async () => ({ action: 'unavailable' }),
    execute: () => {
      throw new Error('no plugin here edits a document')
    },
    read: () => {
      throw new Error('no plugin here reads the document')
    },
    effectOf: () => undefined,
    agentTools: { execute: () => undefined },
    changed: () => {},
    event: (event) => events.push(event),
    catalog,
    ...options,
  })
  await plugins.load()
  const active = Object.fromEntries(Object.keys(sources).map((name) => [`test.${name}`, 'active']))
  await expect.poll(() => states(), { timeout: 10_000 }).toEqual(active)
  return { plugins, calls: attach.mock.lastCall![1], logs, events, catalog, components }
}

const CATALOG_KEY = generateKeyPairSync('ed25519')
/** Catalogs published so far, so that each is made after the one before. */
let published = 0

/**
 * Packs each plugin folder of `folders` beside a catalog, signed with CATALOG_KEY, that lists it as `edit` changes its
 * entry and blocks `blocked`.
 */
async function publish(folders: string[], { blocked = [] as unknown[], edit = (entry: CatalogEntry) => entry } = {}): Promise<void> {
  const out = join(dir, 'published')
  await mkdir(out, { recursive: true })
  const plugins: CatalogEntry[] = []
  for (const folder of folders) {
    const manifest = JSON.parse(await readFile(join(folder, 'manifest.json'), 'utf8')) as CatalogEntry
    const name = `${manifest.id}-${manifest.version}.tar.gz`
    execFileSync('tar', ['-czf', join(out, name), '-C', folder, '.'])
    const bytes = await readFile(join(out, name))
    const { id, version, capabilities } = manifest
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    plugins.push(edit({ id, name: manifest.name, version, capabilities, size: bytes.length, sha256, url: name }))
  }
  const generated = new Date(Date.UTC(2026, 0, 1) + ++published * 1000).toISOString()
  const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, generated, plugins, blocked }))
  await writeFile(join(out, 'catalog.json.sig'), sign(null, bytes, CATALOG_KEY.privateKey).toString('base64'))
  await writeFile(join(out, 'catalog.json'), bytes)
}

function states(): Record<string, string> {
  return Object.fromEntries((plugins?.info().plugins ?? []).map((p) => [p.id, p.state]))
}

const REQUEST = {} as GenerateRequest
const pidOf = async (calls: BackendCalls) => ((await calls.check('b', REQUEST, {})) as unknown as { pid: number }).pid

describe('PluginManager', () => {
  it('turning one plugin off keeps another plugin’s process, and the call it is running', async () => {
    const { plugins, calls } = await start()
    const pid = await pidOf(calls)
    const call: Call = { credentials: {}, signal: new AbortController().signal, progress: () => {}, submitted: () => {} }
    const running = calls.generate('b', REQUEST, call)
    await plugins.enable('test.a', false)
    expect(states()).toEqual({ 'test.a': 'off', 'test.b': 'active' })
    plugins.models(join(dir, 'models'), [])
    expect(await running).toEqual({ pid })
    expect(await pidOf(calls)).toBe(pid)
  })

  it.each<[string, number, (calls: BackendCalls) => Promise<unknown>, (pid: number) => unknown]>([
    [
      'generate',
      60 * 60_000,
      (calls) =>
        calls.generate('b', REQUEST, { credentials: {}, signal: new AbortController().signal, progress: () => {}, submitted: () => {} }),
      (pid) => ({ pid }),
    ],
    ['library use', 60 * 60_000, (calls) => calls.libraryCall('b', 'use', ['engine']), () => undefined],
    [
      'check',
      READY_TIMEOUT_MS,
      (calls) => calls.check('b', { wait: true } as unknown as GenerateRequest, {}),
      (pid) => ({ ok: true, pid }),
    ],
  ])('a %s call, which may run or start an engine, is still answered after %i ms', async (_, ms, make, answer) => {
    const { plugins, calls } = await start()
    const pid = await pidOf(calls)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const running = make(calls)
    vi.advanceTimersByTime(ms)
    plugins.models(join(dir, 'models'), [])
    expect(await running).toEqual(answer(pid))
  })

  it.each([
    ['b', 'resume with that state', { resumed: { id: 'j1' }, credentials: { key: 'k' } }],
    ['a', 'generate, since it has no resume', { generated: { key: 'k' } }],
  ])('a generate call with the state of a job handed over reaches backend %s’s %s', async (backend, _, made) => {
    const { calls } = await start()
    const call: Call = {
      credentials: { key: 'k' },
      signal: new AbortController().signal,
      progress: () => {},
      submitted: () => {},
      state: { id: 'j1' },
    }
    expect(await calls.generate(backend, REQUEST, call)).toEqual(made)
  })

  it('a crash restarts only that plugin, after a backoff', async () => {
    const { calls } = await start()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const pid = await pidOf(calls)
    await expect(calls.check('a', REQUEST, {})).rejects.toThrow('插件进程意外退出，正在重启')
    expect(states()).toEqual({ 'test.a': 'crashed', 'test.b': 'active' })
    expect(plugins?.info().plugins.find((p) => p.id === 'test.a')?.restartIn).toBe(1_000)
    vi.advanceTimersByTime(1_000)
    await expect.poll(() => states(), { timeout: 10_000 }).toEqual({ 'test.a': 'active', 'test.b': 'active' })
    expect(await pidOf(calls)).toBe(pid)
  })

  /** Starts plugin `test.proc`'s program, and answers its pid. */
  async function program(): Promise<number> {
    const { plugins } = await start({ proc: PROC })
    expect(await plugins.pluginCall('test.proc', 'start', [])).toBe('ready')
    const [started] = plugins.info().plugins.find((p) => p.id === 'test.proc')!.processes
    expect(started).toMatchObject({ name: 'idle', state: 'ready' })
    return started!.pid!
  }
  const alive = (pid: number) => {
    try {
      return process.kill(pid, 0)
    } catch {
      // ESRCH: no such process, which is the answer.
      return false
    }
  }

  it('turning a plugin off stops the programs it runs', async () => {
    const pid = await program()
    await plugins!.enable('test.proc', false)
    expect(alive(pid)).toBe(false)
  })

  it('a program the plugin replaced is listed no more', async () => {
    const pid = await program()
    expect(await plugins!.pluginCall('test.proc', 'replace', [])).toBe('ready')
    const listed = plugins!.info().plugins.find((p) => p.id === 'test.proc')!.processes
    expect(listed).toEqual([expect.objectContaining({ name: 'idle', state: 'ready' })])
    expect(listed[0]!.pid).not.toBe(pid)
    expect(alive(pid)).toBe(false)
  })

  it('a plugin’s programs stop when its process crashes', async () => {
    const pid = await program()
    await expect(plugins!.pluginCall('test.proc', 'crash', [])).rejects.toThrow('插件进程意外退出')
    await expect.poll(() => alive(pid), { timeout: 10_000 }).toBe(false)
  })

  it('a plugin’s component is listed with its owner, installs through its process, and is gone once it is off', async () => {
    // Its download is an empty file in its data folder, there once installed.
    const SOX = `import { access, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
export function activate(context) {
  const path = join(context.dataDir, 'sox')
  context.components.provide('sox', {
    system: async () => null,
    ours: () => access(path).then(() => ({ path, version: '7.1' }), () => null),
    install: async ({ progress }) => {
      progress(0, 1)
      await writeFile(path, '')
    },
    remove: async () => {},
  })
}`
    const { plugins, components } = await start({ sox: SOX })
    await expect.poll(() => components.list().at(-1)).toMatchObject({ id: 'sox', owner: 'test.sox', state: 'missing' })
    const path = join(dir, 'data', 'plugins', 'test.sox', 'sox')
    expect(await components.need('sox')).toBe(path)
    expect(components.list().at(-1)).toMatchObject({ state: 'installed', path })
    await plugins.enable('test.sox', false)
    expect(components.list().map((c) => c.id)).not.toContain('sox')
    await expect(components.need('sox')).rejects.toThrow('缺少提供组件「sox」的插件')
  })

  it('a plugin credential and an agent login saved at once both stay in the vault', async () => {
    const saved: Secrets[] = []
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    // The first save waits, so the second is asked for while it is under way.
    const vault: SecretStore = { load: async () => ({}), save: async (secrets) => void saved.push(await held.then(() => secrets)) }
    const { plugins } = await start({ keys: 'export function activate() {}' }, { vault })
    const both = Promise.all([
      plugins.saveCredential('test.keys', 'apiKey', 'sk-plugin'),
      plugins.agentSecrets().set('picreation.agent.credentials', { anthropic: '{"type":"api_key"}' }),
    ])
    release()
    await both
    expect(saved.at(-1)).toEqual({
      'test.keys': { apiKey: 'sk-plugin' },
      'picreation.agent.credentials': { anthropic: '{"type":"api_key"}' },
    })
  })

  it.each([
    ['the last four characters of a long key', 'sk-0123456789abcd', 'abcd'],
    ['nothing of a key so short that four characters would give much of it away', 'sk-12345', null],
  ])('a saved secret’s hint is %s', async (_, key, hint) => {
    const { plugins } = await start({ keys: 'export function activate() {}' })
    await plugins.saveCredential('test.keys', 'apiKey', key)
    expect(plugins.credentialHint('test.keys', 'apiKey')).toBe(hint)
  })

  it.each([
    ['the built-in agent’s login', 'picreation.agent.credentials', 'anthropic'],
    ['a key the plugin does not declare', 'test.keys', 'other'],
    ['a name an object inherits', '__proto__', '__proto__'],
  ])('no hint is given of %s', async (_, plugin, key) => {
    const stored: Secrets = {
      'test.keys': { other: 'sk-other-0123456789' },
      'picreation.agent.credentials': { anthropic: 'sk-ant-0123456789abcd' },
    }
    const vault: SecretStore = { load: async () => stored, save: async () => {} }
    const { plugins } = await start({ keys: 'export function activate() {}' }, { vault })
    await plugins.loadSecrets()
    expect(plugins.credentialHint(plugin, key)).toBeNull()
  })

  it('a plugin in a folder whose name only starts with the built-in folder’s is not built in', async () => {
    const { plugins } = await start({ b: WAITS_FOR_MODELS }, { builtIn: join(dir, 'plug') })
    expect(plugins.info().plugins).toMatchObject([{ id: 'test.b', builtIn: false }])
  })

  it('removing a plugin from a development folder is refused and leaves its folder', async () => {
    const { plugins } = await start({ b: WAITS_FOR_MODELS })
    await expect(plugins.remove('test.b')).rejects.toMatchObject({ code: 'refused', message: '开发文件夹中的插件无法卸载，可将其停用' })
    await expect(access(join(dir, 'plugins', 'b', 'manifest.json'))).resolves.toBeUndefined()
  })

  describe('the page’s calls and events', () => {
    it('pluginCall answers what the plugin’s handler returns', async () => {
      const { plugins } = await start({ ui: UI })
      expect(await plugins.pluginCall('test.ui', 'add', [2, 3])).toBe(5)
    })

    it.each(['nope', 'gone'])('pluginCall of %s, which the plugin does not handle, is refused', async (method) => {
      const { plugins } = await start({ ui: UI })
      await expect(plugins.pluginCall('test.ui', method, [])).rejects.toThrow(`插件「test.ui」没有提供 ${method}`)
    })

    it('pluginCall of a plugin that is off is refused', async () => {
      const { plugins } = await start({ ui: UI })
      await plugins.enable('test.ui', false)
      await expect(plugins.pluginCall('test.ui', 'add', [2, 3])).rejects.toThrow('插件「test.ui」已停用')
    })

    it('pluginCall fails when the handler returns what is not JSON', async () => {
      const { plugins } = await start({ ui: UI })
      await expect(plugins.pluginCall('test.ui', 'map', [])).rejects.toThrow('插件「test.ui」的 map 返回的不是 JSON')
    })

    const errors = (add: MockInstance<Logs['add']>) =>
      add.mock.calls.filter(([source, level]) => source === 'test.ui' && level === 'error').map(([, , line]) => line)

    it.each([
      ['fits', ['t'], []],
      ['over', [], ['event t dropped: its payload is 257 KB as JSON, over the 256 KB limit']],
      ['map', [], ['event t dropped: its payload is not JSON']],
      ['none', [], ['event t dropped: its payload is not JSON']],
      ['deep', [], ['event t dropped: its payload is not JSON']],
    ])('an event whose payload is %s reaches the pages only when it is JSON of at most 256 KB', async (kind, heard, logged) => {
      const { plugins, logs, events } = await start({ ui: UI })
      const add = vi.spyOn(logs, 'add')
      await plugins.pluginCall('test.ui', 'send', [kind])
      expect(events.map((e) => e.topic)).toEqual(heard)
      expect(errors(add)).toEqual(logged)
    })

    it.each([
      ['empty', '', 'event  dropped: it has no topic'],
      ['129 characters long', 'x'.repeat(129), `event ${'x'.repeat(128)} dropped: its topic is longer than 128 characters`],
    ])('an event whose topic is %s is dropped and logged', async (_, topic, logged) => {
      const { plugins, logs, events } = await start({ ui: UI })
      const add = vi.spyOn(logs, 'add')
      await plugins.pluginCall('test.ui', 'send', ['fits', topic])
      expect(events).toEqual([])
      expect(errors(add)).toEqual([logged])
    })

    it('an event that would take one plugin’s waiting events past 1 MB is dropped and logged', async () => {
      const { plugins, logs, events } = await start({ ui: UI })
      const add = vi.spyOn(logs, 'add')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
      await plugins.pluginCall('test.ui', 'flood', [])
      vi.advanceTimersByTime(1_000)
      expect(events.map((e) => e.topic)).toEqual(['t0', 't1', 't2', 't3'])
      const over = 'its events waiting would come to 1025 KB, over the 1024 KB limit'
      expect(errors(add)).toEqual([`event t4 dropped: ${over}`, `event t5 dropped: ${over}`])
    })

    it('events waiting when their plugin is turned off never reach the pages', async () => {
      const { plugins, events } = await start({ ui: UI })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
      await plugins.pluginCall('test.ui', 'burst', [])
      await plugins.enable('test.ui', false)
      vi.advanceTimersByTime(1_000)
      expect(events.map((e) => [e.topic, e.payload])).toEqual([['a', 0]])
    })

    it('a burst reaches the pages one event per 50 ms, each topic with its newest payload', async () => {
      const { plugins, events } = await start({ ui: UI })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
      await plugins.pluginCall('test.ui', 'burst', [])
      const heard = () => events.map(({ plugin, topic, payload }) => [plugin, topic, payload])
      expect(heard()).toEqual([['test.ui', 'a', 0]])
      vi.advanceTimersByTime(49)
      expect(heard()).toHaveLength(1)
      vi.advanceTimersByTime(1)
      expect(heard()).toEqual([
        ['test.ui', 'a', 0],
        ['test.ui', 'a', 99],
      ])
      vi.advanceTimersByTime(1_000)
      expect(heard()).toEqual([
        ['test.ui', 'a', 0],
        ['test.ui', 'a', 99],
        ['test.ui', 'b', 'last'],
      ])
    })
  })

  it('saving a plugin’s setting tells the pages its new value', async () => {
    const told: Plugins[] = []
    const { plugins } = await start({ picks: PICKS }, { changed: (info) => told.push(info) })
    await plugins.saveSetting('test.picks', 'workflows', [join(dir, 'flows')])
    const picks = told.at(-1)?.plugins.find((p) => p.id === 'test.picks')
    expect(picks?.settings).toMatchObject([{ key: 'workflows', value: [join(dir, 'flows')] }])
  })

  describe('paths picked in a plugin’s own settings, under enforce', () => {
    /** Folders `a` and `b` outside every folder the plugin is given, each with a workflow file, and the manager. */
    async function picking(sources = { picks: PICKS }, options: Partial<PluginManagerOptions> = {}) {
      const outside = join(dir, 'outside')
      for (const name of ['a', 'b']) {
        await mkdir(join(outside, name), { recursive: true })
        await writeFile(join(outside, name, 'w.json'), name)
      }
      const started = await start(sources, { permissions: 'enforce', ...options })
      /** Picks `folders` as the person does, and waits for the process to start with them. */
      const pick = async (...folders: string[]) => {
        await started.plugins.saveSetting('test.picks', 'workflows', folders)
        await started.plugins.settled('test.picks')
      }
      const read = (path: string) => started.plugins.pluginCall('test.picks', 'read', [path])
      return { ...started, pick, read, a: join(outside, 'a'), b: join(outside, 'b') }
    }

    it('lets the plugin read a file in a folder picked in its settings', async () => {
      const { pick, read, a } = await picking()
      await pick(a)
      expect(await read(join(a, 'w.json'))).toBe('a')
    })

    it('still denies the plugin a folder beside the one picked', async () => {
      const { pick, read, a, b } = await picking()
      await pick(a)
      await read(join(a, 'w.json'))
      await expect(read(join(b, 'w.json'))).rejects.toThrow(`没有声明的访问：读取 ${join(b, 'w.json')}`)
      expect(states()['test.picks']).toBe('failed')
    })

    it('takes the old folder away and grants the new one once the setting changes', async () => {
      const { pick, read, a, b } = await picking()
      await pick(a)
      await read(join(a, 'w.json'))
      await pick(b)
      expect(await read(join(b, 'w.json'))).toBe('b')
      await expect(read(join(a, 'w.json'))).rejects.toThrow(`没有声明的访问：读取 ${join(a, 'w.json')}`)
    })

    it('takes away a folder removed while the process restarts for the removal before it', { timeout: 20_000 }, async () => {
      let starts = 0
      /** Runs as the next process activates, inside the restart that started it. */
      let during: (() => Promise<void>) | undefined
      const devices = async () => {
        starts++
        const run = during
        during = undefined
        await run?.()
        return []
      }
      const { pick, read, a, b, plugins } = await picking({ picks: HOLDS }, { gpu: { devices } })
      await pick(a, b)
      during = () => plugins.saveSetting('test.picks', 'workflows', [])
      await plugins.saveSetting('test.picks', 'workflows', [b])
      // Started at load, with a and b, with b, and with neither.
      await expect.poll(() => starts, { timeout: 10_000 }).toBe(4)
      await plugins.settled('test.picks')
      await expect(read(join(b, 'w.json'))).rejects.toThrow(`没有声明的访问：读取 ${join(b, 'w.json')}`)
    })

    it.each([
      ['inside the kernel’s data folder', () => join(dir, 'data', 'picked'), '内核的数据文件夹'],
      ['of another plugin’s calls', () => requests.of('test.other'), '插件调用的文件夹'],
    ])('does not grant a picked folder %s, and logs why', async (_, folder, why) => {
      const { pick, read, logs } = await picking()
      const add = vi.spyOn(logs, 'add')
      await mkdir(folder(), { recursive: true })
      await writeFile(join(folder(), 'w.json'), '')
      await pick(folder())
      await expect(read(join(folder(), 'w.json'))).rejects.toThrow('没有声明的访问')
      expect(add).toHaveBeenCalledWith('kernel', 'warn', `不让插件「test.picks」读取设置「工作流文件夹」中的 ${folder()}：它与${why}重叠`)
    })

    it('keeps the ComfyUI plugin running while it reads the workflow folder picked for it', { timeout: 20_000 }, async () => {
      const workflows = join(dir, 'workflows')
      await mkdir(workflows)
      // A workflow saved in ComfyUI's editor format, which the plugin reads, then logs as not in API format.
      const file = join(workflows, 'edited.json')
      await writeFile(file, JSON.stringify({ nodes: [], links: [] }))
      // Nothing listens at the address, so the plugin reads the folder without reaching a ComfyUI on this machine.
      const vault = { load: async () => ({ 'picreation.comfyui': { url: 'http://127.0.0.1:9' } }), save: async () => {} }
      const { plugins, logs } = await start({}, { permissions: 'enforce', vault })
      await plugins.loadSecrets()
      await mkdir(join(dir, 'plugins'))
      await symlink(fileURLToPath(new URL('../../../plugins/backend-comfyui', import.meta.url)), join(dir, 'plugins', 'comfyui'))
      await plugins.load()
      await expect.poll(() => states()['picreation.comfyui'], { timeout: 10_000 }).toBe('active')
      const add = vi.spyOn(logs, 'add')
      await plugins.saveSetting('picreation.comfyui', 'workflows', [workflows])
      const skipped = () =>
        add.mock.calls.some(([source, , line]) => source === 'picreation.comfyui' && line.startsWith(`skipped workflow ${file}:`))
      await expect.poll(skipped, { timeout: 10_000 }).toBe(true)
      expect(states()['picreation.comfyui']).toBe('active')
    })
  })

  describe('consent', () => {
    /** Answers `ping`, and runs page code that does nothing. */
    const PINGS = `export function activate(context) { context.handle('ping', () => 'pong') }`
    const NET = { net: { hosts: ['api.example.com'], reason: '调用接口' } }
    const WIDER = { ...NET, process: { reason: '运行程序' } }

    /**
     * A folder of version `version` of plugin `acme.tool`, declaring `capabilities` and a page module, and with host
     * code unless `host` is false; returns its path.
     */
    async function source(version: string, capabilities: Capabilities, host = true): Promise<string> {
      const at = join(dir, 'src', version)
      await mkdir(join(at, 'ui'), { recursive: true })
      const manifest = {
        schemaVersion: 2,
        id: 'acme.tool',
        version,
        name: '工具',
        engines: { '@picreation/plugin-api': '^0.6.0' },
        ...(host ? { host: 'host.mjs' } : {}),
        ui: 'ui/index.js',
        capabilities: { ...capabilities, ui: { reason: '显示面板' } },
      }
      await writeFile(join(at, 'manifest.json'), JSON.stringify(manifest))
      await writeFile(join(at, 'host.mjs'), PINGS)
      await writeFile(join(at, 'ui', 'index.js'), 'export const Panel = () => null\n')
      return at
    }

    const stateOf = () => states()['acme.tool']

    it('an unconsented plugin is not started, and starts once consented', async () => {
      const { plugins } = await start({}, { allowUnlisted: true })
      await plugins.install(await source('1.0.0', NET))
      expect(stateOf()).toBe('needs-consent')
      await expect(plugins.pluginCall('acme.tool', 'ping', [])).rejects.toMatchObject({ code: 'refused' })
      expect(await plugins.pluginFile('acme.tool', 'index.js')).toBeNull()
      expect(plugins.pending('acme.tool').capabilities.map((l) => l.key)).toEqual(['net', 'ui'])
      await plugins.consent('acme.tool')
      await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
      expect(await plugins.pluginCall('acme.tool', 'ping', [])).toBe('pong')
    })

    /** A manager where version 1.0.0 of `acme.tool`, declaring NET, was installed and allowed, and is running. */
    async function allowed(): Promise<PluginManager> {
      const { plugins } = await start({}, { allowUnlisted: true })
      await plugins.install(await source('1.0.0', NET))
      await plugins.consent('acme.tool')
      await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
      return plugins
    }

    it('an update that widens capabilities stops the plugin and asks again, for only what was added', async () => {
      const plugins = await allowed()
      await plugins.install(await source('2.0.0', WIDER))
      expect(stateOf()).toBe('needs-consent')
      expect(plugins.running('acme.tool')).toBe(false)
      expect(plugins.pending('acme.tool').added?.map((l) => l.key)).toEqual(['process'])
    })

    it('an update that adds host code to a plugin allowed without it asks again', async () => {
      const { plugins } = await start({}, { allowUnlisted: true })
      await plugins.install(await source('1.0.0', NET, false))
      await plugins.consent('acme.tool')
      await plugins.install(await source('2.0.0', NET))
      expect(stateOf()).toBe('needs-consent')
      expect(plugins.pending('acme.tool')).toMatchObject({ added: [], addedHost: true })
    })

    it('a plugin removed and installed again waits for consent again', async () => {
      const plugins = await allowed()
      await plugins.remove('acme.tool')
      await plugins.install(await source('1.0.0', NET))
      expect(stateOf()).toBe('needs-consent')
      expect(plugins.pending('acme.tool').added).toBeUndefined()
    })

    it('an update that narrows capabilities keeps the consent', async () => {
      const plugins = await allowed()
      await plugins.install(await source('2.0.0', {}))
      await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
    })

    it('consent records the manifest’s capabilities in trust.json', async () => {
      const { plugins } = await start({}, { allowUnlisted: true })
      await plugins.install(await source('1.0.0', NET))
      await plugins.consent('acme.tool')
      const records = JSON.parse(await readFile(join(dir, 'data', 'trust.json'), 'utf8')) as Record<string, unknown>
      expect(records).toEqual({
        'acme.tool': { version: '1.0.0', capabilities: { ...NET, ui: { reason: '显示面板' } }, host: true, at: expect.any(Number) },
      })
    })

    it('unlisted installs need the startup flag', async () => {
      const { plugins } = await start({})
      // The page offers none without it.
      expect(plugins.info().allowsUnlisted).toBe(false)
      await expect(plugins.install(await source('1.0.0', NET))).rejects.toThrow('只能从插件目录安装')
      await expect(access(join(dir, 'data', 'installed-plugins'))).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('a folder the kernel wrote installs without the startup flag and waits for consent', async () => {
      const { plugins } = await start({})
      await plugins.install(await source('1.0.0', NET), { written: true })
      expect(stateOf()).toBe('needs-consent')
    })

    it('a plugin an agent wrote says so, with its docs, in what the user reads before allowing it', async () => {
      const { plugins } = await start({})
      const at = await source('1.0.0', NET)
      const manifest = JSON.parse(await readFile(join(at, 'manifest.json'), 'utf8')) as Record<string, unknown>
      await writeFile(
        join(at, 'manifest.json'),
        JSON.stringify({ ...manifest, meta: { generatedBy: 'agent', docs: 'https://docs.example.com/api' } }),
      )
      await plugins.install(at, { written: true })
      expect(plugins.pending('acme.tool').notices).toContain('由 Agent 根据文档编写：https://docs.example.com/api')
    })

    /** Plugin `acme.tool` declaring an API key, with host code that answers `key` with the one it was given. */
    async function keyed(): Promise<string> {
      const at = await source('1.0.0', NET)
      const manifest = JSON.parse(await readFile(join(at, 'manifest.json'), 'utf8')) as Record<string, unknown>
      const contributes = { credentials: { apiKey: { type: 'secret', title: 'API 密钥' } } }
      await writeFile(join(at, 'manifest.json'), JSON.stringify({ ...manifest, contributes }))
      await writeFile(
        join(at, 'host.mjs'),
        `export function activate(context) { context.handle('key', () => context.credentials.get('apiKey')) }`,
      )
      return at
    }

    it('a key saved while a plugin waits for consent reaches it once allowed, and not before', async () => {
      const { plugins } = await start({})
      await plugins.install(await keyed(), { written: true })
      await plugins.saveCredential('acme.tool', 'apiKey', 'sk-1')
      expect(plugins.credentialsInfo('acme.tool')).toMatchObject([{ key: 'apiKey', saved: true }])
      expect(plugins.running('acme.tool')).toBe(false)
      await plugins.consent('acme.tool')
      await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
      expect(await plugins.pluginCall('acme.tool', 'key', [])).toBe('sk-1')
    })

    it('what the user reads before allowing a plugin names the saved keys it will get', async () => {
      const { plugins } = await start({})
      await plugins.install(await keyed(), { written: true })
      expect(plugins.pending('acme.tool').notices).not.toContain('允许后，插件会拿到已保存的凭据：API 密钥')
      await plugins.saveCredential('acme.tool', 'apiKey', 'sk-1')
      expect(plugins.pending('acme.tool').notices).toContain('允许后，插件会拿到已保存的凭据：API 密钥')
    })

    /** Version `version` of `acme.tool` as an agent writes it, whose host code answers `version` with its version. */
    async function written(version: string): Promise<string> {
      const at = await source(version, NET)
      const manifest = JSON.parse(await readFile(join(at, 'manifest.json'), 'utf8')) as Record<string, unknown>
      const meta = { generatedBy: 'agent', docs: 'https://docs.example.com/api' }
      await writeFile(join(at, 'manifest.json'), JSON.stringify({ ...manifest, meta }))
      await writeFile(join(at, 'host.mjs'), `export function activate(context) { context.handle('version', () => '${version}') }`)
      return at
    }

    const CHANGE = '改动 operations.image.submit.url："images" → "v2/images"'

    /** A manager running version 1.0.0 of `acme.tool` as an agent wrote it, allowed, with a repair 1.0.1 staged. */
    async function repaired(): Promise<PluginManager> {
      const { plugins } = await start({})
      await plugins.install(await written('1.0.0'), { written: true })
      await plugins.consent('acme.tool')
      await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
      await plugins.stage(await written('1.0.1'), [CHANGE])
      return plugins
    }

    it('a repair waits beside the version running, which runs on until the user allows the repair', async () => {
      const plugins = await repaired()
      expect(plugins.info().plugins[0]).toMatchObject({ version: '1.0.0', state: 'active', update: '1.0.1' })
      expect(await plugins.pluginCall('acme.tool', 'version', [])).toBe('1.0.0')
      expect(plugins.pending('acme.tool')).toMatchObject({
        plugin: { version: '1.0.1' },
        added: [],
        update: { from: '1.0.0', changes: [CHANGE] },
      })
      await plugins.consent('acme.tool', '1.0.1')
      expect(plugins.info().plugins[0]).toMatchObject({ version: '1.0.1', state: 'active' })
      expect(plugins.info().plugins[0]).not.toHaveProperty('update')
      expect(await plugins.pluginCall('acme.tool', 'version', [])).toBe('1.0.1')
    })

    it('consent to a repair refuses a version other than the one the user read about', async () => {
      const plugins = await repaired()
      await expect(plugins.consent('acme.tool', '1.0.2')).rejects.toMatchObject({ code: 'conflict' })
      expect(await plugins.pluginCall('acme.tool', 'version', [])).toBe('1.0.0')
    })

    it('a repair allowed that does not start gives way to the version before, with only what it was allowed', async () => {
      const { plugins } = await start({})
      await plugins.install(await written('1.0.0'), { written: true })
      await plugins.consent('acme.tool')
      await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
      const trust = join(dir, 'data', 'trust.json')
      const before = JSON.parse(await readFile(trust, 'utf8')) as Record<string, unknown>
      const broken = await written('1.0.1')
      const manifest = JSON.parse(await readFile(join(broken, 'manifest.json'), 'utf8')) as { capabilities: Capabilities }
      await writeFile(join(broken, 'manifest.json'), JSON.stringify({ ...manifest, capabilities: { ...manifest.capabilities, ...WIDER } }))
      await writeFile(join(broken, 'host.mjs'), `export function activate() { throw new Error('broken') }`)
      await plugins.stage(broken, [CHANGE])
      await expect(plugins.consent('acme.tool', '1.0.1')).rejects.toThrow('broken')
      expect(plugins.info().plugins[0]).toMatchObject({ version: '1.0.0' })
      await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
      expect(await plugins.pluginCall('acme.tool', 'version', [])).toBe('1.0.0')
      const after = JSON.parse(await readFile(trust, 'utf8')) as Record<string, { at: number }>
      expect(after).toEqual({ 'acme.tool': { ...(before['acme.tool'] as object), at: expect.any(Number) } })
    })

    it('a repair is refused while the version it repairs still waits for consent', async () => {
      const { plugins } = await start({})
      await plugins.install(await written('1.0.0'), { written: true })
      await expect(plugins.stage(await written('1.0.1'), [CHANGE])).rejects.toMatchObject({ code: 'conflict' })
      expect(plugins.info().plugins[0]).not.toHaveProperty('update')
    })

    it('a kernel started again deletes the copy of a repair that waited when it stopped', async () => {
      await (await repaired()).stop()
      // The staged copy is all that is left of the plugin, so the next kernel has nothing to wait for as it starts.
      await rm(join(dir, 'data', 'installed-plugins'), { recursive: true })
      await start({})
      expect((await readdir(join(dir, 'data', 'plugin-staging'))).filter((name) => name.startsWith('update_'))).toEqual([])
    })

    describe('from the catalog', () => {
      it('a catalog plugin installs without the startup flag and waits for consent, not marked unreviewed', async () => {
        const { plugins, catalog } = await start({})
        await publish([await source('1.0.0', NET)])
        await catalog.refresh()
        expect(await plugins.installFromCatalog('acme.tool')).toBe('工具')
        expect(stateOf()).toBe('needs-consent')
        expect(plugins.pending('acme.tool').notices).not.toContain('未经目录审查')
        await plugins.consent('acme.tool')
        await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
      })

      it.each([
        ['an archive whose SHA-256 is not the catalog’s', (e: CatalogEntry) => ({ ...e, sha256: '0'.repeat(64) }), 'SHA-256'],
        ['another version than the catalog lists', (e: CatalogEntry) => ({ ...e, version: '1.0.1' }), '插件目录里列的是'],
        ['other capabilities than the catalog lists', (e: CatalogEntry) => ({ ...e, capabilities: WIDER }), '权限'],
      ])('%s installs nothing', async (_, edit, message) => {
        const { plugins, catalog } = await start({})
        await publish([await source('1.0.0', NET)], { edit })
        await catalog.refresh()
        await expect(plugins.installFromCatalog('acme.tool')).rejects.toThrow(message)
        expect(stateOf()).toBeUndefined()
        expect(await readdir(join(dir, 'data', 'installed-plugins')).catch(() => [])).toEqual([])
        expect(await readdir(join(dir, 'data', 'plugin-staging'))).toEqual([])
      })

      it.each([
        ['the same capabilities runs at once', NET, 'active'],
        ['more capabilities waits for consent', WIDER, 'needs-consent'],
      ])('an update asking for %s', async (_, capabilities, state) => {
        const { plugins, catalog } = await start({})
        await publish([await source('1.0.0', NET)])
        await catalog.refresh()
        await plugins.installFromCatalog('acme.tool')
        await plugins.consent('acme.tool')
        await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
        await publish([await source('2.0.0', capabilities)])
        await catalog.refresh()
        await plugins.updatePlugin('acme.tool')
        await expect.poll(stateOf, { timeout: 10_000 }).toBe(state)
        expect(plugins.info().plugins.find((p) => p.id === 'acme.tool')?.version).toBe('2.0.0')
      })

      it.each([
        ['lacks the host file its manifest names', (at: string) => rm(join(at, 'host.mjs')), 'host host.mjs does not exist'],
        [
          'fails to activate',
          (at: string) => writeFile(join(at, 'host.mjs'), `export function activate() { throw new Error('坏了') }`),
          '新版本没有启动',
        ],
      ])('an update that %s leaves the previous version in place and running', async (_, breakIt, message) => {
        const { plugins, catalog } = await start({})
        await publish([await source('1.0.0', NET)])
        await catalog.refresh()
        await plugins.installFromCatalog('acme.tool')
        await plugins.consent('acme.tool')
        await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
        const broken = await source('2.0.0', NET)
        await breakIt(broken)
        await publish([broken])
        await catalog.refresh()
        await expect(plugins.updatePlugin('acme.tool')).rejects.toThrow(message)
        expect(plugins.info().plugins.find((p) => p.id === 'acme.tool')?.version).toBe('1.0.0')
        await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
        expect(await plugins.pluginCall('acme.tool', 'ping', [])).toBe('pong')
      })

      /** Installs acme.tool 1.0.0, declaring NET, from the catalog, and allows it. */
      const installed = async (plugins: PluginManager, catalog: PluginCatalog) => {
        await publish([await source('1.0.0', NET)])
        await catalog.refresh()
        await plugins.installFromCatalog('acme.tool')
        await plugins.consent('acme.tool')
      }
      const inPluginsFolder = async (plugins: PluginManager) => {
        await cp(await source('1.0.0', NET), join(dir, 'plugins', 'tool'), { recursive: true })
        await plugins.load()
      }
      const BLOCKED = [{ id: 'acme.tool', versions: '2.0.0', reason: '含恶意代码' }]
      const ALL = ['net', 'process', 'ui']

      it.each([
        ['not installed', async () => {}, [], { update: false, added: ALL }],
        ['installed at an older version', installed, [], { installed: '1.0.0', update: true, added: ['process'] }],
        [
          'installed, its newer version blocked',
          installed,
          BLOCKED,
          { installed: '1.0.0', update: false, added: ['process'], blocked: '含恶意代码' },
        ],
        ['in a --plugins folder', inPluginsFolder, [], { installed: '1.0.0', update: false, added: ALL }],
      ])('the catalog lists version 2.0.0 of a plugin %s with whether it updates and what it adds', async (_, setup, blocked, listed) => {
        const { plugins, catalog } = await start({})
        await setup(plugins, catalog)
        await publish([await source('2.0.0', WIDER)], { blocked })
        await catalog.refresh()
        const entry = plugins.catalog().plugins.find((p) => p.id === 'acme.tool')
        expect(entry?.version).toBe('2.0.0')
        const { installed: version, update, added, blocked: reason } = entry!
        expect({ installed: version, update, added: added.map((l) => l.key).sort(), blocked: reason }).toEqual(listed)
      })

      it('a blocked plugin is stopped and cannot be turned on, and the others keep running', async () => {
        const { plugins, calls, catalog } = await start(BACKENDS, { builtIn: join(dir, 'plugins'), pluginDirs: [] })
        const pid = await pidOf(calls)
        await publish([], { blocked: [{ id: 'test.a', versions: '^1.0.0', reason: '含恶意代码' }] })
        await catalog.refresh()
        await expect.poll(() => states()['test.a'], { timeout: 10_000 }).toBe('blocked')
        expect(plugins.running('test.a')).toBe(false)
        expect(plugins.info().plugins.find((p) => p.id === 'test.a')?.reason).toBe('含恶意代码')
        await expect(plugins.enable('test.a', true)).rejects.toMatchObject({ code: 'refused' })
        expect(states()['test.a']).toBe('blocked')
        expect(await pidOf(calls)).toBe(pid)
      })

      it('a newer catalog copy of a built-in plugin is used, and removing it brings back the bundled one', async () => {
        const { plugins, catalog } = await start({ b: WAITS_FOR_MODELS }, { builtIn: join(dir, 'plugins'), pluginDirs: [] })
        const newer = join(dir, 'src', 'b')
        await cp(join(dir, 'plugins', 'b'), newer, { recursive: true })
        const manifest = JSON.parse(await readFile(join(newer, 'manifest.json'), 'utf8')) as Record<string, unknown>
        await writeFile(join(newer, 'manifest.json'), JSON.stringify({ ...manifest, version: '1.1.0' }))
        await publish([newer])
        await catalog.refresh()
        await plugins.updatePlugin('test.b')
        const b = () => plugins.info().plugins.find((p) => p.id === 'test.b')
        await expect.poll(() => b()?.state, { timeout: 10_000 }).toBe('active')
        expect(b()).toMatchObject({ version: '1.1.0', builtIn: false })
        await plugins.remove('test.b')
        await expect.poll(() => b()?.state, { timeout: 10_000 }).toBe('active')
        expect(b()).toMatchObject({ version: '1.0.0', builtIn: true })
      })

      it('a catalog copy of a built-in plugin goes, with its consent, once the app comes with that version', async () => {
        const { plugins, catalog, logs } = await start({ b: WAITS_FOR_MODELS }, { builtIn: join(dir, 'plugins'), pluginDirs: [] })
        const bundled = join(dir, 'plugins', 'b', 'manifest.json')
        const newer = join(dir, 'src', 'b')
        await cp(join(dir, 'plugins', 'b'), newer, { recursive: true })
        const manifest = JSON.parse(await readFile(bundled, 'utf8')) as Record<string, unknown>
        await writeFile(join(newer, 'manifest.json'), JSON.stringify({ ...manifest, version: '1.1.0', capabilities: WIDER }))
        await publish([newer])
        await catalog.refresh()
        await plugins.updatePlugin('test.b')
        await plugins.consent('test.b')
        const b = () => plugins.info().plugins.find((p) => p.id === 'test.b')
        await expect.poll(() => b()?.state, { timeout: 10_000 }).toBe('active')
        await writeFile(bundled, JSON.stringify({ ...manifest, version: '1.1.0' }))
        await plugins.load()
        expect(b()).toMatchObject({ version: '1.1.0', builtIn: true })
        await expect(access(join(dir, 'data', 'installed-plugins', 'test.b'))).rejects.toMatchObject({ code: 'ENOENT' })
        const records = JSON.parse(await readFile(join(dir, 'data', 'trust.json'), 'utf8')) as Record<string, unknown>
        expect(records).not.toHaveProperty('test.b')
        expect(logs.state().entries.filter((e) => e.level === 'warn')).toEqual([])
      })
    })

    it.each([
      ['built in', (plugins: string) => ({ builtIn: plugins, pluginDirs: [] })],
      ['in a --plugins folder', (plugins: string) => ({ pluginDirs: [plugins] })],
    ])('a plugin %s needs no consent', async (_, options) => {
      await start({ proc: PROC }, options(join(dir, 'plugins')))
      expect(states()).toEqual({ 'test.proc': 'active' })
    })
  })
})
