import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GenerateRequest } from '@picreation/plugin-api'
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
import { PluginManager } from './pluginManager'
import { PrefsStore } from './prefs'
import { DEFAULT_NET, Workspace } from './workspace'

let dir: string
let plugins: PluginManager | undefined
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-plugins-'))
})
afterEach(async () => {
  vi.useRealTimers()
  await plugins?.stop()
  plugins = undefined
  await rm(dir, { recursive: true, force: true })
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
 * Backend `b`'s check tells its process id, its generate finishes once the model library changes, and its resume
 * answers with the state and credentials it was given.
 */
const WAITS_FOR_MODELS = `export function activate(context) {
  context.backends.register({
    id: 'b',
    catalog: () => ${CATALOG},
    onCatalog: () => {},
    check: () => ({ ok: true, pid: process.pid }),
    generate: () => new Promise((resolve) => context.models.onChange(() => resolve({ pid: process.pid }))),
    resume: async (request, state, job) => ({ resumed: state, credentials: job.credentials }),
  })
}`

/** A manager over plugins `test.a` and `test.b`, with backends `a` and `b`; resolves once both are active. */
async function start(): Promise<{ plugins: PluginManager; calls: BackendCalls }> {
  for (const [name, source] of [
    ['a', CRASHES_ON_CHECK],
    ['b', WAITS_FOR_MODELS],
  ] as const) {
    await mkdir(join(dir, 'plugins', name), { recursive: true })
    const manifest = {
      schemaVersion: 2,
      id: `test.${name}`,
      version: '1.0.0',
      name: `test.${name}`,
      engines: { '@picreation/plugin-api': '^0.5.0' },
      host: 'host.mjs',
      contributes: { backends: [{ id: name, name }] },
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
  )
  const attach = vi.spyOn(backends, 'attach')
  const logs = new Logs(() => {})
  const contributions = new Contributions(APP_MANIFEST, () => {})
  const net = new Net({ rules: async () => ({ upstreams: [], mirrors: [], problems: [] }), settings: () => DEFAULT_NET, error: () => {} })
  plugins = new PluginManager({
    dataDir: data,
    pluginDirs: [join(dir, 'plugins')],
    vault: { load: async () => ({}), save: async () => {} },
    prefs,
    logs,
    components: new Components(join(data, 'components'), net, () => {}),
    gpu: { devices: async () => [] },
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
    steps: new EditSteps({ contributions, invoke: () => Promise.reject(new Error('not used')), backends, codec, assetPath: () => null }),
    net: () => DEFAULT_NET,
    execute: () => {
      throw new Error('no plugin here edits a document')
    },
    changed: () => {},
  })
  await plugins.load()
  await expect.poll(() => states(), { timeout: 10_000 }).toEqual({ 'test.a': 'active', 'test.b': 'active' })
  return { plugins, calls: attach.mock.lastCall![1] }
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
    vi.advanceTimersByTime(1_000)
    await expect.poll(() => states(), { timeout: 10_000 }).toEqual({ 'test.a': 'active', 'test.b': 'active' })
    expect(await pidOf(calls)).toBe(pid)
  })
})
