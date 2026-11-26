// A plugin's process: activates the plugin's host entry, keeps the backends it registers, and answers the kernel's
// calls to them. The kernel forks one per plugin with host code, with an IPC channel.
import type {
  Backend,
  ComponentId,
  Credentials,
  DownloadInfo,
  DownloadQueue,
  JobState,
  ModelEntry,
  ModelLibrary,
  PluginContext,
  PluginModule,
  Progress,
} from '@picreation/plugin-api'
import { randomUUID } from 'node:crypto'
import { basename, dirname } from 'node:path'
import { createProvider } from '@picreation/provider-kit'
import { download, sourcesOf, useProxy } from '../download.ts'
import { extract } from '../extract.ts'
import { activatePlugin } from './activate.ts'
import type { HostedPlugin, HostMessage, KernelMessage } from './protocol.ts'

/** A plugin whose activation never settles is reported as failed rather than left starting. */
const ACTIVATE_TIMEOUT_MS = 10_000
/** How long a plugin's `deactivate` may take before its process exits anyway; the kernel's grace allows for this. */
const DEACTIVATE_TIMEOUT_MS = 5_000
/** A download changes the library many times a second; the kernel and the page need it a few times a second at most. */
const LIBRARY_EVERY_MS = 250

const send = (message: HostMessage) => process.send?.(message)
const settings = new Map<string, Record<string, unknown>>()
const settingsListeners = new Map<string, Set<() => void>>()
const credentials = new Map<string, Credentials>()
const credentialListeners = new Map<string, Set<() => void>>()
const backends = new Map<string, Backend>()
const calls = new Map<number, AbortController>()
const needs = new Map<number, { resolve(path: string): void; reject(error: Error): void }>()
let nextNeed = 1
/** The kernel's model library and download queue as last sent, and who listens to them. */
let modelsDir = ''
let models: ModelEntry[] = []
const modelListeners = new Set<() => void>()
let downloads: DownloadInfo[] = []
const progressListeners = new Map<string, Set<(download: DownloadInfo) => void>>()
const waiting = new Map<string, { resolve(): void; reject(error: Error): void }[]>()
const asks = new Map<number, { resolve(value: string | undefined): void; reject(error: Error): void }>()
let nextAsk = 1

/** Sends a message the kernel answers with `answered`. */
function ask(message: (request: number) => HostMessage): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const request = nextAsk++
    asks.set(request, { resolve, reject })
    send(message(request))
  })
}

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
    if (was && was.state === d.state && was.bytes === d.bytes) continue
    for (const listener of progressListeners.get(d.owner) ?? []) listener(d)
    settle(d.id)
  }
}

function modelsFor(plugin: string): ModelLibrary {
  return {
    get dir() {
      return modelsDir
    },
    list: () => models,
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
      await ask((request) => ({ type: 'register', request, id: plugin, entry }))
    },
    classify: (rule) => send({ type: 'classify', id: plugin, rule }),
  }
}

function downloadsFor(plugin: string): DownloadQueue {
  const listeners = new Set<(download: DownloadInfo) => void>()
  progressListeners.set(plugin, listeners)
  return {
    enqueue: async (wanted) => {
      const id = await ask((request) => ({ type: 'enqueue', request, id: plugin, download: randomUUID(), wanted }))
      return id!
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
    cancel: (download) => send({ type: 'cancel-download', id: plugin, download }),
  }
}

function need(id: ComponentId): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = nextNeed++
    needs.set(request, { resolve, reject })
    send({ type: 'need', request, id })
  })
}

/** See PluginServices.components.env. */
async function libraryEnv(ids: ComponentId[]): Promise<Record<string, string | undefined>> {
  const dirs = await Promise.all(ids.map(need))
  if (process.platform !== 'win32') {
    return { ...process.env, LD_LIBRARY_PATH: [...dirs, process.env['LD_LIBRARY_PATH']].filter(Boolean).join(':') }
  }
  // CUDA on Windows is found under CUDA_PATH\\bin (or bin\\x64), not by a DLL's bare name.
  const cuda = dirs[0] && (basename(dirs[0]) === 'x64' ? dirname(dirname(dirs[0])) : dirname(dirs[0]))
  return { ...process.env, PATH: [...dirs, process.env['PATH']].filter(Boolean).join(';'), ...(cuda ? { CUDA_PATH: cuda } : {}) }
}

function contextFor(plugin: HostedPlugin): PluginContext {
  settings.set(plugin.id, plugin.settings)
  const listeners = new Set<() => void>()
  settingsListeners.set(plugin.id, listeners)
  credentials.set(plugin.id, plugin.credentials)
  const credentialsChanged = new Set<() => void>()
  credentialListeners.set(plugin.id, credentialsChanged)
  return {
    id: plugin.id,
    // Plugins in plain JavaScript are not held to the types, and the page counts only the levels it knows.
    log: (message, level) =>
      send({ type: 'log', id: plugin.id, message: String(message), level: level === 'warn' || level === 'error' ? level : 'info' }),
    dataDir: plugin.dataDir,
    components: { need, env: libraryEnv },
    models: modelsFor(plugin.id),
    downloads: downloadsFor(plugin.id),
    net: {
      download: async (url, file, options = {}) => {
        await download(
          {
            sources: sourcesOf(Array.isArray(url) ? url : [url]),
            target: file,
            ...(options.size !== undefined ? { size: options.size } : {}),
            ...(options.sha256 ? { sha256: options.sha256 } : {}),
          },
          (options.signal as AbortSignal | undefined) ?? new AbortController().signal,
          (bytes, total) => options.onProgress?.(bytes, total),
        )
      },
    },
    archive: { extract: (archive, into) => extract(archive, into) },
    providers: { define: (definition, hooks) => createProvider(definition, hooks) },
    settings: {
      get: (key) => settings.get(plugin.id)?.[key],
      onChange: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    credentials: {
      get: (key) => credentials.get(plugin.id)?.[key],
      onChange: (listener) => {
        credentialsChanged.add(listener)
        return () => credentialsChanged.delete(listener)
      },
    },
    backends: {
      register: (backend) => {
        if (!plugin.backends.includes(backend.id)) throw new Error(`backend ${backend.id} is not declared in the manifest`)
        if (backends.has(backend.id)) throw new Error(`backend ${backend.id} is already registered`)
        backends.set(backend.id, backend)
        const report = () => send({ type: 'catalog', backend: backend.id, catalog: backend.catalog() })
        backend.onCatalog(report)
        report()
        const library = backend.library
        if (library) {
          let timer: NodeJS.Timeout | undefined
          const reportLibrary = () => {
            timer = undefined
            send({ type: 'library', backend: backend.id, state: library.state() })
          }
          library.onChange(() => (timer ??= setTimeout(reportLibrary, LIBRARY_EVERY_MS)))
          reportLibrary()
        }
      },
    },
  }
}

async function call(message: Extract<KernelMessage, { type: 'call' }>): Promise<void> {
  const backend = backends.get(message.backend)
  if (!backend) {
    send({ type: 'result', call: message.call, ok: false, error: `没有名为 ${message.backend} 的后端` })
    return
  }
  try {
    if (message.method === 'check') {
      const value = backend.check ? await backend.check(message.request, message.credentials) : { ok: true }
      send({ type: 'result', call: message.call, ok: true, value })
      return
    }
    if (message.method === 'balance') {
      const value = backend.balance ? await backend.balance(message.credentials) : null
      send({ type: 'result', call: message.call, ok: true, value })
      return
    }
    const abort = new AbortController()
    calls.set(message.call, abort)
    const job = {
      signal: abort.signal,
      credentials: message.credentials,
      progress: (progress: Progress) => send({ type: 'progress', call: message.call, progress }),
      submitted: (state: JobState) => send({ type: 'submitted', call: message.call, state }),
    }
    const { state } = message
    const value =
      state !== undefined && backend.resume
        ? await backend.resume(message.request, state, job)
        : await backend.generate(message.request, job)
    send({ type: 'result', call: message.call, ok: true, value })
  } catch (error) {
    send({ type: 'result', call: message.call, ok: false, error: error instanceof Error ? error.message : String(error) })
  } finally {
    calls.delete(message.call)
  }
}

async function libraryCall(message: Extract<KernelMessage, { type: 'library-call' }>): Promise<void> {
  try {
    const library = backends.get(message.backend)?.library
    if (!library) throw new Error(`后端 ${message.backend} 没有可管理的引擎和模型`)
    const method = library[message.method] as ((...args: unknown[]) => unknown) | undefined
    if (!method) throw new Error(`后端 ${message.backend} 不支持 ${message.method}`)
    await method.apply(library, message.args)
    send({ type: 'result', call: message.call, ok: true, value: null })
  } catch (error) {
    send({ type: 'result', call: message.call, ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

/** The plugin's module once it activated, and its id for log lines. */
let activated: { id: string; module: PluginModule } | undefined

/** Gives the plugin its `deactivate`, at most DEACTIVATE_TIMEOUT_MS, then exits whatever it did. */
async function deactivate(): Promise<never> {
  if (activated?.module.deactivate) {
    const { id, module } = activated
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
      const line: HostMessage = {
        type: 'log',
        id,
        level: 'error',
        message: `deactivate failed: ${error instanceof Error ? error.message : String(error)}`,
      }
      await new Promise((resolve) => (process.send ? process.send(line, resolve) : resolve(undefined)))
    } finally {
      clearTimeout(timer)
    }
  }
  process.exit()
}

// Without the kernel nobody can use the plugin, and a process left behind would keep its engines running.
process.on('disconnect', () => process.exit())

process.on('message', (data: KernelMessage) => {
  switch (data.type) {
    case 'activate': {
      const { plugin } = data
      send({ type: 'activating', id: plugin.id })
      activatePlugin(plugin.entry, contextFor(plugin), ACTIVATE_TIMEOUT_MS).then(
        (module) => {
          activated = { id: plugin.id, module }
          send({ type: 'activated', id: plugin.id })
        },
        (error: unknown) => send({ type: 'failed', id: plugin.id, reason: error instanceof Error ? error.message : String(error) }),
      )
      break
    }
    case 'deactivate':
      void deactivate()
      break
    case 'settings':
      settings.set(data.id, data.settings)
      for (const listener of settingsListeners.get(data.id) ?? []) listener()
      break
    case 'credentials':
      credentials.set(data.id, data.credentials)
      for (const listener of credentialListeners.get(data.id) ?? []) listener()
      break
    case 'call':
      void call(data)
      break
    case 'library-call':
      void libraryCall(data)
      break
    case 'cancel':
      calls.get(data.call)?.abort(new Error('cancelled'))
      break
    case 'answered': {
      const asked = asks.get(data.request)
      asks.delete(data.request)
      if (data.ok) asked?.resolve(data.value)
      else asked?.reject(new Error(data.error))
      break
    }
    case 'models':
      modelsDir = data.dir
      models = data.models
      for (const listener of modelListeners) listener()
      break
    case 'downloads':
      receiveDownloads(data.downloads)
      break
    case 'proxy':
      useProxy(data.proxy)
      break
    case 'needed': {
      const waiting = needs.get(data.request)
      needs.delete(data.request)
      if (data.ok) waiting?.resolve(data.path)
      else waiting?.reject(new Error(data.error))
      break
    }
  }
})
