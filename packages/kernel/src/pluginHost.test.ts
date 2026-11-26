import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostedPlugin } from './plugin-host/protocol'
import { PluginHost, type HostEvents } from './pluginHost'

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
    need: async () => '',
    log: () => {},
    shared: () => ({ dir, models: [], downloads: [], proxy: '' }),
    register: async () => {},
    classify: () => {},
    enqueue: async () => '',
    cancelDownload: () => {},
    ...overrides,
  }
}

/** Starts a host for a plugin whose host entry is `source`. */
async function start(source: string, on: HostEvents, plugin: Partial<HostedPlugin> = {}): Promise<PluginHost> {
  const entry = join(dir, 'plugin.mjs')
  await writeFile(entry, source)
  host = new PluginHost({ id: 'test.c', entry, dataDir: dir, settings: {}, credentials: {}, backends: [], ...plugin }, on)
  return host
}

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
    const host = await start(NOTES, events({ catalog: (_, catalog) => (note = catalog?.note) }), {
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

    // MOSS_SERVER is the moss plugin's to read, not every plugin's.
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
      let seen: Record<string, string> | undefined
      const source = 'export function activate(context) { context.log(JSON.stringify(process.env)) }'
      await start(source, events({ log: (source, _, line) => source === 'test.c' && (seen = JSON.parse(line)) }))
      await expect.poll(() => seen, { timeout: 10_000 }).toBeDefined()
      expect(seen?.[name]).toBe(passed ? SET[name] : undefined)
    })
  })
})
