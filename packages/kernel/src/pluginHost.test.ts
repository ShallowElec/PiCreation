import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackendCatalog } from '@picreation/plugin-api'
import { callUnderWay, CallRecord } from './activity'
import { Ask, shownTo } from './ask'
import { Clients } from './clients'
import { workUnderWay } from './downloadWork'
import { Downloads } from './downloads'
import type { LedgerEntry } from './ledger'
import type { ModelLibrary } from './modelLibrary'
import { Net } from './net/service'
import { oomKills } from './oomKills'
import type { HostedPlugin } from './plugin-host/protocol'
import { pluginApi, PluginApiError, type Payer, type PluginApiOptions, type ProjectPluginApi } from './pluginApi'
import { ENGINE_GRACE_MS, ENGINE_LIMIT_MS, PluginError, PluginHost, type HostEvents } from './pluginHost'
import { StartError } from './processes'
import { machineBackendsRoutes } from './routes/backends'
import { STRUCK_REASON } from './shared/api'
import type { Aside } from './runs'
import type { AskAnswer } from './shared/ask'
import type { Principal } from './shared/auth'
import { DEFAULT_NET } from './shared/prefs'
import { NOTHING, SpendGate, type Spending } from './spend'

vi.mock('./oomKills', { spy: true })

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
    restarting: () => {},
    library: () => {},
    status: () => {},
    log: () => {},
    ownFolders: () => [dir],
    shared: () => ({ models: { dir, models: [] }, families: {}, downloads: [], proxy: '' }),
    api: async () => undefined,
    emit: () => {},
    exited: () => {},
    silent: () => {},
    heard: () => {},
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
async function start(source: string, on: HostEvents, plugin: Partial<HostedPlugin> = {}): Promise<PluginHost> {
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
      ...plugin,
    },
    'Test',
    on,
  )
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
    const host = await start(NOTES, events({ api: reports((_, catalog) => (note = catalog.note)) }), {
      credentials: { url: 'http://a' },
      backends: [{ id: 'b', name: 'B' }],
    })
    await noted().toBe('http://a')
    await host.credentials({})
    await noted().toBe('none')
    await host.credentials({ url: 'http://b' })
    await noted().toBe('http://b')
  })

  it('answers a change of credentials once the plugin has taken it up, as its listeners settled', { timeout: 20_000 }, async () => {
    // Takes the address up a turn later, as asking an engine at it would.
    const later = `export function activate(context) {
  let note = 'none'
  const listeners = new Set()
  context.backends.register({
    id: 'b',
    catalog: () => ({ ready: true, note, models: [], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }),
    onCatalog: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
    generate: async () => { throw new Error('not used') },
  })
  context.credentials.onChange(async () => {
    await new Promise((resolve) => setImmediate(resolve))
    note = context.credentials.get('url') ?? 'none'
    for (const listener of listeners) listener()
  })
}`
    let note: string | undefined
    const host = await start(later, events({ api: reports((_, catalog) => (note = catalog.note)) }), { backends: [{ id: 'b', name: 'B' }] })
    await expect.poll(() => note, { timeout: 10_000 }).toBe('none')
    await host.credentials({ url: 'http://b' })
    expect(note).toBe('http://b')
  })

  it('reports its backends as not ready when it fails to activate, so nothing waits for them to start', async () => {
    const seen: [string, unknown][] = []
    await start("export function activate() { throw new Error('boom') }", events({ catalog: (b, c) => seen.push([b, c?.problem]) }), {
      backends: [{ id: 'b', name: 'B' }],
    })
    await expect.poll(() => seen, { timeout: 10_000 }).toEqual([['b', '插件启动失败']])
  })

  it('fails to start, its backends with it, when the system cannot begin its process, with what the system said apart', async () => {
    const told: (string | undefined)[] = []
    const node = process.execPath
    process.execPath = join(dir, 'gone')
    try {
      const host = await start(CRASHES, events({ catalog: (_, catalog) => told.push(catalog?.problem) }), {
        backends: [{ id: 'b', name: 'B' }],
      })
      const reason = '无法启动插件进程：找不到要用的文件或文件夹，它可能已被移走或删除'
      await expect
        .poll(() => host.status(), { timeout: 10_000 })
        .toEqual({ state: 'failed', reason, detail: expect.stringContaining('ENOENT') })
      expect(told).toEqual(['插件启动失败'])
    } finally {
      process.execPath = node
    }
  })

  it.each([
    ['tells so', () => join(dir, 'gone')],
    ['throws at once', () => 'no\0program'],
  ])('leaves a line in the log when the system %s that it cannot begin the process', async (_, program) => {
    const lines: string[] = []
    const node = process.execPath
    process.execPath = program()
    try {
      const host = await start(CRASHES, events({ log: (_source, level, text) => lines.push(`${level}: ${text}`) }))
      await expect.poll(() => host.status(), { timeout: 10_000 }).toMatchObject({ state: 'failed' })
      expect(lines[0]).toMatch(/^error: plugin test\.c process error: /)
    } finally {
      process.execPath = node
    }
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

  it('gives the backends of a plugin it strikes the reason the plugins page gives, rather than none', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const told: (string | null)[] = []
    const host = await start(CRASHES, events({ catalog: (_, catalog) => told.push(catalog?.problem ?? null) }), {
      backends: [{ id: 'b', name: 'B' }],
    })
    const status = () => expect.poll(() => host.status(), { timeout: 10_000 })
    await status().toEqual({ state: 'crashed', restartIn: 1_000 })
    vi.advanceTimersByTime(1_000)
    await status().toEqual({ state: 'crashed', restartIn: 2_000 })
    vi.advanceTimersByTime(2_000)
    await status().toEqual({ state: 'struck' })
    expect(told).toEqual([STRUCK_REASON])
  })

  it('tells the call a crash ends which engine went and that it comes back, or, as each call after it, how to start one struck off', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const source = `export function activate(context) {
  context.backends.register({ id: 'b', catalog: () => ({ ready: true, models: [] }), onCatalog: () => {}, check: () => process.exit(3) })
}`
    const host = await start(source, events(), { backends: [{ id: 'b', name: '引擎甲' }] })
    const up = () => expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
    const crash = () => host.invoke('backend:b', 'check', [{}, {}])
    const back = '「引擎甲」意外退出，会自动重新启动，可以再试一次'
    await up()
    await expect(crash()).rejects.toThrow(back)
    await expect(crash()).rejects.toThrow('正在启动「Test」')
    vi.advanceTimersByTime(1_000)
    await up()
    await expect(crash()).rejects.toThrow(back)
    vi.advanceTimersByTime(2_000)
    await up()
    await expect(crash()).rejects.toThrow(STRUCK_REASON)
    await expect(crash()).rejects.toThrow(STRUCK_REASON)
  })

  it.each([
    [
      'that memory may have run out when the system killed the plugin',
      8,
      { message: '「引擎甲」意外退出，可能是内存不足，会自动重新启动，请关闭占用内存的程序后重试', code: 'exited' },
    ],
    [
      'no more than that memory can be why when the system did not kill it',
      7,
      { message: '「引擎甲」被系统或其他程序结束，内存不足时也会这样，会自动重新启动，可以再试一次' },
    ],
  ])('says %s', async (_, after, said) => {
    vi.mocked(oomKills).mockReturnValueOnce(7).mockReturnValueOnce(after)
    const source = `export function activate(context) {
  const killed = () => process.kill(process.pid, 'SIGKILL')
  context.backends.register({ id: 'b', catalog: () => ({ ready: true, models: [] }), onCatalog: () => {}, generate: killed })
}`
    const host = await start(source, events(), { backends: [{ id: 'b', name: '引擎甲' }] })
    await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
    await expect(host.invoke('backend:b', 'generate', [{}, {}])).rejects.toMatchObject(said)
  })

  it('does not ask to try again what a platform may already charge for, when a crash ends it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const source = `export function activate(context) {
  context.backends.register({ id: 'b', catalog: () => ({ ready: true, models: [] }), onCatalog: () => {}, generate: () => process.exit(3) })
}`
    const host = await start(source, events(), { backends: [{ id: 'b', name: 'fal' }] })
    const told: string[] = []
    for (const restartIn of [1_000, 2_000, 0]) {
      await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
      await host
        .invoke('backend:b', 'generate', [{}, {}], { cloud: true })
        .catch((error: Error) => told.push(`${error.name}: ${error.message}`))
      vi.advanceTimersByTime(restartIn)
    }
    const maybe = '这次生成可能已经提交，请先查看结果或平台账单'
    expect(told).toEqual([
      `PluginGone: 「fal」意外退出，正在重新启动。${maybe}`,
      `PluginGone: 「fal」意外退出，正在重新启动。${maybe}`,
      `PluginGone: 「fal」多次意外退出，已停止运行。${maybe}`,
    ])
  })

  it('tells a call to a plugin still activating that it is starting, not that it lacks what was called', async () => {
    const host = await start('export const activate = () => new Promise(() => {})', events())
    await expect(host.invoke('editStep:cut', 'plan', [])).rejects.toThrow('正在启动「Test」')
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

  it('tells a plugin what the families are called, and again when that changes', async () => {
    const said: string[] = []
    const source = `export function activate({ models, log }) {
  const tell = () => log('named ' + models.familyName('mochi'))
  models.onChange(tell)
  tell()
}`
    const host = await start(source, events({ log: (_, __, line) => void (line.startsWith('named') && said.push(line)) }))
    await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
    host.event('families', { mochi: 'Mochi 1' })
    await expect.poll(() => said, { timeout: 10_000 }).toEqual(['named undefined', 'named Mochi 1'])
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
      { backends: [{ id: 'b', name: 'B' }] },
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
     * out of memory with a fix and something that is none, or `said`, then with what its engine said, `full` or `bug`, then
     * with an error that is none of the contract's, or `offline`, then it fails as a fetch does whose connection
     * broke off in a way the system gives no code for. Its key check fails as a fetch does that nothing answers.
     */
    const BACKEND = `const offline = (under) => new Error('无法连接平台', { cause: new TypeError('fetch failed', { cause: under }) })
const refused = () => offline(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' }))
export function activate(context) {
  context.backends.register({
    id: 'b',
    catalog: () => ({ ready: true, models: [], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }),
    onCatalog: () => () => {},
    check: async (request) => ({ ok: true, prompt: request.prompt }),
    checkKey: () => Promise.reject(refused()),
    generate: (request, job) => request.prompt === 'offline'
      ? Promise.reject(offline(new Error('other side closed')))
      : request.prompt === 'oom'
      ? Promise.reject(Object.assign(new Error('显存不足'), {
          code: 'out_of_memory',
          fixes: [{ label: '改用省显存模式', setting: 'vram', value: 'low' }, { label: 7 }],
        }))
      : request.prompt === 'full'
      ? Promise.reject(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }))
      : request.prompt === 'bug'
      ? Promise.reject(new TypeError('picture.map is not a function for ' + job.credentials.key))
      : request.prompt === 'said'
      ? Promise.reject(Object.assign(new Error('缺少节点「A」'), { said: 'no A in /opt/engine/a.py for ' + job.credentials.key }))
      : new Promise((resolve) => {
      job.submitted({ id: 'j1' })
      job.progress({ fraction: 0.5 })
      if (request.prompt === 'leak') throw new Error('平台返回 ' + job.credentials.key, { cause: new Error(encodeURIComponent(job.credentials.key)) })
      if (request.prompt === 'hang') return
      if (request.prompt === 'slow') return job.signal.addEventListener('abort', () => job.progress({ fraction: 0.6 }))
      if (request.prompt === 'confirm') return job.signal.addEventListener('abort', () => { job.ended(); resolve({ outputs: [] }) })
      if (request.prompt !== 'wait') resolve({ outputs: [] })
      else job.signal.addEventListener('abort', () => { context.log('aborted'); resolve({ outputs: [] }) })
    }),
  })
}`
    async function active(on: HostEvents = events()): Promise<PluginHost> {
      const host = await start(BACKEND, on, { backends: [{ id: 'b', name: '火山方舟' }] })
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

    it('answers text with null for an exporter that leaves the optional method out', async () => {
      const plain = `export function activate(context) {
  context.exporters.register('e', { embed: async () => { throw new Error('not used') } })
}`
      const host = await start(plain, events(), { exporters: ['e'] })
      await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
      expect(await host.invoke('exporter:e', 'text', [{ name: '灯塔', recipe: null, edits: [] }])).toBeNull()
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

    it('rejects with what the engine said and logs it, both without the computer’s paths and the call’s key', async () => {
      const lines: string[] = []
      const host = await active(events({ log: (from, level, line) => lines.push(`${from} ${level} ${line}`) }))
      const failed = await host.invoke('backend:b', 'generate', [{ prompt: 'said' }, { key: 'sk-secret' }]).catch((error: unknown) => error)
      expect(failed).toMatchObject({ message: '缺少节点「A」', code: 'engine_error', detail: 'no A in a.py for ••••' })
      expect(lines).toContainEqual('test.c warn 「火山方舟」的原文：no A in a.py for ••••')
    })

    it.each([
      ['generate', 'warn', [{ prompt: 'offline' }, {}], '「火山方舟」生成失败：无法连接平台（fetch failed: other side closed）'],
      // The platform's card shows what the check found, so it is no new problem to count. A connection the system
      // names by its code is said in words, with only the code kept.
      ['checkKey', 'info', [{}], '检查「火山方舟」的密钥失败：无法连接（ECONNREFUSED）'],
    ])(
      'rejects %s with the plugin’s message and writes what lay under it to the log at %s, naming the backend',
      async (method, level, args, line) => {
        const lines: string[] = []
        const host = await active(events({ log: (from, level, line) => lines.push(`${from} ${level} ${line}`) }))
        await expect(host.invoke('backend:b', method, args)).rejects.toThrow(/^无法连接平台$/)
        expect(lines).toContainEqual(`test.c ${level} ${line}`)
      },
    )

    it.each([
      ['the system’s', 'full', '磁盘空间不足，腾出空间后重试', 'ENOSPC: no space left on device, write'],
      ['a bug’s', 'bug', '操作未完成，请重试', 'picture.map is not a function for ••••'],
    ])('puts an error that is %s into words, with its own apart, which the log keeps once', async (_, prompt, message, detail) => {
      const warned: string[] = []
      const host = await active(events({ log: (_, level, line) => level === 'warn' && warned.push(line) }))
      const failed = await host.invoke('backend:b', 'generate', [{ prompt }, { key: 'sk-secret' }]).catch((error: unknown) => error)
      expect(failed).toMatchObject({ message, detail })
      expect(warned).toEqual([`「火山方舟」生成失败：${message}（${detail}）`])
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

    it('masks the actual credential in a backend error and its logged causes before they leave the host', async () => {
      const said: string[] = []
      const host = await active(events({ log: (from, _, line) => from === 'test.c' && said.push(line) }))
      const key = 'private/value'
      await expect(host.invoke('backend:b', 'generate', [{ prompt: 'leak' }, { key }])).rejects.toThrow('平台返回 ••••')
      expect(said.join(' ')).not.toContain('private')
    })

    it('hears that a job called off is over before its call ends', async () => {
      const host = await active()
      const abort = new AbortController()
      const seen: string[] = []
      const running = host.invoke('backend:b', 'generate', [{ prompt: 'confirm' }, {}], {
        signal: abort.signal,
        progress: (kind) => {
          seen.push(kind)
          abort.abort()
        },
      })
      await expect(running).rejects.toThrow()
      expect(seen).toContain('ended')
    })

    it('bounds the wait for a silent cloud plugin only after cancellation', async () => {
      const host = await active()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const abort = new AbortController()
      const running = host.invoke('backend:b', 'generate', [{ prompt: 'hang' }, {}], {
        signal: abort.signal,
        timeoutMs: null,
        cloud: true,
      })
      vi.advanceTimersByTime(60000)
      abort.abort()
      const pending = () => Promise.race([running.catch(() => 'over'), Promise.resolve().then(() => 'pending')])
      await vi.advanceTimersByTimeAsync(14999)
      expect(await pending()).toBe('pending')
      await vi.advanceTimersByTimeAsync(1)
      expect(await pending()).toBe('over')
    })

    it('tells of an engine that has not answered a cancel after a minute, and still takes its answer', async () => {
      const silent = vi.fn()
      const host = await active(events({ silent }))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const abort = new AbortController()
      const running = host.invoke('backend:b', 'generate', [{ prompt: 'hang' }, {}], { signal: abort.signal, timeoutMs: null })
      const over = expect(running).rejects.toThrow('插件已停止')
      vi.advanceTimersByTime(ENGINE_GRACE_MS)
      const reason = new Error('插件已停止')
      abort.abort(reason)
      vi.advanceTimersByTime(ENGINE_GRACE_MS - 1)
      expect([silent.mock.calls, host.silent]).toEqual([[], false])
      vi.advanceTimersByTime(1)
      expect([silent.mock.calls, host.silent]).toEqual([[[reason]], true])
      vi.useRealTimers()
      await host.stop()
      await over
      expect(host.silent).toBe(false)
    })

    it('counts the minute from the last report of an engine that is only slow to stop', async () => {
      const [silent, progress] = [vi.fn(), vi.fn()]
      const host = await active(events({ silent }))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const abort = new AbortController()
      const options = { signal: abort.signal, timeoutMs: null, progress }
      const over = expect(host.invoke('backend:b', 'generate', [{ prompt: 'slow' }, {}], options)).rejects.toThrow()
      const reported = (fraction: number) =>
        expect.poll(() => progress.mock.calls, { timeout: 10_000 }).toContainEqual(['progress', { fraction }])
      await reported(0.5)
      abort.abort()
      // Polling moves the faked clock on too, so none of these goes to the last moment.
      vi.advanceTimersByTime(ENGINE_GRACE_MS / 2)
      await reported(0.6)
      vi.advanceTimersByTime(ENGINE_GRACE_MS * 0.8)
      expect(silent).not.toHaveBeenCalled()
      vi.advanceTimersByTime(ENGINE_GRACE_MS * 0.2)
      expect(silent).toHaveBeenCalledOnce()
      vi.useRealTimers()
      await host.stop()
      await over
    })

    it('tells of an engine that works on after a cancel, reporting all the while, once five minutes are over', async () => {
      const silent = vi.fn()
      const host = await active(events({ silent }))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const abort = new AbortController()
      const run = host.invoke('backend:b', 'generate', [{ prompt: 'hang' }, {}], { signal: abort.signal, timeoutMs: null })
      const over = expect(run).rejects.toThrow()
      abort.abort()
      for (let at = 0; at < ENGINE_LIMIT_MS; at += ENGINE_GRACE_MS / 2) {
        expect(silent).not.toHaveBeenCalled()
        host.heard(abort.signal.reason)
        vi.advanceTimersByTime(ENGINE_GRACE_MS / 2)
      }
      expect(silent).toHaveBeenCalledOnce()
      vi.useRealTimers()
      await host.stop()
      await over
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

    describe('once a call ran out of time', () => {
      const read = (what: string, timeoutMs?: number) =>
        host!.invoke('importer:i', 'read', [what, 'image/png'], { timeoutMs: timeoutMs ?? null })
      beforeEach(async () => {
        const source = `export function activate(context) {
  context.importers.register('i', { read: (what) => {
    while (what === 'loops');
    return what === 'waits' ? new Promise(() => {}) : what
  } })
}`
        await start(source, events(), { importers: ['i'] })
        await expect.poll(() => host!.status().state, { timeout: 10_000 }).toBe('active')
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      })

      it(
        'ends a plugin that hears nothing for ten seconds, fails what else it was asked, and starts it again',
        { timeout: 20_000 },
        async () => {
          const late = expect(read('loops', 5_000)).rejects.toThrow('插件「Test」没有在 5 秒内回应')
          const other = expect(read('fine')).rejects.toThrow('插件「Test」停止响应，正在重启')
          vi.advanceTimersByTime(5_000)
          await late
          vi.advanceTimersByTime(10_000)
          await other
          await expect.poll(() => host!.status(), { timeout: 10_000 }).toEqual({ state: 'crashed', restartIn: 1_000 })
          vi.advanceTimersByTime(1_000)
          await expect.poll(() => host!.status().state, { timeout: 10_000 }).toBe('active')
          expect(await read('fine')).toBe('fine')
        },
      )

      it('does not invite a second paid run once it ended one, nor say that memory ran out', { timeout: 20_000 }, async () => {
        const late = expect(read('loops', 5_000)).rejects.toThrow('没有在 5 秒内回应')
        const paid = expect(host!.invoke('importer:i', 'read', ['fine'], { timeoutMs: null, cloud: true })).rejects.toMatchObject({
          // So that the job it sent is waited for again rather than ordered anew.
          name: 'PluginGone',
          message: '「Test」停止响应，正在重新启动。这次生成可能已经提交，请先查看结果或平台账单',
        })
        vi.advanceTimersByTime(5_000)
        await late
        vi.advanceTimersByTime(10_000)
        // Asked of the process ended just now, before it is gone.
        const next = expect(read('fine')).rejects.toThrow('「Test」意外退出，会自动重新启动，可以再试一次')
        await Promise.all([paid, next])
      })

      it('leaves one alone that hears what it is asked and only takes long', { timeout: 20_000 }, async () => {
        const late = expect(read('waits', 5_000)).rejects.toThrow('没有在 5 秒内回应')
        vi.advanceTimersByTime(5_000)
        await late
        // It said that it is alive before it answers this.
        await read('fine')
        vi.advanceTimersByTime(60_000)
        expect([host!.status().state, await read('fine')]).toEqual(['active', 'fine'])
      })
    })
  })

  it('reports shared requests without a byte change and withdraws them through the plugin queue', async () => {
    const queue = new Downloads(
      join(dir, 'downloads.json'),
      {
        changed: (list) => host?.event('downloads', list),
        finished: async () => {},
        error: (message) => {
          throw new Error(message)
        },
      },
      { download: async () => Promise.reject(new Error('unexpected download')) },
    )
    queue.limit(0)
    const api = pluginApi({ queue } as PluginApiOptions)
    const source = `export function activate({ downloads, log }) {
  downloads.onProgress((d) => {
    const request = downloads.list().find((item) => item.id === d.id)?.shared?.[0]
    log(d.name + ':' + (request?.group ?? d.group ?? d.state))
    if (request) downloads.cancel(request.id)
    if (!d.group && d.state === 'queued') downloads.cancel(d.id)
  })
}`
    const seen: string[] = []
    const caller = { id: 'test.c', actor: 'plugin:test.c' as const }
    const plugin = await start(
      source,
      events({
        api: (_, method, args) => api.call(caller, method, args),
        log: (from, _, line) => from === caller.id && seen.push(line),
      }),
    )
    try {
      await expect.poll(() => plugin.status().state, { timeout: 10_000 }).toBe('active')
      const file = { file: join(dir, 'encoder'), urls: ['https://example.org/m'], name: 'encoder' }
      const id = queue.add(caller.id, { ...file, group: { id: 'base', name: 'Base' } })
      queue.add(caller.id, { ...file, group: { id: 'sft', name: 'SFT' } })
      await expect.poll(() => seen).toEqual(['encoder:base', 'encoder:sft', 'encoder:base'])
      expect(queue.list()).toMatchObject([{ id, state: 'queued', group: 'base' }])
      expect(queue.list()[0]?.shared).toBeUndefined()
      queue.add(caller.id, { ...file, file: join(dir, 'single'), name: 'single' })
      await expect.poll(() => seen.at(-1)).toBe('single:cancelled')
    } finally {
      await queue.close()
    }
  })

  it('keeps simultaneous plugin downloads in the agent tool calls that asked for them', async () => {
    const source = `export function activate(context) {
  context.agentTools.register('get', async ({ file }) => {
    const id = await context.downloads.enqueue({ into: 'models', name: file, file, urls: ['https://example.org/m'] })
    return { text: id }
  })
}`
    const on = events({
      api: async (_, method) => (method === 'downloads.enqueue' ? callUnderWay.getStore()?.id : undefined),
    })
    const host = await start(source, on, { agentTools: ['get'] })
    await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
    const ask = (file: string) => callUnderWay.run(new CallRecord(file), () => host.invoke('agentTool:get', 'run', [{ file }, file]))
    expect(await Promise.all([ask('one'), ask('two')])).toEqual([{ text: 'one' }, { text: 'two' }])
  })

  it.each(['installed', 'failed', 'closed'])('follows multi-file library work until the plugin reports %s', async (state) => {
    const source = `export function activate(context) {
  let status = 'available'
  const listeners = new Set()
  context.backends.register({
    id: 'shelf',
    catalog: () => ({ ready: true, models: [], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }),
    onCatalog: () => () => {},
    library: {
      state: () => ({ items: [{ id: 'm', kind: 'model', name: 'model', state: status, problem: 'failed' }] }),
      onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
      download: () => {
        status = 'downloading'
        void (async () => {
          for (const file of ['one', 'two']) await context.downloads.enqueue({ into: 'models', name: file, file, urls: ['https://example.org/m'] })
          if ('${state}' === 'closed') return
          status = '${state}'
          for (const fn of listeners) fn()
        })()
      },
    },
  })
}`
    const calls: (string | undefined)[] = []
    const on = events({
      api: async (_, method) => {
        if (method === 'downloads.enqueue') calls.push(callUnderWay.getStore()?.id)
      },
    })
    const host = await start(source, on, { backends: [{ id: 'shelf', name: 'shelf' }] })
    await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
    const jobs: Promise<unknown>[] = []
    const transfer = { agent: 'owner', signal: new AbortController().signal, file: () => {}, follow: (p: Promise<unknown>) => jobs.push(p) }
    await callUnderWay.run(new CallRecord('asked'), () => workUnderWay.run(transfer, () => host.invoke('library:shelf', 'download', ['m'])))
    const ended = Promise.allSettled(jobs)
    await expect.poll(() => calls.length).toBe(2)
    if (state === 'closed') await host.stop()
    expect(await ended).toMatchObject([{ status: state === 'installed' ? 'fulfilled' : 'rejected' }])
    expect(calls).toEqual(['asked', 'asked'])
  })

  it('ends tracked upgrades and activations with the refusal even when a build remains installed', async () => {
    const source = `export function activate(context) {
  const items = [
    { id: 'old', kind: 'engine', name: 'active', state: 'update', active: true },
    { id: 'tool', kind: 'model', name: 'optional', state: 'update' },
    { id: 'new', kind: 'engine', name: 'candidate', state: 'available' },
  ]
  const listeners = new Set()
  const notify = () => { for (const fn of listeners) fn() }
  context.backends.register({
    id: 'shelf',
    catalog: () => ({ ready: true, models: [], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }),
    onCatalog: () => () => {},
    library: {
      state: () => ({ items }),
      onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
      download: (id) => {
        const item = items.find((i) => i.id === id)
        item.state = 'downloading'
        notify()
        queueMicrotask(() => {
          item.state = id === 'new' ? 'installed' : 'update'
          item.problem = id === 'new' ? '新引擎无法启动' : '安装包校验失败'
          notify()
        })
      },
    },
  })
}`
    const host = await start(source, events(), { backends: [{ id: 'shelf', name: 'shelf' }] })
    await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
    const jobs: Promise<unknown>[] = []
    const transfer = { agent: 'owner', signal: new AbortController().signal, file: () => {}, follow: (p: Promise<unknown>) => jobs.push(p) }
    for (const id of ['old', 'tool', 'new']) {
      await workUnderWay.run(transfer, () => host.invoke('library:shelf', 'download', [id]))
      await expect(jobs.at(-1)).rejects.toThrow(id === 'new' ? '新引擎无法启动' : '安装包校验失败')
    }
  })

  it.each(['finish', 'stop', 'shared'])('follows a quiet install past the archive download, then %s', async (how) => {
    const source = `export function activate(context) {
  let state = 'available'
  let stopped = false
  const listeners = new Set()
  const tell = (next) => { state = next; for (const fn of listeners) fn() }
  context.commands.register('phase', (next) => { if (next) tell(next); return stopped })
  context.backends.register({
    id: 'shelf',
    catalog: () => ({ ready: true, models: [], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }),
    onCatalog: () => () => {},
    library: {
      state: () => ({ items: [{ id: 'm', kind: 'engine', name: 'engine', state }] }),
      onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
      download: () => { tell('downloading'); void context.python.install('env') },
      cancel: () => { stopped = true; tell('available') },
    },
  })
}`
    const asked = Promise.withResolvers<string | undefined>()
    const host = await start(
      source,
      events({
        api: async (_, method) => {
          if (method === 'python.install') asked.resolve(workUnderWay.getStore()?.agent)
        },
      }),
      { backends: [{ id: 'shelf', name: 'shelf' }], commands: ['phase'] },
    )
    await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
    const stop = new AbortController()
    const jobs: Promise<unknown>[] = []
    const transfer = { agent: 'owner', signal: stop.signal, file: () => {}, follow: (job: Promise<unknown>) => jobs.push(job) }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await workUnderWay.run(transfer, () => host.invoke('library:shelf', 'download', ['m']))
    const ended = Promise.allSettled(jobs)
    expect(await asked.promise).toBe('owner')
    const phase = (state?: string) => host.invoke('command:phase', 'run', [state])
    // Some engines report available between the last queue notification and the beginning of extraction.
    await phase('available')
    await phase('downloading')
    await vi.advanceTimersByTimeAsync(120_000)
    vi.useRealTimers()
    if (how === 'shared') await host.invoke('library:shelf', 'download', ['m'])
    if (how !== 'finish') stop.abort()
    expect(await phase()).toBe(how === 'stop')
    if (how !== 'stop') await phase('installed')
    expect(await ended).toMatchObject([{ status: how === 'stop' ? 'rejected' : 'fulfilled' }])
  })

  it('hands the kernel the person a call is for with each question the plugin asks while answering it', async () => {
    const source = `export function activate(context) {
  context.commands.register('ask', () => context.ask({ title: '继续吗？', accept: '继续' }))
}`
    const accounts: (string | undefined)[] = []
    const on = events({
      api: async (_, method, _args, _call, during) => {
        if (method === 'ask') accounts.push(during?.account)
        return true
      },
    })
    const host = await start(source, on, { commands: ['ask'] })
    await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
    await host.invoke('command:ask', 'run', [{}], { account: 'ann' })
    expect(accounts).toEqual(['ann'])
  })

  it('ends the question about a spend once the call it is made in runs out of time, so a later yes spends nothing', async () => {
    const source = `export function activate(context) {
  context.commands.register('dub', () =>
    context.spend
      .run({ title: '生成配音', estimate: { amount: 0.5, currency: 'CNY' } }, async () => context.log('spent'))
      .catch((error) => context.log(error.message)))
}`
    const entries: LedgerEntry[] = []
    const project: Spending = {
      bus: { document: { nodes: {}, edges: {} } },
      runs: { states: () => [], origin: () => undefined, agreed: () => undefined },
      ledger: {
        total: () => entries.flatMap((e) => e.cost),
        spentBy: () => [],
        outsideRuns: () => [],
        add: async (entry) => void entries.push(entry),
      },
      job: () => 'nothing runs',
      estimate: async () => NOTHING,
      priceable: async () => undefined,
      charged: () => [],
      lostJob: () => undefined,
      othersJobs: () => [],
      openCosts: () => [],
      generate: () => {},
      runSteps: () => {},
      continueRuns: () => {},
    }
    let accept: (() => void) | undefined
    const gate = new SpendGate({
      session: () => project,
      budget: () => ({ amount: 0.4, currency: 'CNY' }),
      // As the app's questions do, one ends as cancelled once its signal aborts.
      ask: (_, signal) =>
        new Promise<AskAnswer>((resolve) => {
          accept = () => resolve({ action: 'accept', values: {} })
          signal?.addEventListener('abort', () => resolve({ action: 'cancel' }), { once: true })
        }),
      warn: (message) => expect.fail(message),
    })
    const projectApi: Partial<ProjectPluginApi> = { spend: gate }
    const api = pluginApi({ projectApi } as PluginApiOptions)
    const caller = { id: 'test.c', actor: 'plugin:test.c' as const }
    const said: string[] = []
    const on = events({
      api: (_, method, args, _call, during) => api.call({ ...caller, ...during }, method, args),
      log: (from, _, line) => from === 'test.c' && said.push(line),
    })
    const host = await start(source, on, { commands: ['dub'] })
    await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const payer: Payer = (spend) => gate.run({ ...spend, actor: 'user' })
    const running = host.invoke('command:dub', 'run', [{}], { spend: payer })
    const failed = expect(running).rejects.toMatchObject({ code: 'unavailable' })
    await expect.poll(() => accept, { timeout: 10_000 }).toBeDefined()
    vi.advanceTimersByTime(60_000)
    await failed
    accept?.()
    await expect.poll(() => said, { timeout: 10_000 }).toContain('未生成配音：已取消花费确认')
    expect(said).not.toContain('spent')
    expect(entries).toEqual([])
  })

  it('asks what a plugin asks while it answers a call the way that call says, as a run in the queue stands aside', async () => {
    const source = `export function activate(context) {
  context.commands.register('dub', () => context.ask({ title: '继续？', accept: '继续' }))
}`
    const ask = async (): Promise<AskAnswer> => ({ action: 'accept', values: {} })
    const projectApi: Partial<ProjectPluginApi> = { ask }
    const name: PluginApiOptions['name'] = () => 'C'
    const api = pluginApi({ projectApi, name } as PluginApiOptions)
    const caller = { id: 'test.c', actor: 'plugin:test.c' as const }
    const on = events({ api: (_, method, args, _call, during) => api.call({ ...caller, ...during }, method, args) })
    const host = await start(source, on, { commands: ['dub'] })
    await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
    const stood: unknown[] = []
    const aside: Aside = async (question) => {
      const answer = await question()
      stood.push(answer)
      return answer
    }
    expect(await host.invoke('command:dub', 'run', [{}], { aside })).toBe(true)
    expect(stood).toEqual([{ action: 'accept', values: {} }])
  })

  describe('model licences', () => {
    const person: Principal = {
      id: 'p',
      kind: 'person',
      name: 'P',
      scopes: ['admin', 'run'],
      createdAt: 0,
      expiresAt: null,
      account: 'ann',
    }
    const member: Principal = { ...person, id: 'b', account: 'bob', scopes: ['run'] }

    async function shelf(online = true, install: (signal: AbortSignal) => Promise<void> = async () => {}) {
      const source = `export function activate(ctx) {
  const licence = () => ({ name: 'NC', commercial: false, terms: ctx.settings.get('terms') ?? '仅限研究', url: 'https://example.org/terms' })
  const model = () => ({ id: 'm', name: 'Test model', licence: licence() })
  const offers = ctx.models.offers(() => [{
    ...model(), setup: { python: 'env' },
    files: [{ name: 'm', file: 'm.onnx', into: 'models', size: 10, sha256: '1'.repeat(64), urls: ['https://example.org/m'] }],
  }])
  ctx.backends.register({
    id: 'shelf',
    catalog: () => ({ ready: true, models: [model(), { id: 'imported', name: 'Imported', licence: { ...licence(), commercial: true } }] }),
    onCatalog: (fn) => ctx.settings.onChange(fn),
    library: offers,
    check: () => ({ ok: true }),
    generate: () => 'ran',
  })
}`
      const clients = new Clients(
        () => {},
        () => {},
      )
      clients.connect('agent', { ...person, kind: 'agent' })
      if (online) {
        clients.connect('page', person)
        clients.connect('other', member)
      }
      const asks = new Ask({ present: clients.present.bind(clients), emit: () => {} })
      const actions: string[] = []
      let ready = false
      const services = {
        projectApi: { ask: asks.ask.bind(asks) },
        declares: () => true,
        name: () => 'Plugin C',
        backends: { library: () => {}, catalog: () => {} },
        library: { dir },
        queue: {
          add: () => {
            actions.push('transfer')
            return 'download'
          },
        },
        envs: {
          settled: async () => {},
          info: () => ({ id: 'env', name: 'Runtime', backend: 'shelf', state: ready ? 'ready' : 'absent' }),
          python: () => (ready ? '/python' : null),
          install: async (_plugin: string, _id: string, signal: AbortSignal) => {
            actions.push('install')
            await install(signal)
            ready = !signal.aborted
          },
        },
        components: { unregister: () => {} },
      }
      const api = pluginApi(services as unknown as PluginApiOptions)
      const on = events({
        api: (id, method, args, _, during) => api.call({ id, actor: 'plugin:test.c', ...during }, method, args),
        exited: (id) => api.exited(id),
      })
      const open = async () => {
        const host = await start(source, on, { backends: [{ id: 'shelf', name: 'Shelf' }] })
        await expect.poll(() => host.status().state, { timeout: 10_000 }).toBe('active')
        return host
      }
      const host = await open()
      const route = machineBackendsRoutes({
        backends: { libraryCall: (method: string, args: string[]) => host.invoke('library:shelf', method, args) },
      } as unknown as Parameters<typeof machineBackendsRoutes>[0])
      const call = (method: 'download' | 'cancel', principal = person) => route.libraryCall(method, ['m'], 'shelf', { principal })
      const run = (model = 'm', account = 'ann', signal?: AbortSignal) =>
        host.invoke('backend:shelf', 'generate', [{ model }, {}], { account, ...(signal ? { signal } : {}) })
      const question = async () => {
        await expect.poll(() => asks.pending()).toHaveLength(1)
        return asks.pending()[0]!
      }
      const accept = async () => asks.answer((await question()).id, { action: 'accept', values: {} }, 'page', person)
      return { host, open, actions, asks, call, run, question, accept }
    }

    it('shows licence terms to the administrator before setup and transfers, not to an agent or another account', async () => {
      const { call, question, asks, actions } = await shelf()
      const denied = expect(call('download')).rejects.toThrow('未同意')
      const ask = await question()
      expect(ask).toMatchObject({ origin: { kind: 'plugin', label: 'Plugin C' }, account: 'ann', scope: 'admin', danger: true })
      expect(ask.title).toContain('Test model')
      expect(ask.message).toContain('商用有限制')
      expect(ask.details).toContainEqual(expect.objectContaining({ text: '仅限研究' }))
      expect(ask.details).toContainEqual(expect.objectContaining({ url: 'https://example.org/terms' }))
      for (const other of [
        { ...person, account: 'bob' },
        { ...person, kind: 'agent' as const },
      ]) {
        expect(shownTo([ask], other, 'page')).toEqual([])
        expect(() => asks.answer(ask.id, { action: 'accept', values: {} }, 'page', other)).toThrow()
      }
      asks.answer(ask.id, { action: 'decline' }, 'page', person)
      await denied
      expect(actions).toEqual([])
    })

    it('asks once for simultaneous installs, sets up before transferring, and reuses only this account’s exact terms for generation', async () => {
      const { host, call, run, actions, asks, question, accept } = await shelf()
      const both = Promise.all([call('download'), call('download')])
      await question()
      expect(actions).toEqual([])
      await accept()
      await both
      expect(actions).toEqual(['install', 'transfer'])
      expect(await run()).toBe('ran')
      expect(await run()).toBe('ran')
      const other = expect(run('m', 'bob')).rejects.toThrow('未同意')
      const prompt = await question()
      expect(prompt.account).toBe('bob')
      expect(shownTo([prompt], person, 'page')).toEqual([])
      asks.answer(prompt.id, { action: 'decline' }, 'other', member)
      await other
      host.settings({ terms: '仅限课堂教学' })
      const changed = expect(run()).rejects.toThrow('未同意')
      const updated = await question()
      expect(updated.details).toContainEqual(expect.objectContaining({ text: '仅限课堂教学' }))
      asks.answer(updated.id, { action: 'decline' }, 'page', person)
      await changed
    })

    it('lets a member accept the terms for running a model but not for installing it', async () => {
      const { run, question, asks, call, actions } = await shelf()
      const running = run('m', 'bob')
      const prompt = await question()
      expect(shownTo([prompt], { ...member, kind: 'agent' }, 'other')).toEqual([])
      expect(shownTo([prompt], { ...member, scopes: ['view'] }, 'other')).toEqual([])
      asks.answer(prompt.id, { action: 'accept', values: {} }, 'other', member)
      expect(await running).toBe('ran')
      await expect(call('download', member)).rejects.toMatchObject({ code: 'forbidden' })
      expect(actions).toEqual([])
    })

    it('checks imported weights without asking, but asks on use even for commercial licences with restrictions', async () => {
      const { host, run, accept, question, actions } = await shelf()
      expect(await host.invoke('backend:shelf', 'check', [{ model: 'imported' }, {}])).toEqual({ ok: true })
      const stop = new AbortController()
      const aborted = expect(run('imported', 'ann', stop.signal)).rejects.toThrow('stopped')
      const first = run('imported')
      expect((await question()).title).toContain('Imported')
      stop.abort(new Error('stopped'))
      await aborted
      await accept()
      expect(await first).toBe('ran')
      expect(await run('imported')).toBe('ran')
      expect(actions).toEqual([])
    })

    it('does not let an imported-use approval install anything, or let an unanswered download survive cancellation', async () => {
      const { call, run, asks, question, accept, actions } = await shelf()
      const generated = run()
      await accept()
      await generated
      const cancelled = expect(call('download')).rejects.toThrow('取消')
      const stale = await question()
      await call('cancel')
      await cancelled
      expect(asks.pending()).toEqual([])
      expect(() => asks.answer(stale.id, { action: 'accept', values: {} }, 'page', person)).toThrow()
      expect(actions).toEqual([])
      const retry = call('download')
      await accept()
      await retry
      expect(actions).toEqual(['install', 'transfer'])
    })

    it('stops Python setup when the item is cancelled and does not fetch the files afterwards', async () => {
      const { call, actions, accept } = await shelf(
        true,
        (signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })),
      )
      const cancelled = expect(call('download')).rejects.toThrow('取消')
      await accept()
      await expect.poll(() => actions).toEqual(['install'])
      await call('cancel')
      await cancelled
      expect(actions).toEqual(['install'])
    })

    it('fails closed without a person, and cannot start Python setup through a model-only request', async () => {
      const { host, call, actions, run } = await shelf(false)
      await expect(call('download', { ...person, scopes: ['own'] })).rejects.toMatchObject({ code: 'forbidden' })
      await expect(host.invoke('library:shelf', 'download', ['m'])).rejects.toThrow('只有管理员')
      await expect(call('download')).rejects.toThrow('管理员')
      await expect(run()).rejects.toThrow('请用当前账号在应用内确认模型许可')
      expect(actions).toEqual([])
    })

    it('requires confirmation again when the same plugin is reloaded', async () => {
      const { host, open, run, accept, asks, question } = await shelf()
      const first = run('imported')
      await accept()
      await first
      await host.stop()
      const next = await open()
      const denied = expect(next.invoke('backend:shelf', 'generate', [{ model: 'imported' }, {}], { account: 'ann' })).rejects.toThrow(
        '未同意',
      )
      asks.answer((await question()).id, { action: 'decline' }, 'page', person)
      await denied
    })

    it('keeps an agent download waiting for a human and withdraws the request when the plugin stops', async () => {
      const { host, call, question, asks, actions } = await shelf()
      const jobs: Promise<unknown>[] = []
      const work = {
        agent: 'agent',
        signal: new AbortController().signal,
        file: () => {},
        follow: (done: Promise<unknown>) => jobs.push(done),
      }
      await workUnderWay.run(work, () => call('download'))
      const stopped = Promise.allSettled(jobs)
      await question()
      await host.stop()
      expect(await stopped).toMatchObject([{ status: 'rejected' }])
      expect(asks.pending()).toEqual([])
      expect(actions).toEqual([])
    })

    it('refuses before any transfer if the terms change while the decision is open', async () => {
      const { host, call, question, accept, actions } = await shelf()
      const failed = expect(call('download')).rejects.toThrow('许可已变更')
      await question()
      host.settings({ terms: '仅限校内使用' })
      await accept()
      await failed
      expect(actions).toEqual([])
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

  it('goes on after a rejection its plugin did not handle, and logs it under the plugin as an error', async () => {
    const lines: string[] = []
    const source = `export function activate(context) {
  const rescan = async () => { throw new Error('no such folder') }
  void rescan()
  setTimeout(() => context.log('still here', 'info'), 20)
}`
    const host = await start(source, events({ log: (from, level, line) => from === 'test.c' && lines.push(`${level} ${line}`) }))
    await expect.poll(() => lines.at(-1), { timeout: 10_000 }).toBe('info still here')
    expect(lines[0]).toMatch(/^error .*Error: no such folder\n\s+at rescan /)
    expect(host.status()).toEqual({ state: 'active' })
  })

  it('logs what ended its process under the plugin before it starts again', async () => {
    const lines: string[] = []
    const source = "export function activate() { setTimeout(() => { throw new Error('broken') }) }"
    const host = await start(source, events({ log: (from, level, line) => lines.push(`${from} ${level} ${line}`) }))
    await expect.poll(() => host.status(), { timeout: 10_000 }).toEqual({ state: 'crashed', restartIn: 1_000 })
    expect(lines.slice(1)).toEqual([
      expect.stringMatching(/^test\.c error [^]*Error: broken/),
      'kernel warn plugin test.c exited with code 1; restarting in 1 s',
    ])
  })

  it('passes on the level a plugin logs at, debug as well, and one it does not know as info', async () => {
    const lines: string[][] = []
    const source = `export function activate(context) {
  for (const level of ['debug', 'info', 'warn', 'error', 'loud']) context.log(level, level)
}`
    await start(source, events({ log: (from, level, line) => from === 'test.c' && lines.push([level, line]) }))
    await expect
      .poll(() => lines, { timeout: 10_000 })
      .toEqual([
        ['debug', 'debug'],
        ['info', 'info'],
        ['warn', 'warn'],
        ['error', 'error'],
        ['info', 'loud'],
      ])
  })

  it.each([
    ['refused', new PluginApiError('invalid', 'bad path'), 'invalid'],
    ['for a program that did not start', new StartError('never-ran', 'bad path'), 'never-ran'],
    [
      'of an engine, with what that said',
      Object.assign(new PluginApiError('invalid', 'bad path'), { detail: 'EACCES' }),
      'invalid',
      'EACCES',
    ],
  ])(
    'answers a failed api request %s with its error, which the plugin judges, and notes it as the kernel’s',
    async (_, error, code, said = '') => {
      const lines: string[][] = []
      const source = `export async function activate(context) {
  await context.models.register({ path: 'model.safetensors' }).catch((error) => context.log(['answered:', error.code, error.message, error.said].join(' ')))
}`
      await start(
        source,
        events({
          api: () => Promise.reject(error),
          log: (from, level, line) => lines.push([from, level, line]),
        }),
      )
      await expect
        .poll(() => lines.filter(([from, , line]) => from === 'test.c' || line?.includes('failed')), { timeout: 10_000 })
        .toEqual([
          ['kernel', 'info', `test.c: models.register failed: bad path${said && `: ${said}`}`],
          ['test.c', 'info', `answered: ${code} bad path ${said}`],
        ])
    },
  )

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

  // It runs with the app's rights, as no manifest declares what a plugin may reach any more.
  it('lets a plugin read a file outside its own folders', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'picreation-outside-'))
    try {
      const file = join(outside, 'note.txt')
      await writeFile(file, 'outside')
      const said: string[] = []
      const source = `import { readFileSync } from 'node:fs'
export function activate(context) { context.log(readFileSync(${JSON.stringify(file)}, 'utf8')) }`
      const host = await start(source, events({ log: (from, _, line) => from === 'test.c' && said.push(line) }))
      expect(await host.settled(10_000)).toEqual({ state: 'active' })
      expect(said).toEqual(['outside'])
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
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
      const services: Partial<PluginApiOptions> = {
        dataDir: dir,
        library: { dir: join(dir, 'models'), unreachable: async () => undefined } as unknown as ModelLibrary,
        net,
        tell: (_, topic, payload) => host?.event(topic, payload),
      }
      const api = pluginApi(services as PluginApiOptions)
      const caller = { id: 'test.c', actor: 'plugin:test.c' as const }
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

  describe('a plugin process gets the kernel’s environment but its token', () => {
    const SET = {
      PICREATION_TOKEN: 'kernel-token',
      NODE_OPTIONS: '--no-deprecation',
      OPENAI_API_KEY: 'sk-user',
      MOSS_SERVER: '/opt/moss-server',
      LANG: 'zh_CN.UTF-8',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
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

    it.each([
      ['PICREATION_TOKEN', false],
      ['NODE_OPTIONS', false],
      ['OPENAI_API_KEY', true],
      ['MOSS_SERVER', true],
      ['LANG', true],
      ['HTTPS_PROXY', true],
    ] as const)('%s reaches it: %s', async (name, passed) => {
      expect((await seen())[name]).toBe(passed ? SET[name] : undefined)
    })

    /** The environment a plugin sees in its process. */
    async function seen(): Promise<Record<string, string>> {
      let logged: Record<string, string> | undefined
      const source = 'export function activate(context) { context.log(JSON.stringify(process.env)) }'
      await start(source, events({ log: (source, _, line) => source === 'test.c' && (logged = JSON.parse(line)) }))
      await expect.poll(() => logged, { timeout: 10_000 }).toBeDefined()
      return logged!
    }
  })
})
