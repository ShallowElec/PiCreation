// A plugin's process: activates the plugin's host entry, and answers the kernel's calls to the targets it registers
// (`backend:<id>`, `library:<id>`, `editStep:<id>`, `exporter:<id>`, `importer:<id>`, `command:<id>`, `agentTool:<name>`,
// `site:<id>`, `component:<id>`, `ui:<method>`) and to `gpu`, which every process has. The kernel forks one per plugin with host code, with an IPC channel; see protocol.ts.
import type {
  AgentToolHandler,
  Backend,
  Bitmap,
  ComponentId,
  Cost,
  Credentials,
  DocumentSnapshot,
  DownloadInfo,
  DownloadQueue,
  Drawn,
  EditStepRunner,
  Exporter,
  ExportMeta,
  GenerateRequest,
  Importer,
  JobState,
  Json,
  Library,
  ModelEntry,
  Made,
  ModelLibrary,
  PluginContext,
  PluginModule,
  PluginRuntime,
  Progress,
  SiteHook,
  SiteOfferDraft,
  SitePageMatch,
  StepCall,
  StepRunContext,
} from '@picreation/plugin-api'
import { chineseIssues } from '@picreation/plugin-api/issues'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { createProvider } from '@picreation/provider-kit'
import { useProxy } from '../download.ts'
import { masked } from '../masked.ts'
import { extract } from '../extract.ts'
import { catchFaults } from '../faults.ts'
import { readHeader } from '../modelHeader.ts'
import { libraryEnv } from '../processes.ts'
import { because, messageOf, worded } from '../shared/reason.ts'
import { activatePlugin } from './activate.ts'
import { engineService } from './engines.ts'
import { gpuClient } from './gpu.ts'
import { netClient } from './net.ts'
import { modelOffers, type OffersHost } from './offers.ts'
import { processClient } from './process.ts'
import { pythonClient } from './python.ts'
import { checkOffer, termsFor, type Permission } from './terms.ts'
import type { HostedPlugin, HostMessage, KernelMessage, ProgressKind, SharedState, StepRunScope, Topics } from './protocol.ts'

/** A plugin whose activation never settles is reported as failed rather than left starting. */
const ACTIVATE_TIMEOUT_MS = 10_000
/** How long a plugin's `deactivate` may take before its process exits anyway; the kernel's grace allows for this. */
const DEACTIVATE_TIMEOUT_MS = 5_000
/** A download changes the library many times a second; the kernel and the page need it a few times a second at most. */
const LIBRARY_EVERY_MS = 250

/** Answers the kernel's `invoke`s of one target. */
type TargetHandler = (
  method: string,
  args: unknown[],
  job: {
    signal: AbortSignal
    progress(kind: ProgressKind, value: unknown): void
    /** As `progress`, resolving once the kernel took note, or rejecting with why it could not. */
    asked(kind: ProgressKind, value: unknown): Promise<unknown>
  },
) => Promise<unknown>

const send = (message: HostMessage) => process.send?.(message)
const targets = new Map<string, TargetHandler>()
const calls = new Map<number, AbortController>()
const requests = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
/** The kernel's `invoke` the code running now answers, carried across its awaits, for the facade calls it makes. */
const answering = new AsyncLocalStorage<number>()
/** Deferred callbacks of a stopped tool must not submit a new download as an unrelated plugin request. */
const downloadSignal = new AsyncLocalStorage<AbortSignal>()
/** Carries the confirmed item through a backend that delegates to context.models.offers. */
interface DownloadApproval {
  terms: Permission | undefined
  queued?: Promise<void>
}
const approved = new AsyncLocalStorage<DownloadApproval>()
let nextRequest = 1
let settings: Record<string, unknown> = {}
const settingsListeners = new Set<() => void>()
let credentials: Credentials = {}
const credentialListeners = new Set<() => void | Promise<void>>()
/** The kernel's model library and download queue as last sent, and who listens to them. */
let modelsDir = ''
let models: ModelEntry[] = []
let families: SharedState['families'] = {}
const modelListeners = new Set<() => void>()
let downloads: DownloadInfo[] = []
const progressListeners = new Map<string, Set<(download: DownloadInfo) => void>>()
const waiting = new Map<string, { resolve(): void; reject(error: Error): void }[]>()

/**
 * What a plugin's error says, so it crosses to the kernel with it. One of the contract's (plugin-api's RunError) has its
 * sentence for the person and what the engine said; any other, as the system's, whose codes are in capitals, is put into
 * words here, where what lies behind it is known, and its own are `noted` in the log by this process (`invoke`).
 */
function failureOf(error: unknown, secrets: string[]): Omit<Extract<HostMessage, { type: 'result'; ok: false }>, 'type' | 'call' | 'ok'> {
  const { code, fixes, said, cost, empty } = (error instanceof Error ? error : {}) as Partial<
    Record<'code' | 'fixes' | 'said' | 'cost' | 'empty', unknown>
  >
  const isRunError = typeof said === 'string' || (typeof code === 'string' && !/^[A-Z]/.test(code))
  const { message, detail } = isRunError ? { message: (error as Error).message, detail: said } : worded(error)
  return {
    error: masked(message, secrets),
    ...(typeof code === 'string' ? { code } : {}),
    ...(Array.isArray(fixes) ? { fixes } : {}),
    ...(typeof detail === 'string' ? { said: masked(detail, secrets) } : {}),
    ...(!isRunError && detail !== undefined ? { noted: true } : {}),
    ...(cost === undefined ? {} : { cost }),
    ...(empty === undefined ? {} : { empty }),
  }
}
/**
 * What lies under a plugin's error, outermost first: the system's own errors under the plugin's, such as `fetch failed`
 * and then `connect ECONNREFUSED 127.0.0.1:9` under 无法连接平台, which only the log keeps.
 */
function causesOf(error: unknown): unknown[] {
  const under: unknown[] = []
  // A cycle of causes is possible; five is deeper than any library nests them.
  for (let at = error instanceof Error ? error.cause : undefined; at !== undefined && under.length < 5;) {
    under.push(at)
    at = at instanceof Error ? at.cause : undefined
  }
  return under
}

/** The system's codes for a connection that could not be made, Node's and its fetch's (undici's), in a few words. */
const CONNECTION_WORDS: ReadonlyMap<string, string> = new Map([
  ['ECONNREFUSED', '无法连接'],
  ['EHOSTUNREACH', '无法连接'],
  ['ENETUNREACH', '无法连接'],
  ['ECONNRESET', '连接中断'],
  ['ENOTFOUND', '找不到服务器'],
  ['EAI_AGAIN', '找不到服务器'],
  ['ETIMEDOUT', '连接超时'],
  ['UND_ERR_CONNECT_TIMEOUT', '连接超时'],
])
/** Node's and OpenSSL's codes for a certificate that is not trusted or a TLS handshake that failed. */
const TLS_FAILED = /CERT|SIGNATURE|^ERR_(?:TLS|SSL)_/

/**
 * The first of `causes` that is a connection the system could not make, by its code and the words for it: the log says
 * these in Chinese, where the system's own sentence, such as `fetch failed`, would tell a person nothing more.
 */
function connectionFailure(causes: unknown[]): { code: string; words: string } | undefined {
  for (const cause of causes) {
    const code = cause instanceof Error ? (cause as Error & { code?: unknown }).code : undefined
    if (typeof code !== 'string') continue
    const words = CONNECTION_WORDS.get(code) ?? (TLS_FAILED.test(code) ? '安全连接失败' : undefined)
    if (words) return { code, words }
  }
  return undefined
}
const unsupported = (target: string, method: string) => new Error(`${target} 不支持 ${method}`)

/**
 * A backend's methods whose failure the page shows where the person acted, as a platform card shows what its key check
 * and balance found: their lines are notes, which the count of new problems in the log leaves out.
 */
const SHOWN_FAILURES: ReadonlySet<string> = new Set(['checkKey', 'balance'])

/** A backend's calls as the log names them, with the backend's name, as a plugin may have several. */
const BACKEND_CALLS: ReadonlyMap<string, (name: string) => string> = new Map([
  ['checkKey', (name: string) => `检查「${name}」的密钥`],
  ['balance', (name: string) => `查询「${name}」的余额`],
  ['check', (name: string) => `检查「${name}」的参数`],
  ['describe', (name: string) => `读取「${name}」的请求`],
  ['generate', (name: string) => `「${name}」生成`],
  ['resume', (name: string) => `「${name}」继续生成`],
])
/** The names of the plugin's backends, by target, once the kernel said which they are (`init`). */
let backendNames: ReadonlyMap<string, string> = new Map()
/** A call as the log names it: a backend's in words, another target's by its own name and the method's. */
function callWords(target: string, method: string): string {
  const name = backendNames.get(target)
  const words = BACKEND_CALLS.get(method)
  return name !== undefined && words ? words(name) : `${target} 的 ${method} `
}

/** The `call` of a facade call made now: the invoke being answered, if any. */
const during = () => {
  const call = answering.getStore()
  return call === undefined ? {} : { call }
}

/** Sends the message `of` makes of a new request number, and settles with the kernel's reply to it. */
function replied(of: (request: number) => HostMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = nextRequest++
    requests.set(request, { resolve, reject })
    send(of(request))
  })
}

/** Calls the kernel's facade and settles with its reply. */
const request = (method: string, ...args: unknown[]): Promise<unknown> =>
  replied((request) => ({ type: 'api', request, ...during(), method, args }))

/** Tells the kernel's facade something that needs no answer; the kernel logs it if it fails. */
const notify = (method: string, ...args: unknown[]) => send({ type: 'api', ...during(), method, args })

const processes = processClient({ request, notify })
const net = netClient({ request, notify })
const python = pythonClient(request)
const gpu = gpuClient({ request, notify })
// Every process answers, so a plugin that registered no `onReclaim` handler fails the call, and its GPU programs stop.
targets.set('gpu', async (method, args) => {
  if (method !== 'reclaim') throw unsupported('gpu', method)
  await gpu.reclaim(args[0] as Parameters<typeof gpu.reclaim>[0])
  return null
})
// All of the plugin's credentials, after the user saved or removed one: answered once its listeners have settled, so a
// save is answered once the plugin has taken it up, such as an engine at a new address once the engine was asked.
targets.set('credentials', async (method, args) => {
  if (method !== 'set') throw unsupported('credentials', method)
  credentials = args[0] as Credentials
  await Promise.all([...credentialListeners].map(async (listener) => listener()))
  return null
})

/** Settles whoever waits for a download that ended. */
function settle(id: string): void {
  const d = downloads.find((d) => d.id === id)
  const outcome =
    d?.state === 'failed' || d?.state === 'cancelled' ? new Error(d.problem ?? '下载已取消') : d?.state === 'done' ? null : undefined
  if (outcome === undefined) return
  for (const w of waiting.get(id) ?? []) {
    if (outcome) w.reject(outcome)
    else w.resolve()
  }
  waiting.delete(id)
}

/** Takes the queue the kernel sent, and tells plugins of their downloads that moved on. */
function receiveDownloads(next: DownloadInfo[]): void {
  const before = new Map(downloads.map((d) => [d.id, d]))
  downloads = next
  for (const d of next) {
    const was = before.get(d.id)
    if (
      was &&
      was.state === d.state &&
      was.bytes === d.bytes &&
      was.owner === d.owner &&
      was.group === d.group &&
      was.shared?.length === d.shared?.length &&
      !d.shared?.some((a, i) => a.id !== was.shared?.[i]?.id || a.group !== was.shared?.[i]?.group)
    )
      continue
    for (const listener of progressListeners.get(d.owner) ?? []) listener(d)
    settle(d.id)
  }
}

/** What each event topic changes. */
const topics: { [T in keyof Topics]: (payload: Topics[T]) => void } = {
  models: (library) => {
    modelsDir = library.dir
    models = library.models
    for (const listener of modelListeners) listener()
  },
  families: (names) => {
    families = names
    for (const listener of modelListeners) listener()
  },
  downloads: receiveDownloads,
  // The process's own requests, such as a provider's, go through the proxy too; `context.net` goes through the kernel.
  proxy: useProxy,
  settings: (next) => {
    settings = next
    for (const listener of settingsListeners) listener()
  },
  ...processes.topics,
  ...net.topics,
  ...python.topics,
}

function receive<T extends keyof Topics>(topic: T, payload: Topics[T]): void {
  topics[topic](payload)
}

function modelsFor(host: Omit<OffersHost, 'models'>): ModelLibrary {
  const library: ModelLibrary = {
    get dir() {
      return modelsDir
    },
    list: () => models,
    familyName: (id) => families[id],
    header: readHeader,
    find: ({ kind, architecture }) => {
      const kinds = kind === undefined ? null : [kind].flat()
      const families = architecture === undefined ? null : [architecture].flat()
      return models.filter(
        (m) => (!kinds || kinds.includes(m.kind)) && (!families || (!!m.architecture && families.includes(m.architecture))),
      )
    },
    onChange: (listener) => {
      modelListeners.add(listener)
      return () => modelListeners.delete(listener)
    },
    register: async (entry) => {
      await request('models.register', entry)
    },
    classify: (rule) => notify('models.classify', rule),
    offers: (list) => modelOffers({ ...host, models: library }, list),
  }
  return library
}

function downloadsFor(plugin: string): DownloadQueue {
  const listeners = new Set<(download: DownloadInfo) => void>()
  progressListeners.set(plugin, listeners)
  return {
    enqueue: async (wanted) => {
      downloadSignal.getStore()?.throwIfAborted()
      return (await request('downloads.enqueue', randomUUID(), wanted)) as string
    },
    finished: (id) =>
      new Promise((resolve, reject) => {
        waiting.set(id, [...(waiting.get(id) ?? []), { resolve, reject }])
        settle(id)
      }),
    list: () => downloads.filter((d) => d.owner === plugin),
    onProgress: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    cancel: (download) => {
      // A file can change hands between the click and the kernel's receipt of it.
      const part = downloads.find((d) => d.owner === plugin && (d.id === download || d.shared?.some((a) => a.id === download)))
      const group = part && part.id === download ? part.group : part?.shared?.find((a) => a.id === download)?.group
      notify('downloads.cancel', download, ...(group === undefined ? [] : [group]))
    },
  }
}

const need = async (id: ComponentId) => (await request('components.need', id)) as string

async function confirmModel(backend: Backend, terms: Permission, download: boolean, signal: AbortSignal) {
  signal.throwIfAborted()
  if ((await request('models.confirm', terms)) !== true) throw new Error('尚未确认模型许可')
  signal.throwIfAborted()
  if (JSON.stringify(termsFor(backend, terms.id, download)) !== JSON.stringify(terms)) throw new Error('模型许可已变更，请重新确认')
}

/** See PluginServices.components.env. */
const componentsEnv = async (ids: ComponentId[]) => libraryEnv(await Promise.all(ids.map(need)), process.env)

/**
 * Target `backend:<id>`: `check(request, credentials)`, `describe(request)`, `edit(request)`, `balance(credentials)`,
 * `checkKey(credentials)`, `query(state, credentials)`, `generate(request, credentials)` and `resume(request,
 * credentials, state)`. For a backend without it `describe` answers null, `checkKey` false and `query` `unknown`; `edit`
 * is refused, as the kernel offers it only where it is.
 */
function backendTarget(target: string, backend: Backend): TargetHandler {
  return async (method, args, { signal, progress, asked }) => {
    if (method === 'query') {
      const [state, given] = args as [JobState, Credentials]
      return backend.query ? backend.query(state, given) : 'unknown'
    }
    if (method === 'balance') {
      const [given] = args as [Credentials]
      return backend.balance ? backend.balance(given) : null
    }
    if (method === 'checkKey') {
      const [given] = args as [Credentials]
      if (!backend.checkKey) return false
      await backend.checkKey(given)
      return true
    }
    const [request, given, state] = args as [GenerateRequest, Credentials, JobState]
    if (method === 'check') return backend.check ? backend.check(request, given) : { ok: true }
    if (method === 'describe') return backend.describe ? backend.describe(request) : null
    if (method === 'edit') {
      if (!backend.edit) throw unsupported(target, method)
      return backend.edit(request)
    }
    const job = {
      signal,
      credentials: given,
      progress: (value: Progress) => progress('progress', value),
      submitted: async (state: JobState) => void (await asked('submitted', state)),
      sending: async (cost?: Cost) => void (await asked('sending', cost)),
      ended: () => progress('ended', null),
    }
    if (method === 'resume') {
      if (backend.resume) return backend.resume(request, state, job)
      // A replacement plugin may no longer know how to collect a paid job. Reissuing it could charge twice.
      if (backend.catalog().cloud) throw new Error('当前插件无法恢复已提交的任务。请先到平台查看原任务，避免重复计费。')
    }
    if (method === 'generate' || method === 'resume') {
      // Without a question, register the backend's listeners before a queued abort or models update can arrive.
      const terms = termsFor(backend, request.model, false)
      if (terms) await confirmModel(backend, terms, false, signal)
      return backend.generate(request, job)
    }
    throw unsupported(target, method)
  }
}

/** Target `library:<id>`: the backend's Library methods, which answer nothing. */
function libraryTarget(target: string, backend: Backend, library: Library): TargetHandler {
  return async (method, args, { progress, signal }) => {
    if (method === 'download' || method === 'downloadAndWait') {
      const id = args[0]
      if (typeof id !== 'string') throw new Error('请选择要下载的项目')
      const item = () => library.state().items.find((i) => i.id === id)
      const before = item()
      const own = before?.state !== 'downloading'
      const startHere = own || before?.paused
      if (!startHere && method === 'download') return null
      const terms = startHere ? termsFor(backend, id, true) : undefined
      if (terms) await confirmModel(backend, terms, true, signal)
      const start = (): unknown => {
        const approval: DownloadApproval = { terms }
        const started: unknown = approved.run(approval, () => library.download(id))
        return approval.queued ?? started
      }
      if (method === 'download') {
        await start()
        if (signal.aborted) throw Object.assign(new Error('已取消安装'), { code: 'refused' })
        return null
      }
      const result = Promise.withResolvers<void>()
      const observe = () => {
        const current = item()
        if (!current) return result.resolve()
        // A refused upgrade leaves the old build usable; a refused start leaves the candidate installed for retry.
        // Neither completed the requested operation. An installed model, unlike an engine, needs no activation.
        const refused = current.problem && (current.state === 'update' || (current.state === 'installed' && current.kind === 'engine'))
        if (current.state === 'failed' || refused) return result.reject(new Error(current.problem ?? current.state))
        if (current.state === 'installed') return result.resolve()
        // The archive is no longer downloading before its installer has started.
        if (current.state !== 'downloading') return
        const fraction = current.progress?.fraction
        progress('progress', fraction === undefined ? current.state : `${Math.floor(fraction * 100)}%`)
      }
      const cancel = () => {
        result.reject(signal.reason)
        if (own) library.cancel(id)
      }
      const off = library.onChange(observe)
      signal.addEventListener('abort', cancel, { once: true })
      try {
        if (startHere) void Promise.resolve(start()).catch(result.reject)
        observe()
        await result.promise
        return null
      } finally {
        off()
        signal.removeEventListener('abort', cancel)
      }
    }
    const run = (library as unknown as Record<string, unknown>)[method]
    if (typeof run !== 'function') throw unsupported(target, method)
    await (run as (...args: unknown[]) => unknown).apply(library, args)
    return null
  }
}

/**
 * Target `editStep:<id>`: `plan(call)`, `migrate(settings, from)` and `run(call, scope)`. A run's pictures are decoded
 * and encoded by the kernel, so a plugin's process needs no image library of its own; those calls, its redraws and its engine calls go to the kernel under the run's id, which ties them to the run: the kernel
 * holds them to the run's files and calls them off when the run is cancelled.
 */
function editStepTarget(target: string, runner: EditStepRunner): TargetHandler {
  return async (method, args, { signal, progress }) => {
    if (method === 'plan') return runner.plan(args[0] as StepCall)
    if (method === 'migrate') {
      const [settings, from] = args as [Record<string, unknown>, number]
      // A runner that never changed its settings' shape needs no migrate; the kernel checks what comes back either way.
      return runner.migrate ? runner.migrate(settings, from) : settings
    }
    if (method !== 'run') throw unsupported(target, method)
    const [call, { run, dir }] = args as [StepCall, StepRunScope]
    const context: StepRunContext = {
      signal,
      progress: (value: Progress) => progress('progress', value),
      dir,
      image: {
        read: async (path) => (await request('edit.image.read', run, path)) as Bitmap,
        write: async (bitmap, path) => void (await request('edit.image.write', run, bitmap, path)),
        resize: async (bitmap, width, height) => (await request('edit.image.resize', run, bitmap, width, height)) as Bitmap,
      },
      redraw: async (r) => (await request('edit.redraw', run, r)) as Drawn[],
      engine: async (task, r) => (await request('edit.engine', run, task, r)) as Made,
    }
    return runner.run(call, context)
  }
}

/** Target `exporter:<id>`: `embed(from, to, mime, meta)` and `text(meta)`, which is null for an exporter without it. */
function exporterTarget(target: string, exporter: Exporter): TargetHandler {
  return async (method, args) => {
    if (method === 'text') return exporter.text ? ((await exporter.text(args[0] as ExportMeta)) ?? null) : null
    if (method !== 'embed') throw unsupported(target, method)
    const [from, to, mime, meta] = args as [string, string, string, ExportMeta]
    await exporter.embed(from, to, mime, meta)
    return null
  }
}

/** Target `importer:<id>`: `read(file, mime)`. */
function importerTarget(target: string, importer: Importer): TargetHandler {
  return async (method, args) => {
    if (method !== 'read') throw unsupported(target, method)
    const [file, mime] = args as [string, string]
    return importer.read(file, mime)
  }
}

/**
 * Target `agentTool:<name>`: `run(args, call)`. The tool's document writes go to the kernel under the call's id, which
 * puts them in the turn of the agent that called it and holds them to what that call was approved for.
 */
function agentToolTarget(target: string, handler: AgentToolHandler): TargetHandler {
  return async (method, args, { signal, progress }) => {
    if (method !== 'run') throw unsupported(target, method)
    const [given, call] = args as [Json, string]
    return handler(given, {
      signal,
      progress: (text) => progress('progress', text),
      document: { execute: (command, a) => request('agentTools.execute', call, command, a) },
    })
  }
}

/** Target `site:<id>`: `offer(answers, page, draft)`, which answers null for no offer. */
function siteTarget(target: string, hook: SiteHook): TargetHandler {
  return async (method, args) => {
    if (method !== 'offer') throw unsupported(target, method)
    const [answers, page, draft] = args as [Record<string, Json>, SitePageMatch, SiteOfferDraft | null]
    return (await hook.offer(answers, page, draft)) ?? null
  }
}

/**
 * Target `component:<id>`: `system`, `ours`, `latest`, `unusable`, `install` (with `progress` reports of
 * `{bytes, total}`) and `remove`. `latest` and `unusable` answer null for a runtime without them.
 */
function componentTarget(target: string, runtime: PluginRuntime): TargetHandler {
  return async (method, _, { signal, progress }) => {
    if (method === 'system') return runtime.system()
    if (method === 'ours') return runtime.ours()
    if (method === 'latest') return runtime.latest ? runtime.latest() : null
    if (method === 'unusable') return runtime.unusable ? runtime.unusable() : null
    if (method === 'install') {
      await runtime.install({
        signal,
        progress: (bytes, total) => progress('progress', { bytes, ...(total === undefined ? {} : { total }) }),
      })
      return null
    }
    if (method === 'remove') {
      await runtime.remove()
      return null
    }
    throw unsupported(target, method)
  }
}

function contextFor(plugin: HostedPlugin): PluginContext {
  settings = plugin.settings
  credentials = plugin.credentials
  // Plugins in plain JavaScript are not held to the types, and the page counts only the levels it knows.
  const log: PluginContext['log'] = (message, level) =>
    send({ type: 'log', message: String(message), level: level === 'warn' || level === 'error' || level === 'debug' ? level : 'info' })
  const downloads = downloadsFor(plugin.id)
  return {
    id: plugin.id,
    log,
    dataDir: plugin.dataDir,
    components: {
      need,
      env: componentsEnv,
      provide: (id, runtime) => {
        if (!plugin.components.includes(id)) throw new Error(`component ${id} is not declared in the manifest`)
        const target = `component:${id}`
        if (targets.has(target)) throw new Error(`component ${id} is already provided`)
        targets.set(target, componentTarget(target, runtime))
        notify('components.provide', id)
      },
    },
    gpu: gpu.service,
    python: python.service,
    models: modelsFor({
      dataDir: plugin.dataDir,
      downloads,
      log,
      check: (offer) => checkOffer(offer, approved.getStore()?.terms),
      starting: (queued) => {
        const approval = approved.getStore()
        if (approval) approval.queued = queued
      },
      python: { ...python.service, install: async (id) => void (await request('models.setup', id)) },
    }),
    downloads,
    engines: engineService({ dataDir: plugin.dataDir, downloads, log, process: processes.service }, (text) =>
      masked(text, Object.values(credentials)),
    ),
    net: net.service,
    archive: { extract: (archive, into) => extract(archive, into) },
    ask: async (question) => (await request('ask', question)) === true,
    process: processes.service,
    providers: { define: (definition, hooks) => createProvider(definition, hooks) },
    settings: {
      get: (key) => settings[key],
      onChange: (listener) => {
        settingsListeners.add(listener)
        return () => settingsListeners.delete(listener)
      },
    },
    credentials: {
      get: (key) => credentials[key],
      onChange: (listener) => {
        credentialListeners.add(listener)
        return () => credentialListeners.delete(listener)
      },
    },
    commands: {
      register: (id, handler) => {
        if (!plugin.commands.includes(id)) throw new Error(`command ${id} is not declared in the manifest`)
        const target = `command:${id}`
        if (targets.has(target)) throw new Error(`command ${id} is already registered`)
        targets.set(target, async (method, args) => {
          if (method !== 'run') throw unsupported(target, method)
          return (await handler(args[0])) ?? null
        })
      },
    },
    document: {
      read: () => request('document.read') as Promise<DocumentSnapshot>,
      execute: (command, args, options) => request('document.execute', command, args, ...(options ? [options] : [])),
    },
    handle: (method, fn) => {
      const target = `ui:${method}`
      if (targets.has(target)) throw new Error(`${method} is already handled`)
      const handler: TargetHandler = async (_, args) => (await fn(...(args as Json[]))) ?? null
      targets.set(target, handler)
      // Called late, after the method was handled anew, it leaves the new handler in place.
      return () => {
        if (targets.get(target) === handler) targets.delete(target)
      }
    },
    events: { emit: (topic, payload) => send({ type: 'emit', topic, payload }) },
    spend: {
      run: async (spend, fn) => {
        const handle = await request('spend.begin', { title: spend.title, estimate: spend.estimate })
        // The kernel may say yes just as the call this spend is made in is cancelled or runs out of time; then the
        // answer is no longer wanted, and nothing is spent.
        const call = answering.getStore()
        const over = call === undefined ? undefined : calls.get(call)?.signal
        if (over?.aborted) {
          notify('spend.end', handle, { ...spend.estimate, amount: 0 })
          over.throwIfAborted()
        }
        let cost: Cost | null = null
        try {
          return await fn((charged) => {
            cost = charged
          })
        } finally {
          // A failure to end it is the kernel's to log: what `fn` did stands, and the estimate counts until the process exits.
          notify('spend.end', handle, cost)
        }
      },
    },
    backends: {
      register: (backend) => {
        if (!plugin.backends.some((b) => b.id === backend.id)) throw new Error(`backend ${backend.id} is not declared in the manifest`)
        const target = `backend:${backend.id}`
        if (targets.has(target)) throw new Error(`backend ${backend.id} is already registered`)
        targets.set(target, backendTarget(target, backend))
        // Whether it has `edit` goes with each catalog, so the page offers to open a picture's request in the engine's
        // own editor only where the backend can put it there.
        const report = () => notify('backends.catalog', backend.id, backend.catalog(), backend.edit !== undefined)
        backend.onCatalog(report)
        report()
        const library = backend.library
        if (library) {
          targets.set(`library:${backend.id}`, libraryTarget(`library:${backend.id}`, backend, library))
          let timer: NodeJS.Timeout | undefined
          const reportLibrary = () => {
            timer = undefined
            notify('backends.library', backend.id, library.state())
          }
          library.onChange(() => (timer ??= setTimeout(reportLibrary, LIBRARY_EVERY_MS)))
          reportLibrary()
        }
      },
    },
    editSteps: {
      register: (id, runner) => {
        if (!plugin.editSteps.includes(id)) throw new Error(`edit step ${id} is not declared in the manifest`)
        const target = `editStep:${id}`
        if (targets.has(target)) throw new Error(`edit step ${id} is already registered`)
        targets.set(target, editStepTarget(target, runner))
      },
    },
    exporters: {
      register: (id, exporter) => {
        if (!plugin.exporters.includes(id)) throw new Error(`exporter ${id} is not declared in the manifest`)
        const target = `exporter:${id}`
        if (targets.has(target)) throw new Error(`exporter ${id} is already registered`)
        targets.set(target, exporterTarget(target, exporter))
      },
    },
    importers: {
      register: (id, importer) => {
        if (!plugin.importers.includes(id)) throw new Error(`importer ${id} is not declared in the manifest`)
        const target = `importer:${id}`
        if (targets.has(target)) throw new Error(`importer ${id} is already registered`)
        targets.set(target, importerTarget(target, importer))
      },
    },
    agentTools: {
      register: (name, handler) => {
        if (!plugin.agentTools.includes(name)) throw new Error(`agent tool ${name} is not declared in the manifest`)
        const target = `agentTool:${name}`
        if (targets.has(target)) throw new Error(`agent tool ${name} is already registered`)
        targets.set(target, agentToolTarget(target, handler))
      },
    },
    sites: {
      // The kernel asks only the hook of a site in the plugin's own files whose rule has `hook`, so another id is never called.
      hook: (site, hook) => {
        const target = `site:${site}`
        if (targets.has(target)) throw new Error(`site ${site} already has a hook`)
        targets.set(target, siteTarget(target, hook))
      },
    },
  }
}

async function invoke({ call, target, method, args }: Extract<KernelMessage, { type: 'invoke' }>): Promise<void> {
  const abort = new AbortController()
  calls.set(call, abort)
  try {
    const handler = targets.get(target)
    if (!handler) {
      send({ type: 'result', call, ok: false, error: `插件没有提供 ${target}`, missing: true })
      return
    }
    const progress = (kind: ProgressKind, value: unknown) => send({ type: 'progress', call, kind, value })
    const asked = (kind: ProgressKind, value: unknown) => replied((request) => ({ type: 'progress', call, kind, value, request }))
    const run = () => handler(method, args, { signal: abort.signal, progress, asked })
    const watched = target.startsWith('agentTool:') || method === 'downloadAndWait' || method === 'download'
    const value = await answering.run(call, () => (watched ? downloadSignal.run(abort.signal, run) : run()))
    send({ type: 'result', call, ok: true, value })
  } catch (error) {
    // The result carries only the message, which is for the person; the system's words under it are for the log.
    // Cloud credentials are per invocation. A provider can echo their literal or URL-encoded value in any error.
    const given = method === 'checkKey' || method === 'balance' ? args[0] : args[1]
    const secrets =
      target.startsWith('backend:') && given && typeof given === 'object'
        ? Object.values(given).filter((value): value is string => typeof value === 'string')
        : []
    const failed = failureOf(error, secrets)
    const causes = causesOf(error)
    if (causes.length > 0 || failed.noted) {
      const level = target.startsWith('backend:') && SHOWN_FAILURES.has(method) ? 'info' : 'warn'
      const failure = connectionFailure(causes)
      const under = failed.noted ? failed.said : masked(messageOf(causes[0]), secrets)
      const why = failure ? `${failure.words}（${failure.code}）` : `${failed.error}（${under}）`
      send({ type: 'log', level, message: [`${callWords(target, method)}失败`, why].join('：') })
    }
    send({ type: 'result', call, ok: false, ...failed })
  } finally {
    calls.delete(call)
  }
}

/** The plugin's module once it activated. */
let activated: PluginModule | undefined

/** Gives the plugin its `deactivate`, at most DEACTIVATE_TIMEOUT_MS, then exits whatever it did. */
async function deactivate(): Promise<never> {
  if (activated?.deactivate) {
    const module = activated
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        module.deactivate?.(),
        new Promise((resolve) => {
          timer = setTimeout(resolve, DEACTIVATE_TIMEOUT_MS)
        }),
      ])
    } catch (error) {
      // The process exits next either way; the line says why the plugin may have left something behind. It is waited
      // for, since exiting drops what the channel has not written yet.
      const line: HostMessage = { type: 'log', level: 'error', message: `deactivate failed: ${messageOf(error)}` }
      await new Promise((resolve) => (process.send ? process.send(line, resolve) : resolve(undefined)))
    } finally {
      clearTimeout(timer)
    }
  }
  process.exit()
}

function init(plugin: HostedPlugin, shared: SharedState): void {
  backendNames = new Map(plugin.backends.map((b) => [`backend:${b.id}`, b.name]))
  for (const topic of Object.keys(shared) as (keyof SharedState)[]) receive(topic, shared[topic])
  send({ type: 'status', state: 'activating' })
  activatePlugin(plugin.entry, contextFor(plugin), ACTIVATE_TIMEOUT_MS).then(
    (module) => {
      activated = module
      send({
        type: 'status',
        state: 'activated',
        unregistered: plugin.backends.flatMap((b) => (targets.has(`backend:${b.id}`) ? [] : [b.id])),
      })
    },
    (error: unknown) => {
      const { message: reason, ...rest } = worded(because('插件启动失败', error))
      send({ type: 'status', state: 'failed', reason, ...rest })
    },
  )
}

// A plugin's faults, such as a provider file that does not fit, are shown to people on the plugin's page.
chineseIssues()

// One of the plugin's own faults too, which the kernel logs under the plugin's name. What the channel has not written yet as
// the process ends is lost, so the last line is waited for.
let said: Promise<unknown> = Promise.resolve()
catchFaults(
  {
    log: (message) => {
      said = new Promise((resolve) => process.send?.({ type: 'log', level: 'error', message } satisfies HostMessage, resolve))
    },
    last: () => said,
  },
  // The kernel's log names the code the plugin exited with.
  (code) => process.exit(code),
)

// Without the kernel nobody can use the plugin, and a process left behind would keep its engines running.
process.on('disconnect', () => process.exit())

process.on('message', (data: KernelMessage) => {
  switch (data.type) {
    case 'init':
      init(data.plugin, data.shared)
      break
    case 'invoke':
      void invoke(data)
      break
    case 'cancel':
      calls
        .get(data.call)
        ?.abort(data.unwatched ? Object.assign(new Error('the app stopped watching'), { name: 'Unwatched' }) : new Error('cancelled'))
      break
    case 'reply': {
      const asked = requests.get(data.request)
      requests.delete(data.request)
      if (data.ok) asked?.resolve(data.value)
      // The code travels with the error so the plugin can tell a refusal of its call from a failure of the work.
      else
        asked?.reject(
          Object.assign(new Error(data.error), data.code ? { code: data.code } : {}, data.said === undefined ? {} : { said: data.said }),
        )
      break
    }
    case 'event':
      // The union names each topic with its payload, but narrowing on `topic` here would take a case per topic.
      receive(data.topic, data.payload as never)
      break
    case 'deactivate':
      void deactivate()
      break
    case 'ask':
      send({ type: 'alive' })
      break
  }
})
