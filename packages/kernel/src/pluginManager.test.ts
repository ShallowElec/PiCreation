import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { access, chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi, type MockInstance } from 'vitest'
import type { GenerateRequest } from '@picreation/plugin-api'
import { APP_MANIFEST } from './appManifest'
import { OWNER } from './auth'
import { Backends, type BackendCalls, type Call } from './backend'
import { Components } from './components'
import { Contributions } from './contributions'
import { Downloads } from './downloads'
import { Logs } from './logs'
import { Net } from './net/service'
import { ModelLibrary } from './modelLibrary'
import { PluginCatalog, type CatalogEntry } from './pluginCatalog'
import { ENGINE_GRACE_MS } from './pluginHost'
import { PluginManager, type PluginManagerOptions } from './pluginManager'
import { PrefsStore } from './prefs'
import { ProcessSupervisor, READY_TIMEOUT_MS } from './processes'
import { RequestFolders } from './requestFolders'
import {
  evaluationLogin,
  keychainVault,
  machineVault,
  personVault,
  vaultWithoutKeychain,
  type Keychain,
  type SecretStore,
  type Secrets,
} from './secrets'
import type { PluginEvent, Plugins } from './shared/api'
import { DEFAULT_NET } from './shared/prefs'
import { appKey } from './ssh/keys'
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
    generate: async (request, job) => ({ outputs: [], generated: job.credentials }),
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
    generate: () => changed({ outputs: [], pid: process.pid }),
    resume: async (request, state, job) => ({ outputs: [], resumed: state, credentials: job.credentials }),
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

/** Backend `a`, whose plugin takes a while to stop, as one finishing what it was doing would. */
const STOPS_SLOWLY = `export function activate(context) {
  context.backends.register({ id: 'a', catalog: () => ${CATALOG}, onCatalog: () => {}, generate: async () => ({}) })
}
export function deactivate() { return new Promise((resolve) => setTimeout(resolve, 300)) }`

/**
 * Plugin `test.cloud` declares backend `cloud`, which says it runs at a cloud provider, and a secret `apiKey`; `held`
 * answers the `apiKey` its process holds.
 */
const HOLDS_CLOUD_KEY = `export function activate(context) {
  context.backends.register({
    id: 'cloud',
    catalog: () => ({ ...${CATALOG}, cloud: true }),
    onCatalog: () => {},
    check: () => ({ ok: true }),
    generate: async () => ({}),
  })
  context.handle('held', () => context.credentials.get('apiKey') ?? null)
}`

/** Answers `read` with the text of the file it names; plugin `test.picks` declares a `folders` setting `workflows`. */
const PICKS = `import { readFileSync } from 'node:fs'
export function activate(context) {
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
 * those names, in a `--plugins` folder unless `options` say otherwise; resolves once all are active.
 */
async function start(
  sources = BACKENDS,
  options: Partial<PluginManagerOptions> = {},
): Promise<{
  plugins: PluginManager
  backends: Backends
  calls: BackendCalls
  logs: Logs
  events: PluginEvent[]
  catalog: PluginCatalog
  components: Components
  contributions: Contributions
}> {
  for (const [name, source] of Object.entries(sources)) {
    await mkdir(join(dir, 'plugins', name), { recursive: true })
    const manifest = {
      schemaVersion: 2,
      id: `test.${name}`,
      version: '1.0.0',
      name: `test.${name}`,
      engines: { '@picreation/plugin-api': '^0.7.0' },
      host: 'host.mjs',
      contributes:
        name in BACKENDS
          ? { backends: [{ id: name, name }] }
          : name === 'keys'
            ? { credentials: { apiKey: { type: 'secret', title: 'API 密钥' } } }
            : name === 'cloud'
              ? { backends: [{ id: name, name }], credentials: { apiKey: { type: 'secret', title: 'API 密钥' } } }
              : name === 'sox'
                ? { components: [{ id: 'sox', name: 'SoX', purpose: '转换音频格式。' }] }
                : name === 'picks'
                  ? { settings: { workflows: { type: 'folders', title: '工作流文件夹' } } }
                  : name === 'families'
                    ? { modelFamilies: [{ id: 'test-family', name: '测试家族', kind: 'image' }] }
                    : name === 'step'
                      ? {
                          editSteps: [
                            { id: 'cut', name: '抠图', hue: 10, version: 1, media: ['image'], needs: [], settings: {}, defaults: {} },
                          ],
                        }
                      : {},
    }
    await writeFile(join(dir, 'plugins', name, 'manifest.json'), JSON.stringify(manifest))
    await writeFile(join(dir, 'plugins', name, 'host.mjs'), source)
  }
  const data = join(dir, 'data')
  const prefs = new PrefsStore(new Workspace(join(dir, 'projects'), join(data, 'prefs.json')))
  const backends = new Backends(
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
    ownFolders: () => [dir],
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
    changed: () => {},
    event: (event) => events.push(event),
    silent: () => {},
    catalog,
    ...options,
  })
  await plugins.load()
  // A server's kernel runs none until the worker lists them.
  const active = Object.fromEntries(Object.keys(sources).map((name) => [`test.${name}`, options.served ? 'off' : 'active']))
  await expect.poll(() => states(), { timeout: 10_000 }).toEqual(active)
  return { plugins, backends, calls: attach.mock.lastCall![1], logs, events, catalog, components, contributions }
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
    const { id, version } = manifest
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    plugins.push(edit({ id, name: manifest.name, version, size: bytes.length, sha256, url: name }))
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
  it.each([
    [0.5, 0.5],
    ['0.5', 0.5],
    [-1, undefined],
    [true, undefined],
    [[0.5], undefined],
    ['', undefined],
  ])('takes a cost of %j a backend of its own answers with as %s', async (amount, read) => {
    const cost = JSON.stringify({ amount, currency: 'USD' })
    const source = `export const activate = (context) =>
  context.backends.register({ id: 'a', catalog: () => ${CATALOG}, onCatalog: () => {}, generate: async () => ({ outputs: [], cost: ${cost} }) })`
    const { calls } = await start({ a: source })
    const call = { credentials: {}, signal: new AbortController().signal, progress: vi.fn(), submitted: vi.fn() }
    expect((await calls.generate('a', REQUEST, call)).cost?.amount).toBe(read)
  })

  it('keeps documented and provider-specific backend reply fields after validating them', async () => {
    const source = `export function activate(context) {
  context.backends.register({
    id: 'a',
    catalog: () => ${CATALOG},
    onCatalog: () => {},
    check: () => ({ ok: true, seconds: 3, cost: { amount: 0.5, currency: 'USD', platform: 'moss' }, tier: 'standard' }),
    generate: async (_, job) => {
      job.progress({ fraction: 0.25, phase: '排队中', provider: 'moss' })
      job.submitted({ id: 'job-1', provider: 'moss' })
      return {
        outputs: [{ kind: 'image', file: '/tmp/result.png', mime: 'image/png', width: 1, height: 1, source: 'remote' }],
        seed: 0,
        cost: { amount: 0.5, currency: 'USD', platform: 'moss' },
        provider: 'moss',
      }
    },
  })
}`
    const { calls } = await start({ a: source })
    expect(await calls.check('a', REQUEST, {})).toEqual({
      ok: true,
      seconds: 3,
      cost: { amount: 0.5, currency: 'USD', platform: 'moss' },
      tier: 'standard',
    })
    const progress = vi.fn()
    const submitted = vi.fn()
    await expect(
      calls.generate('a', REQUEST, { credentials: {}, signal: new AbortController().signal, progress, submitted }),
    ).resolves.toEqual({
      outputs: [{ kind: 'image', file: '/tmp/result.png', mime: 'image/png', width: 1, height: 1, source: 'remote' }],
      seed: 0,
      cost: { amount: 0.5, currency: 'USD', platform: 'moss' },
      provider: 'moss',
    })
    expect(progress).toHaveBeenCalledWith({ fraction: 0.25, phase: '排队中', provider: 'moss' })
    expect(submitted).toHaveBeenCalledWith({ id: 'job-1', provider: 'moss' })
  })

  it.each([{ seconds: -1 }, { cost: { amount: -0.3, currency: 'USD' } }, { cost: { amount: 1, currency: '' } }])(
    'refuses an impossible estimate %j before it reaches the budget',
    async (estimate) => {
      const source = `export function activate(context) {
  context.backends.register({ id: 'a', catalog: () => ${CATALOG}, onCatalog: () => {},
    check: () => (${JSON.stringify({ ok: true, ...estimate })}), generate: async () => ({ outputs: [] }) })
}`
      const { calls } = await start({ a: source })
      await expect(calls.check('a', REQUEST, {})).rejects.toThrow('引擎检查返回的数据无效')
    },
  )

  it('does not submit a paid request again if the replacement cloud plugin has no resume handler', async () => {
    const { calls } = await start({ a: CRASHES_ON_CHECK.replace(CATALOG, `({ ...${CATALOG}, cloud: true })`) })
    await expect(
      calls.generate('a', REQUEST, {
        credentials: {},
        signal: new AbortController().signal,
        progress: () => {},
        submitted: () => {},
        state: { id: 'j1' },
      }),
    ).rejects.toThrow('请先到平台查看原任务')
  })

  it('lets a paid request leave once the app kept it, and asks the plugin where its job stands by the state it gave', async () => {
    const source = `export function activate(context) {
  context.backends.register({ id: 'a', catalog: () => ${CATALOG}, onCatalog: () => {},
    generate: async (_, job) => {
      await job.sending({ amount: 0.6, currency: 'USD' })
      job.submitted({ resume: 'token' })
      return { outputs: [] }
    },
    query: async (state, credentials) => state.resume === 'token' && credentials.key === 'key1' ? 'completed' : 'unknown',
  })
}`
    const { calls } = await start({ a: source })
    const told: unknown[] = []
    await calls.generate('a', REQUEST, {
      credentials: {},
      signal: new AbortController().signal,
      progress: () => {},
      paid: {
        sending: async (cost) => {
          await Promise.resolve()
          told.push(cost)
        },
        ended: () => {},
      },
      submitted: (state) => void told.push(state),
    })
    expect(told).toEqual([{ amount: 0.6, currency: 'USD' }, { resume: 'token' }])
    await expect(calls.query?.('a', { resume: 'token' }, { key: 'key1' })).resolves.toBe('completed')
  })

  it('refuses a malformed backend check reply before it reaches scheduling', async () => {
    const source = `export function activate(context) {
  context.backends.register({ id: 'a', catalog: () => ${CATALOG}, onCatalog: () => {}, check: () => ({ ok: 'yes' }), generate: async () => ({ outputs: [] }) })
}`
    const { calls } = await start({ a: source })
    await expect(calls.check('a', REQUEST, {})).rejects.toThrow('引擎检查返回的数据无效')
  })

  it.each([
    ['generate', undefined, '生成结果'],
    ['resume', { id: 'job-1' }, '恢复任务'],
  ])('refuses a malformed backend %s reply', async (_, state, part) => {
    const source = `export function activate(context) {
  context.backends.register({
    id: 'a',
    catalog: () => ${CATALOG},
    onCatalog: () => {},
    generate: async () => ({ outputs: [{ kind: 'image', file: 3, mime: 'image/png', width: 1, height: 1 }] }),
    resume: async () => ({ outputs: [{ kind: 'image', file: 3, mime: 'image/png', width: 1, height: 1 }] }),
  })
}`
    const { calls } = await start({ a: source })
    await expect(
      calls.generate('a', REQUEST, {
        credentials: {},
        signal: new AbortController().signal,
        progress: () => {},
        submitted: () => {},
        ...(state === undefined ? {} : { state }),
      }),
    ).rejects.toThrow(`引擎${part}返回的数据无效`)
  })

  it('hands on what a result did not follow without the paths it names and cut short, as the result keeps it', async () => {
    const source = `export function activate(context) {
  context.backends.register({ id: 'a', catalog: () => ${CATALOG}, onCatalog: () => {},
    generate: async () => ({ outputs: [], note: '没有用上 /home/ann/secret/pose.png '.repeat(100) }),
  })
}`
    const { calls } = await start({ a: source })
    const context = { credentials: {}, signal: new AbortController().signal, progress: () => {}, submitted: () => {} }
    await expect(calls.generate('a', REQUEST, context)).resolves.toMatchObject({
      note: '没有用上 pose.png '.repeat(100).slice(0, 200),
    })
  })

  it('keeps what a plugin made, and the job it named, without the fields that are not what they should be', async () => {
    const source = `export function activate(context) {
  context.backends.register({ id: 'a', catalog: () => ${CATALOG}, onCatalog: () => {},
    generate: async (_, job) => {
      job.submitted({ id: 'paid', expires: undefined })
      const outputs = [{ kind: 'image', file: 'made.png', mime: 'image/png', width: 20, height: 20 }]
      return { outputs, seed: null, cost: { amount: -1, currency: 'USD' }, gpuSeconds: 'long' }
    },
  })
}`
    const { calls } = await start({ a: source })
    const submitted = vi.fn()
    const signal = new AbortController().signal
    const made = await calls.generate('a', REQUEST, { credentials: {}, signal, progress: () => {}, submitted })
    expect(made).toEqual({ outputs: [{ kind: 'image', file: 'made.png', mime: 'image/png', width: 20, height: 20 }] })
    expect(submitted.mock.calls).toStrictEqual([[{ id: 'paid' }]])
  })

  it('does not discard a valid paid output or its job state over a broken progress update', async () => {
    const source = `export function activate(context) {
  context.backends.register({ id: 'a', catalog: () => ${CATALOG}, onCatalog: () => {},
    generate: async (_, job) => {
      job.progress({ fraction: 101 })
      job.submitted({ id: 'paid' })
      return { outputs: [{ kind: 'image', file: 'made.png', mime: 'image/png', width: 20, height: 20 }] }
    },
  })
}`
    const { calls } = await start({ a: source })
    const progress = vi.fn()
    const submitted = vi.fn()
    const made = await calls.generate('a', REQUEST, { credentials: {}, signal: new AbortController().signal, progress, submitted })
    expect(made.outputs).toHaveLength(1)
    expect(submitted).toHaveBeenCalledWith({ id: 'paid' })
    expect(progress).not.toHaveBeenCalled()
  })

  it('refuses malformed progress without passing it to the run', async () => {
    const source = `export function activate(context) {
  context.backends.register({
    id: 'a',
    catalog: () => ${CATALOG},
    onCatalog: () => {},
    generate: async (_, job) => {
      job.progress({ fraction: 'half' })
      return { outputs: [] }
    },
  })
}`
    const { calls } = await start({ a: source })
    const progress = vi.fn()
    await expect(
      calls.generate('a', REQUEST, { credentials: {}, signal: new AbortController().signal, progress, submitted: () => {} }),
    ).rejects.toThrow('引擎进度返回的数据无效')
    expect(progress).not.toHaveBeenCalled()
  })

  it('turning one plugin off keeps another plugin’s process, and the call it is running', async () => {
    const { plugins, calls } = await start()
    const pid = await pidOf(calls)
    const call: Call = { credentials: {}, signal: new AbortController().signal, progress: () => {}, submitted: () => {} }
    const running = calls.generate('b', REQUEST, call)
    await plugins.enable('test.a', false)
    expect(states()).toEqual({ 'test.a': 'off', 'test.b': 'active' })
    plugins.models(join(dir, 'models'), [])
    expect(await running).toEqual({ outputs: [], pid })
    expect(await pidOf(calls)).toBe(pid)
  })

  it.each<[string, number, (calls: BackendCalls) => Promise<unknown>, (pid: number) => unknown]>([
    [
      'generate',
      60 * 60_000,
      (calls) =>
        calls.generate('b', REQUEST, { credentials: {}, signal: new AbortController().signal, progress: () => {}, submitted: () => {} }),
      (pid) => ({ outputs: [], pid }),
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
    ['b', 'resume with that state', { outputs: [], resumed: { id: 'j1' }, credentials: { key: 'k' } }],
    ['a', 'generate, since it has no resume', { outputs: [], generated: { key: 'k' } }],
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
    await expect(calls.check('a', REQUEST, {})).rejects.toThrow('「a」意外退出，会自动重新启动，可以再试一次')
    expect(states()).toEqual({ 'test.a': 'crashed', 'test.b': 'active' })
    expect(plugins?.info().plugins.find((p) => p.id === 'test.a')?.restartIn).toBe(1_000)
    vi.advanceTimersByTime(1_000)
    await expect.poll(() => states(), { timeout: 10_000 }).toEqual({ 'test.a': 'active', 'test.b': 'active' })
    expect(await pidOf(calls)).toBe(pid)
  })

  /** What `backends` tells of backend `a`. */
  const backendA = (backends: Backends) => backends.info(OWNER).backends.find((b) => b.id === 'a')

  it('a backend whose plugin crashed reads as starting until the plugin, started again, reports it', async () => {
    const { backends, calls } = await start()
    await expect.poll(() => backendA(backends)?.ready, { timeout: 10_000 }).toBe(true)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    await expect(calls.check('a', REQUEST, {})).rejects.toThrow('「a」意外退出，会自动重新启动，可以再试一次')
    expect(backendA(backends)).toMatchObject({ ready: false, starting: true })
    vi.advanceTimersByTime(1_000)
    await expect.poll(() => backendA(backends)?.ready, { timeout: 10_000 }).toBe(true)
    expect(backendA(backends)?.starting).toBeUndefined()
  })

  it('a backend whose plugin is started afresh reads as starting until the new process reports it', async () => {
    const { plugins, backends } = await start()
    await expect.poll(() => backendA(backends)?.ready, { timeout: 10_000 }).toBe(true)
    await plugins.enable('test.a', true)
    expect(backendA(backends)).toMatchObject({ ready: false, starting: true })
    await expect.poll(() => backendA(backends)?.ready, { timeout: 10_000 }).toBe(true)
  })

  it.each<[string, (plugins: PluginManager, catalog: PluginCatalog) => Promise<unknown>]>([
    ['started afresh', (plugins) => plugins.enable('test.a', true)],
    [
      'updated',
      async (plugins, catalog) => {
        const newer = join(dir, 'src', 'a')
        await cp(join(dir, 'plugins', 'a'), newer, { recursive: true })
        const manifest = JSON.parse(await readFile(join(newer, 'manifest.json'), 'utf8')) as Record<string, unknown>
        await writeFile(join(newer, 'manifest.json'), JSON.stringify({ ...manifest, version: '1.1.0' }))
        await publish([newer])
        await catalog.refresh()
        return plugins.updatePlugin('test.a')
      },
    ],
  ])('a backend whose plugin is %s reads as starting while its old process stops, not as gone', async (_, restart) => {
    const { plugins, backends, catalog } = await start({ a: STOPS_SLOWLY }, { builtIn: join(dir, 'plugins'), pluginDirs: [] })
    await expect.poll(() => backendA(backends)?.ready, { timeout: 10_000 }).toBe(true)
    const restarted = restart(plugins, catalog)
    await expect.poll(() => backendA(backends)?.ready, { timeout: 10_000 }).toBe(false)
    expect(backendA(backends)).toMatchObject({ starting: true })
    await restarted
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

  it('restarts a plugin that does not answer a cancel once, however often the person presses, and no other', async () => {
    const deaf = `export function activate(context) {
  context.backends.register({ id: 'a', catalog: () => ${CATALOG}, onCatalog: () => {}, check: () => ({ ok: true, pid: process.pid }), generate: () => new Promise(() => {}) })
}`
    const silent = vi.fn()
    const { plugins, calls, backends } = await start({ a: deaf, b: WAITS_FOR_MODELS }, { silent })
    const pids = async () => [((await calls.check('a', REQUEST, {})) as unknown as { pid: number }).pid, await pidOf(calls)]
    const before = await pids()
    await plugins.restartSilent()
    expect(await pids()).toEqual(before)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => void vi.useRealTimers())
    const stop = new AbortController()
    const none = { credentials: {}, progress: () => {}, submitted: () => {} }
    const run = expect(calls.generate('a', REQUEST, { ...none, signal: stop.signal })).rejects.toThrow('cancelled')
    stop.abort(new Error('cancelled'))
    vi.advanceTimersByTime(ENGINE_GRACE_MS)
    vi.useRealTimers()
    expect(silent.mock.calls).toEqual([[stop.signal.reason]])
    // Somebody else's, whom nobody asked.
    const other = calls.generate('a', REQUEST, { ...none, signal: new AbortController().signal })
    const told = expect(other).rejects.toThrow('引擎已重新启动，这次运行中断了')
    const restarted = vi.spyOn(backends, 'restarting')
    await Promise.all([plugins.restartSilent(), plugins.restartSilent()])
    // One restart tells it as the old process stops and as the new one starts.
    expect(restarted.mock.calls).toEqual([['a'], ['a']])
    await Promise.all([run, told])
    await expect.poll(() => states(), { timeout: 10_000 }).toEqual({ 'test.a': 'active', 'test.b': 'active' })
    const after = await pids()
    expect([after[0] !== before[0], after[1] === before[1]]).toEqual([true, true])
  })

  it('restarts an engine that works on after a cancel together with the edit step that waits for it, not before it falls silent', async () => {
    // It reports each time it is checked.
    const works = `let report = () => {}
export function activate(context) {
  const generate = (_, job) => new Promise(() => (report = () => job.progress({ fraction: 0.5 })))
  const check = () => (report(), { ok: true, pid: process.pid })
  context.backends.register({ id: 'a', catalog: () => ${CATALOG}, onCatalog: () => {}, check, generate })
}`
    const waits = `export function activate(context) {
  context.editSteps.register('cut', { plan: () => ({}), run: () => new Promise(() => {}) })
}`
    const silent = vi.fn()
    const { plugins, calls } = await start({ a: works, step: waits }, { silent })
    await expect.poll(() => states(), { timeout: 10_000 }).toEqual({ 'test.a': 'active', 'test.step': 'active' })
    const check = async () => ((await calls.check('a', REQUEST, {})) as unknown as { pid: number }).pid
    const before = await check()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    onTestFinished(() => void vi.useRealTimers())
    const stop = new AbortController()
    const step = plugins.invoke('test.step', 'editStep:cut', 'run', [{}, {}], { signal: stop.signal, timeoutMs: null })
    // As the engine call of a step ends (`EditSteps`): for the step's own reason.
    const signal = AbortSignal.any([stop.signal])
    const drawn = calls.generate('a', REQUEST, { credentials: {}, progress: () => {}, submitted: () => {}, signal })
    const over = Promise.all([expect(step).rejects.toThrow('cancelled'), expect(drawn).rejects.toThrow('cancelled')])
    stop.abort(new Error('cancelled'))
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(ENGINE_GRACE_MS - 1000)
      await check()
    }
    expect(silent).not.toHaveBeenCalled()
    vi.advanceTimersByTime(ENGINE_GRACE_MS)
    vi.useRealTimers()
    expect(silent.mock.calls).toEqual([[stop.signal.reason], [stop.signal.reason]])
    await plugins.restartSilent()
    await over
    await expect.poll(() => states(), { timeout: 10_000 }).toEqual({ 'test.a': 'active', 'test.step': 'active' })
    expect(await check()).not.toBe(before)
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
    await expect(plugins!.pluginCall('test.proc', 'crash', [])).rejects.toThrow('「test.proc」意外退出，会自动重新启动，可以再试一次')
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

  it('reopens only the evaluation OAuth login in the next scenario, never plugin, SSH, worker or other provider secrets', async () => {
    const vault = (name: string) => machineVault(join(dir, name), async () => 'test machine')
    const scenario = async (name: string) => {
      const evaluation = await evaluationLogin('studio', vault('login'))
      const { plugins } = await start({ keys: 'export function activate() {}' }, { vault: vault(name), evaluation })
      await plugins.loadSecrets()
      return plugins
    }
    const first = await scenario('first')
    const login = {
      provider: 'studio',
      piProvider: 'openai',
      credential: JSON.stringify({ type: 'oauth', access: 'test-access', refresh: 'test-refresh', expires: 1 }),
      deviceId: 'dc390be6-6c8c-4558-b125-0123456789ab',
    }
    const agent = first.agentSecrets(OWNER)
    await Promise.all([
      agent.evaluation!.save(login),
      agent.set('picreation.agent.credentials', { anthropic: '{"type":"api_key","key":"other"}' }),
      first.saveCredential('test.keys', 'apiKey', 'plugin-key', OWNER),
      first.sshVault('key').set({ privateKey: 'private-key' }),
      first.sshVault('tokens').set({ worker: 'worker-token' }),
    ])
    expect(await first.sshVault('tokens').get()).toEqual({ worker: 'worker-token' })
    expect(first.credentialsOf('test.keys', OWNER).values).toEqual({ apiKey: 'plugin-key' })
    await first.stop()
    expect(await readFile(join(dir, 'login'), 'utf8')).not.toContain('test-refresh')
    expect(await vault('login').load()).toEqual({ login })
    const second = await scenario('second')
    expect(second.agentSecrets(OWNER).evaluation!.read()).toEqual(login)
    expect(second.agentSecrets('another').evaluation).toBeUndefined()
    expect(await second.agentSecrets(OWNER).get('picreation.agent.credentials')).toEqual({})
    expect(second.credentialsOf('test.keys', OWNER).values).toEqual({})
    expect(await second.sshVault('key').get()).toEqual({})
    expect(await second.sshVault('tokens').get()).toEqual({})
  })

  it('a plugin credential and an agent login saved at once both stay in the vault', async () => {
    const saved: Secrets[] = []
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    // The first save waits, so the second is asked for while it is under way.
    const vault: SecretStore = { load: async () => ({}), save: async (secrets) => void saved.push(await held.then(() => secrets)) }
    const { plugins } = await start({ keys: 'export function activate() {}' }, { vault })
    const both = Promise.all([
      plugins.saveCredential('test.keys', 'apiKey', 'sk-plugin', OWNER),
      plugins.agentSecrets(OWNER).set('picreation.agent.credentials', { anthropic: '{"type":"api_key"}' }),
    ])
    release()
    await both
    expect(saved.at(-1)).toEqual({
      'test.keys': { apiKey: 'sk-plugin' },
      'picreation.agent.credentials': { anthropic: '{"type":"api_key"}' },
    })
  })

  it.each<[string, Partial<PluginManagerOptions>, string, string | null]>([
    ['on a single-user kernel, holds the owner’s key saved', {}, OWNER, 'sk-0123456789'],
    [
      'on a server, holds no person’s key, which comes only with calls made for them',
      { people: (account) => personVault(join(dir, 'people', account)) },
      'ann',
      null,
    ],
  ])('a cloud platform plugin’s process %s', async (_, options, account, held) => {
    const { plugins, backends } = await start({ cloud: HOLDS_CLOUD_KEY }, options)
    await expect.poll(() => backends.inCloud('test.cloud', 'cloud')).toBe(true)
    await plugins.saveCredential('test.cloud', 'apiKey', 'sk-0123456789', account)
    expect([await plugins.pluginCall('test.cloud', 'held', []), plugins.credentialsOf('test.cloud', account).values]).toEqual([
      held,
      { apiKey: 'sk-0123456789' },
    ])
  })

  it('on a server, a local engine’s credential an admin saves reaches its process and every person’s calls', async () => {
    const source = `export function activate(context) {
  context.handle('held', () => context.credentials.get('apiKey') ?? null)
}`
    const { plugins } = await start({ keys: source }, { people: (account) => personVault(join(dir, 'people', account)) })
    await plugins.saveCredential('test.keys', 'apiKey', 'http://127.0.0.1:8188', 'ann')
    expect([
      await plugins.pluginCall('test.keys', 'held', []),
      plugins.credentialsOf('test.keys', 'bob').values,
      plugins.credentialsOf('test.keys', undefined).values,
    ]).toEqual(['http://127.0.0.1:8188', { apiKey: 'http://127.0.0.1:8188' }, { apiKey: 'http://127.0.0.1:8188' }])
  })

  it('on a server, a person whose vault cannot be read has no keys, and everyone else keeps theirs', async () => {
    const { plugins, backends, logs } = await start(
      { cloud: HOLDS_CLOUD_KEY },
      { people: (account) => personVault(join(dir, 'people', account)) },
    )
    await expect.poll(() => backends.inCloud('test.cloud', 'cloud')).toBe(true)
    await plugins.saveCredential('test.cloud', 'apiKey', 'sk-ann-0123456789', 'ann')
    await plugins.saveCredential('test.cloud', 'apiKey', 'sk-bob-0123456789', 'bob')
    await chmod(join(dir, 'people', 'ann', 'vault.key'), 0o644)
    expect([
      plugins.credentialsOf('test.cloud', 'ann').missing,
      plugins.credentialsOf('test.cloud', 'bob').values,
      logs.state().entries.filter((e) => e.message.includes('vault.key')).length,
    ]).toEqual(['API 密钥', { apiKey: 'sk-bob-0123456789' }, 1])
  })

  it('a credential saved is answered once the plugin’s listener has taken it up, which finishes a turn later', async () => {
    const source = `export function activate(context) {
  context.credentials.onChange(() => new Promise((resolve) => setImmediate(() => {
    context.log('taken up', 'info')
    resolve()
  })))
}`
    const { plugins, logs } = await start({ keys: source })
    await plugins.saveCredential('test.keys', 'apiKey', 'sk-0123456789', OWNER)
    expect(logs.state().entries.some((e) => e.message === 'taken up')).toBe(true)
  })

  it.each([
    ['the last four characters of a long key', 'sk-0123456789abcd', 'abcd'],
    ['nothing of a key so short that four characters would give much of it away', 'sk-12345', null],
  ])('a saved secret’s hint is %s', async (_, key, hint) => {
    const { plugins } = await start({ keys: 'export function activate() {}' })
    await plugins.saveCredential('test.keys', 'apiKey', key, OWNER)
    expect(plugins.credentialHint('test.keys', 'apiKey', OWNER)).toBe(hint)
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
    expect(plugins.credentialHint(plugin, key, OWNER)).toBeNull()
  })

  it('a start without the keychain that keeps the secrets says so, and makes no new SSH key over them', async () => {
    const keychain: Keychain = {
      encrypt: async (text) => Buffer.from(Buffer.from(text).map((byte) => 255 - byte)),
      decrypt: async (data) => Buffer.from(data.map((byte) => 255 - byte)).toString(),
    }
    const [sealed, file] = [join(dir, 'credentials.keychain'), join(dir, 'credentials.bin')]
    await keychainVault(sealed, keychain, file).save({ 'picreation.ssh.key': { privateKey: 'PEM' } })
    const { plugins } = await start({ keys: 'export function activate() {}' }, { vault: vaultWithoutKeychain(file, sealed) })

    const notice = await plugins.loadSecrets()

    expect(notice).toContain('系统钥匙串')
    await expect(appKey(plugins.sshVault('key'), 'PiCreation@test')).rejects.toMatchObject({ code: 'refused' })
    expect(await keychainVault(sealed, keychain, file).load()).toEqual({ 'picreation.ssh.key': { privateKey: 'PEM' } })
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

  it('on a server’s kernel, starts a plugin the worker lists at its first check, not before', async () => {
    const { plugins, calls } = await start({ cloud: HOLDS_CLOUD_KEY }, { served: true })
    await plugins.served([{ id: 'test.cloud', version: '1.0.0', settings: {}, catalogs: [] }])
    expect(states()).toEqual({ 'test.cloud': 'idle' })
    expect(await calls.check('cloud', REQUEST, {})).toEqual({ ok: true })
    expect(states()).toEqual({ 'test.cloud': 'active' })
  })

  it('on a server’s kernel, answers every call that comes while a plugin’s first call starts it', async () => {
    const { plugins, calls } = await start({ cloud: HOLDS_CLOUD_KEY }, { served: true })
    await plugins.served([{ id: 'test.cloud', version: '1.0.0', settings: {}, catalogs: [] }])
    expect(await Promise.all([calls.check('cloud', REQUEST, {}), calls.check('cloud', REQUEST, {})])).toEqual([{ ok: true }, { ok: true }])
  })

  it('bundles for a worker the plugins whose engines, components or model families it uses, and no others', async () => {
    const none = 'export function activate() {}'
    const { plugins } = await start({ a: CRASHES_ON_CHECK, families: none, sox: none, keys: none })
    expect(plugins.workerPlugins().map((p) => p.id)).toEqual(['test.a', 'test.families', 'test.sox'])
  })

  it('on a server’s kernel, names the model families of a plugin the worker does not list', async () => {
    const { contributions } = await start({ families: 'export function activate() {}' }, { served: true })
    expect(contributions.list('modelFamilies', { enabled: true }).map((f) => f.data.name)).toEqual(['测试家族'])
  })

  it('on a server’s kernel, runs nothing of a plugin the worker does not list, such as a local engine', async () => {
    const { plugins, calls } = await start({ cloud: HOLDS_CLOUD_KEY, b: WAITS_FOR_MODELS }, { served: true })
    await plugins.served([{ id: 'test.cloud', version: '1.0.0', settings: {}, catalogs: [] }])
    await expect(calls.check('b', REQUEST, {})).rejects.toThrow('引擎「b」的插件没有运行')
    expect(states()['test.b']).toBe('off')
  })

  it('on a server’s kernel, runs the worker’s catalog copy of a built-in plugin, which it lists', async () => {
    const copy = join(dir, 'worker', 'test.cloud')
    await mkdir(copy, { recursive: true })
    await writeFile(join(copy, 'host.mjs'), HOLDS_CLOUD_KEY)
    const manifest = { schemaVersion: 2, id: 'test.cloud', version: '1.1.0', name: 'test.cloud', host: 'host.mjs' }
    await writeFile(join(copy, 'manifest.json'), JSON.stringify({ ...manifest, engines: { '@picreation/plugin-api': '^0.7.0' } }))
    const { plugins } = await start(
      { cloud: HOLDS_CLOUD_KEY },
      { served: true, builtIn: join(dir, 'plugins'), pluginDirs: [join(dir, 'worker')] },
    )
    const listed = [{ id: 'test.cloud', version: '1.1.0', settings: {}, catalogs: [] }]
    expect([await plugins.served(listed), await plugins.served(listed)]).toEqual([false, false])
    expect(plugins.info().plugins).toMatchObject([{ id: 'test.cloud', version: '1.1.0', dir: copy }])
    await expect(access(join(copy, 'manifest.json'))).resolves.toBeUndefined()
  })

  it('on a server’s kernel, says a plugin the worker lists at another version runs only once the kernel starts again', async () => {
    const { plugins } = await start({ cloud: HOLDS_CLOUD_KEY }, { served: true })
    const listed = (version: string) => [{ id: 'test.cloud', version, settings: {}, catalogs: [] }]
    expect(await plugins.served(listed('1.0.0'))).toBe(false)
    expect(await plugins.served(listed('1.0.0'))).toBe(false)
    expect(await plugins.served(listed('1.1.0'))).toBe(true)
  })

  it('saving a plugin’s setting tells the pages its new value', async () => {
    const told: Plugins[] = []
    const { plugins } = await start({ picks: PICKS }, { changed: (info) => told.push(info) })
    await plugins.saveSetting('test.picks', 'workflows', [join(dir, 'flows')])
    const picks = told.at(-1)?.plugins.find((p) => p.id === 'test.picks')
    expect(picks?.settings).toMatchObject([{ key: 'workflows', value: [join(dir, 'flows')] }])
  })

  it('refuses a value a plugin’s setting does not take, naming the setting by its title', async () => {
    const { plugins } = await start({ picks: PICKS })
    await expect(plugins.saveSetting('test.picks', 'workflows', join(dir, 'flows'))).rejects.toThrow(/^「工作流文件夹」/)
  })

  describe('installing', () => {
    /** Answers `ping`, and runs page code that does nothing. */
    const PINGS = `export function activate(context) { context.handle('ping', () => 'pong') }`

    /** A folder of version `version` of plugin `acme.tool`, with host code and a page module; returns its path. */
    async function source(version: string): Promise<string> {
      const at = join(dir, 'src', version)
      await mkdir(join(at, 'ui'), { recursive: true })
      const manifest = {
        schemaVersion: 2,
        id: 'acme.tool',
        version,
        name: '工具',
        engines: { '@picreation/plugin-api': '^0.7.0' },
        host: 'host.mjs',
        ui: 'ui/index.js',
      }
      await writeFile(join(at, 'manifest.json'), JSON.stringify(manifest))
      await writeFile(join(at, 'host.mjs'), PINGS)
      await writeFile(join(at, 'ui', 'index.js'), 'export const Panel = () => null\n')
      return at
    }

    const stateOf = () => states()['acme.tool']

    it('an installed plugin runs at once, with its page module served', async () => {
      const { plugins } = await start({}, { allowUnlisted: true })
      await plugins.install(await source('1.0.0'))
      await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
      expect(await plugins.pluginCall('acme.tool', 'ping', [])).toBe('pong')
      expect(await plugins.pluginFile('acme.tool', 'index.js')).toBe(join(dir, 'data', 'installed-plugins', 'acme.tool', 'ui', 'index.js'))
    })

    it('unlisted installs need the startup flag', async () => {
      const { plugins } = await start({})
      // The page offers none without it.
      expect(plugins.info().allowsUnlisted).toBe(false)
      await expect(plugins.install(await source('1.0.0'))).rejects.toThrow('只能从插件目录安装')
      await expect(access(join(dir, 'data', 'installed-plugins'))).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('a folder the kernel wrote installs without the startup flag', async () => {
      const { plugins } = await start({})
      await plugins.install(await source('1.0.0'), { written: true })
      await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
    })

    /** Version `version` of `acme.tool` as an agent writes it, whose host code answers `version` with its version. */
    async function written(version: string): Promise<string> {
      const at = await source(version)
      const manifest = JSON.parse(await readFile(join(at, 'manifest.json'), 'utf8')) as Record<string, unknown>
      const meta = { generatedBy: 'agent', docs: 'https://docs.example.com/api' }
      await writeFile(join(at, 'manifest.json'), JSON.stringify({ ...manifest, meta }))
      await writeFile(join(at, 'host.mjs'), `export function activate(context) { context.handle('version', () => '${version}') }`)
      return at
    }

    /** A manager running version 1.0.0 of `acme.tool` as an agent wrote it. */
    async function generated(): Promise<PluginManager> {
      const { plugins } = await start({})
      await plugins.install(await written('1.0.0'), { written: true })
      await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
      return plugins
    }

    it('a repair takes the place of the version an agent wrote, and runs', async () => {
      const plugins = await generated()
      await plugins.replaceGenerated(await written('1.0.1'))
      expect(plugins.info().plugins[0]).toMatchObject({ version: '1.0.1', state: 'active' })
      expect(await plugins.pluginCall('acme.tool', 'version', [])).toBe('1.0.1')
    })

    it('a repair that does not start gives way to the version before', async () => {
      const plugins = await generated()
      const broken = await written('1.0.1')
      await writeFile(join(broken, 'host.mjs'), `export function activate() { throw new Error('broken') }`)
      await expect(plugins.replaceGenerated(broken)).rejects.toMatchObject({ message: '新版本没有启动：插件启动失败', detail: 'broken' })
      expect(plugins.info().plugins[0]).toMatchObject({ version: '1.0.0' })
      await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
      expect(await plugins.pluginCall('acme.tool', 'version', [])).toBe('1.0.0')
    })

    describe('from the catalog', () => {
      it('a catalog plugin installs without the startup flag and runs at once', async () => {
        const { plugins, catalog } = await start({})
        await publish([await source('1.0.0')])
        await catalog.refresh()
        expect(await plugins.installFromCatalog('acme.tool')).toBe('工具')
        await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
      })

      it('neither offers nor installs a plugin the app withholds, as the demo backend outside tests', async () => {
        const { plugins, catalog } = await start({}, { withheld: new Set(['acme.tool']) })
        await publish([await source('1.0.0')])
        await catalog.refresh()
        expect(plugins.catalog().plugins.map((p) => p.id)).toEqual([])
        await expect(plugins.installFromCatalog('acme.tool')).rejects.toThrow('「工具」和应用自带的插件同名，不能另外安装')
        expect(await readdir(join(dir, 'data', 'installed-plugins')).catch(() => [])).toEqual([])
      })

      it.each([
        ['an archive whose SHA-256 is not the catalog’s', (e: CatalogEntry) => ({ ...e, sha256: '0'.repeat(64) }), 'SHA-256'],
        ['another version than the catalog lists', (e: CatalogEntry) => ({ ...e, version: '1.0.1' }), '插件目录里列的是'],
      ])('%s installs nothing', async (_, edit, message) => {
        const { plugins, catalog } = await start({})
        await publish([await source('1.0.0')], { edit })
        await catalog.refresh()
        await expect(plugins.installFromCatalog('acme.tool')).rejects.toThrow(message)
        expect(stateOf()).toBeUndefined()
        expect(await readdir(join(dir, 'data', 'installed-plugins')).catch(() => [])).toEqual([])
        expect(await readdir(join(dir, 'data', 'plugin-staging'))).toEqual([])
      })

      /** Installs acme.tool 1.0.0 from the catalog. */
      const installed = async (plugins: PluginManager, catalog: PluginCatalog) => {
        await publish([await source('1.0.0')])
        await catalog.refresh()
        await plugins.installFromCatalog('acme.tool')
      }

      it('an update runs at once', async () => {
        const { plugins, catalog } = await start({})
        await installed(plugins, catalog)
        await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
        await publish([await written('2.0.0')])
        await catalog.refresh()
        await plugins.updatePlugin('acme.tool')
        await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
        expect(await plugins.pluginCall('acme.tool', 'version', [])).toBe('2.0.0')
      })

      it.each([
        [
          'lacks the host file its manifest names',
          (at: string) => rm(join(at, 'host.mjs')),
          '缺少 manifest.json 的 host 指定的文件：host.mjs',
        ],
        [
          'fails to activate',
          (at: string) => writeFile(join(at, 'host.mjs'), `export function activate() { throw new Error('坏了') }`),
          '新版本没有启动',
        ],
      ])('an update that %s leaves the previous version in place and running', async (_, breakIt, message) => {
        const { plugins, catalog } = await start({})
        await installed(plugins, catalog)
        await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
        const broken = await source('2.0.0')
        await breakIt(broken)
        await publish([broken])
        await catalog.refresh()
        await expect(plugins.updatePlugin('acme.tool')).rejects.toThrow(message)
        expect(plugins.info().plugins.find((p) => p.id === 'acme.tool')?.version).toBe('1.0.0')
        await expect.poll(stateOf, { timeout: 10_000 }).toBe('active')
        expect(await plugins.pluginCall('acme.tool', 'ping', [])).toBe('pong')
      })

      const inPluginsFolder = async (plugins: PluginManager) => {
        await cp(await source('1.0.0'), join(dir, 'plugins', 'tool'), { recursive: true })
        await plugins.load()
      }
      const BLOCKED = [{ id: 'acme.tool', versions: '2.0.0', reason: '含恶意代码' }]

      it.each([
        ['not installed', async () => {}, [], { update: false }],
        ['installed at an older version', installed, [], { installed: '1.0.0', update: true }],
        ['installed, its newer version blocked', installed, BLOCKED, { installed: '1.0.0', update: false, blocked: '含恶意代码' }],
        ['in a --plugins folder', inPluginsFolder, [], { installed: '1.0.0', update: false }],
      ])('the catalog lists version 2.0.0 of a plugin %s with whether it updates', async (_, setup, blocked, listed) => {
        const { plugins, catalog } = await start({})
        await setup(plugins, catalog)
        await publish([await source('2.0.0')], { blocked })
        await catalog.refresh()
        const entry = plugins.catalog().plugins.find((p) => p.id === 'acme.tool')
        expect(entry?.version).toBe('2.0.0')
        const { installed: version, update, blocked: reason } = entry!
        expect({ installed: version, update, blocked: reason }).toEqual(listed)
      })
      it('the catalog gives a plugin’s description as one line of text', async () => {
        const { plugins, catalog } = await start({})
        await publish([await source('2.0.0')], { edit: (entry) => ({ ...entry, description: '生成图片。\n‮设置 › 网络' }) })
        await catalog.refresh()
        expect(plugins.catalog().plugins.find((p) => p.id === 'acme.tool')?.description).toBe('生成图片。 设置 › 网络')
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

      it('a catalog copy of a built-in plugin goes once the app comes with that version', async () => {
        const { plugins, catalog, logs } = await start({ b: WAITS_FOR_MODELS }, { builtIn: join(dir, 'plugins'), pluginDirs: [] })
        const bundled = join(dir, 'plugins', 'b', 'manifest.json')
        const newer = join(dir, 'src', 'b')
        await cp(join(dir, 'plugins', 'b'), newer, { recursive: true })
        const manifest = JSON.parse(await readFile(bundled, 'utf8')) as Record<string, unknown>
        await writeFile(join(newer, 'manifest.json'), JSON.stringify({ ...manifest, version: '1.1.0' }))
        await publish([newer])
        await catalog.refresh()
        await plugins.updatePlugin('test.b')
        const b = () => plugins.info().plugins.find((p) => p.id === 'test.b')
        await expect.poll(() => b()?.state, { timeout: 10_000 }).toBe('active')
        await writeFile(bundled, JSON.stringify({ ...manifest, version: '1.1.0' }))
        await plugins.load()
        expect(b()).toMatchObject({ version: '1.1.0', builtIn: true })
        await expect(access(join(dir, 'data', 'installed-plugins', 'test.b'))).rejects.toMatchObject({ code: 'ENOENT' })
        expect(logs.state().entries.filter((e) => e.level === 'warn')).toEqual([])
      })
    })
  })
})
