/**
 * The plugins: where they are found, which are on, what the user set and saved for them, and the process each one with
 * host code runs in. The kernel's other parts reach those processes only through this.
 */
import { mkdir, rm } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import type { DownloadInfo, ModelEntry } from '@picreation/plugin-api'
import type { BackendCalls, Backends, DeclaredBackend, PluginCredentials } from './backend'
import type { Components } from './components'
import type { Contributions } from './contributions'
import { requestSchema, type Downloads } from './downloads'
import type { Logs } from './logs'
import { ruleSchema, toldSchema, type ModelLibrary } from './modelLibrary'
import { PluginHost, type HostEvents } from './pluginHost'
import { installPlugin } from './pluginInstall'
import { discoverPlugins, type FoundPlugin, type PluginProblem } from './plugins'
import type { PrefsStore } from './prefs'
import type { SecretStore, Secrets } from './secrets'
import type { CredentialInfo, PluginInfo, PluginSetting, Plugins } from './shared/api'
import type { NetSettings } from './shared/models'
import { absolutePath, KernelError } from './shared/rpc'

/** What a plugin's `register` says of a model file or folder, which it names by its full path. */
const registeredSchema = toldSchema.extend({ path: absolutePath('模型位置') })

export interface PluginManagerOptions {
  /** Plugins' own data goes under plugins/<id> here, and the plugins the user installs beside it. */
  dataDir: string
  /** The plugins that come with the app: they can be turned off but not removed. */
  builtIn?: string
  /** More folders of plugins, such as ones being developed. */
  pluginDirs?: string[]
  /** Where plugins' credentials are kept. */
  vault: SecretStore
  prefs: PrefsStore
  logs: Logs
  components: Components
  backends: Backends
  library: ModelLibrary
  queue: Downloads
  /** Rebuilt at every (re)load; what the plugins declare is read from it. */
  contributions: Contributions
  net(): NetSettings
  /** The plugins or where one stands changed. */
  changed(plugins: Plugins): void
}

export class PluginManager {
  readonly #o: PluginManagerOptions
  /** Where plugins the user installs go. */
  readonly #installed: string
  /** The process of each plugin with host code that is on, by plugin id. */
  readonly #hosts = new Map<string, PluginHost>()
  readonly #events: HostEvents
  /** Carries each backend's calls to its plugin's process. */
  readonly #calls: BackendCalls
  #declared: DeclaredBackend[] = []
  /** The last load or removal; the next waits for it, so two cannot start a process for the same plugin. */
  #busy: Promise<unknown> = Promise.resolve()
  /** Set by `stop`; a load still under way then starts nothing. */
  #stopped = false
  /** The plugins the last look found. */
  #found: FoundPlugin[] = []
  /** Plugin folders that could not be used, and declarations the index left out, from the last look. */
  #problems: PluginProblem[] = []
  #secrets: Secrets = {}

  constructor(options: PluginManagerOptions) {
    this.#o = options
    this.#installed = join(options.dataDir, 'installed-plugins')
    const { dataDir, logs, components, backends, library, queue } = options
    this.#events = {
      catalog: (backend, catalog) => backends.catalog(backend, catalog),
      library: (backend, state) => backends.library(backend, state),
      status: () => options.changed(this.info()),
      need: (id) => components.need(id),
      log: (source, level, message) => logs.add(source, level, message),
      shared: () => ({ dir: library.dir, models: library.list(), downloads: queue.list(), proxy: options.net().proxy }),
      register: async (_, entry) => {
        const { card, ...told } = registeredSchema.parse(entry)
        await library.register({ ...told, ...(card ? { card } : {}) })
      },
      classify: (plugin, rule) => {
        const parsed = ruleSchema.safeParse(rule)
        if (parsed.success) library.classify(parsed.data)
        else logs.add(plugin, 'error', `a model classifier rule was refused: ${parsed.error.message}`)
      },
      enqueue: async (plugin, id, wanted) => {
        const { file, into, ...request } = requestSchema.parse(wanted)
        const root = into === 'models' ? library.dir : join(dataDir, 'plugins', plugin)
        const target = resolve(root, file)
        if (!target.startsWith(root + sep)) throw new Error(`a download cannot go outside its folder: ${file}`)
        return queue.add(plugin, { ...request, file: target }, id)
      },
      cancelDownload: (plugin, id) => {
        if (!queue.list().some((d) => d.id === id && d.owner === plugin)) return
        queue.cancel(id).catch((error: unknown) => logs.add('kernel', 'error', `could not cancel a download: ${String(error)}`))
      },
    }
    const hostOf = (backend: string): PluginHost => {
      const plugin = this.#declared.find((d) => d.id === backend)?.plugin
      const host = plugin === undefined ? undefined : this.#hosts.get(plugin)
      if (!host) throw new Error(`后端 ${backend} 的插件没有在运行`)
      return host
    }
    this.#calls = {
      check: async (backend, request, credentials) => hostOf(backend).check(backend, request, credentials),
      generate: async (backend, request, call) => hostOf(backend).generate(backend, request, call),
      balance: async (backend, credentials) => hostOf(backend).balance(backend, credentials),
      libraryCall: async (backend, method, args) => hostOf(backend).libraryCall(backend, method, args),
    }
  }

  /** Reads the saved credentials; when they cannot be read, returns what to tell the user. */
  async loadSecrets(): Promise<string | undefined> {
    try {
      this.#secrets = await this.#o.vault.load()
      return undefined
    } catch (error) {
      // Without them a provider asks for its key again; the app itself still works.
      this.#o.logs.add('kernel', 'error', `could not read the saved credentials: ${error instanceof Error ? error.message : String(error)}`)
      return '保存的插件凭据无法读取，需要重新填写。'
    }
  }

  #isBuiltIn(dir: string): boolean {
    return this.#o.builtIn !== undefined && dir.startsWith(this.#o.builtIn)
  }

  /** The settings a plugin declares, with what the user set. */
  settingsOf(plugin: string): PluginSetting[] {
    const set = this.#o.prefs.value.plugins?.[plugin]
    return this.#o.contributions
      .list('settings')
      .filter((e) => e.plugin === plugin)
      .map(({ id: key, data: s }) => ({
        plugin,
        key,
        ...s,
        value: set?.[key] ?? (s.type === 'folders' ? [] : s.type === 'choice' ? s.options[0]?.value : ''),
      }))
  }

  /** The credentials a plugin declares, with whether each is saved; a secret's value never leaves the kernel. */
  credentialsInfo(plugin: string): CredentialInfo[] {
    return this.#o.contributions
      .list('credentials')
      .filter((e) => e.plugin === plugin)
      .map(({ id: key, data: c }) => {
        const value = this.#secrets[plugin]?.[key]
        return { plugin, key, ...c, saved: value !== undefined, ...(c.type === 'text' && value !== undefined ? { value } : {}) }
      })
  }

  /** What a backend's plugin gets with every call, and the first credential it needs that is missing. */
  credentialsOf(plugin: string): PluginCredentials {
    const fields = this.credentialsInfo(plugin)
    const missing = fields.find((c) => !c.saved && !c.optional)
    return { fields, values: { ...this.#secrets[plugin] }, ...(missing ? { missing: missing.title } : {}) }
  }

  /** Every plugin found and where it stands, for the plugins section of settings. */
  info(): Plugins {
    const off = new Set(this.#o.prefs.value.disabledPlugins)
    return {
      plugins: this.#found.map(({ manifest, dir, entry }): PluginInfo => {
        const status = off.has(manifest.id) ? undefined : this.#hosts.get(manifest.id)?.status()
        return {
          id: manifest.id,
          name: manifest.name,
          version: manifest.version,
          dir,
          builtIn: this.#isBuiltIn(dir),
          enabled: !off.has(manifest.id),
          state: off.has(manifest.id) ? 'off' : !entry ? 'idle' : (status?.state ?? 'starting'),
          ...(status?.state === 'failed' ? { reason: status.reason } : {}),
          settings: this.settingsOf(manifest.id),
          credentials: this.credentialsInfo(manifest.id),
        }
      }),
      problems: this.#problems,
    }
  }

  /**
   * Finds the plugins, built-in ones, the ones the user installed, then the extra folders, and indexes what they declare.
   * This only reads manifests, so the library can scan with the declarations of the plugins turned on.
   */
  discover(): Promise<void> {
    return this.#serially(() => this.#discover())
  }

  /**
   * Brings the processes in line with the plugins `discover` found: starts those of plugins turned on, stops those of
   * plugins turned off or gone, and restarts `restart`'s. The other processes keep running, with their calls.
   */
  start(restart?: string): Promise<void> {
    return this.#serially(() => this.#start(restart))
  }

  /** `discover` then `start` as one step, after a plugin was turned on or off, installed or removed. */
  load(restart?: string): Promise<void> {
    return this.#serially(async () => {
      await this.#discover()
      await this.#start(restart)
    })
  }

  #serially<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#busy.then(work)
    // The next one waits for this one to settle, however it went; this one's caller hears how.
    this.#busy = Promise.allSettled([run])
    return run
  }

  async #discover(): Promise<void> {
    const { builtIn, pluginDirs, prefs, logs, contributions } = this.#o
    const { plugins, problems } = await discoverPlugins([...(builtIn ? [builtIn] : []), this.#installed, ...(pluginDirs ?? [])])
    for (const { dir, reason } of problems) logs.add('kernel', 'warn', `skipped plugin folder ${dir}: ${reason}`)
    const off = new Set(prefs.value.disabledPlugins)
    const left = contributions.rebuild(
      plugins.map(({ manifest, dir }) => ({ manifest, dir, builtIn: this.#isBuiltIn(dir), enabled: !off.has(manifest.id) })),
    )
    for (const { plugin, reason } of left) logs.add('kernel', 'warn', `skipped a declaration of plugin ${plugin}: ${reason}`)
    this.#found = plugins
    this.#problems = [
      ...problems,
      ...left.flatMap(({ plugin, reason }) => plugins.filter((p) => p.manifest.id === plugin).map(({ dir }) => ({ dir, reason }))),
    ]
  }

  async #start(restart?: string): Promise<void> {
    const { dataDir, prefs, backends, contributions } = this.#o
    const off = new Set(prefs.value.disabledPlugins)
    this.#declared = contributions.list('backends', { enabled: true }).map(({ id, data, plugin }) => ({ id, name: data.name, plugin }))
    const wanted = new Map(
      this.#found.flatMap(({ manifest, entry }) => (entry && !off.has(manifest.id) ? [[manifest.id, entry] as const] : [])),
    )
    await Promise.all(
      [...this.#hosts].flatMap(([id, host]) => {
        if (wanted.has(id) && id !== restart) return []
        this.#hosts.delete(id)
        return [host.stop()]
      }),
    )
    const starting = [...wanted].filter(([id]) => !this.#hosts.has(id))
    await Promise.all(starting.map(([id]) => mkdir(join(dataDir, 'plugins', id), { recursive: true })))
    if (this.#stopped) return
    for (const [id, entry] of starting) {
      const plugin = {
        id,
        entry,
        dataDir: join(dataDir, 'plugins', id),
        settings: prefs.value.plugins?.[id] ?? {},
        credentials: { ...this.#secrets[id] },
        backends: this.#declared.filter((b) => b.plugin === id).map((b) => b.id),
      }
      this.#hosts.set(id, new PluginHost(plugin, this.#events))
    }
    backends.attach(this.#declared, this.#calls)
    this.#o.changed(this.info())
  }

  /**
   * Stops every plugin. Each is told to stop before this returns, so a caller can close the session in the same tick,
   * before any run hears its backend gone.
   */
  stop(): Promise<void> {
    this.#stopped = true
    const hosts = [...this.#hosts.values()]
    this.#hosts.clear()
    return Promise.all(hosts.map((host) => host.stop())).then(() => undefined)
  }

  /** The proxy changed. */
  proxy(proxy: string): void {
    for (const host of this.#hosts.values()) host.proxy(proxy)
  }

  /** The model library changed. */
  models(dir: string, models: ModelEntry[]): void {
    for (const host of this.#hosts.values()) host.models(dir, models)
  }

  /** The download queue changed. */
  downloads(downloads: DownloadInfo[]): void {
    for (const host of this.#hosts.values()) host.downloads(downloads)
  }

  async saveSetting(plugin: string, key: string, value: unknown): Promise<void> {
    const setting = this.#o.contributions.get('settings', plugin, key)?.data
    if (!setting) throw new KernelError('not-found', `no setting ${key} in ${plugin}`)
    const ok =
      setting.type === 'file'
        ? typeof value === 'string'
        : setting.type === 'choice'
          ? setting.options.some((o) => o.value === value)
          : Array.isArray(value) && value.every((v) => typeof v === 'string')
    if (!ok) throw new KernelError('invalid', `setting ${key} does not take ${JSON.stringify(value)}`)
    const { prefs } = this.#o
    const values = { ...prefs.value.plugins?.[plugin], [key]: value }
    await prefs.update({ plugins: { ...prefs.value.plugins, [plugin]: values } })
    this.#hosts.get(plugin)?.settings(values)
    this.#o.backends.refresh()
  }

  async saveCredential(plugin: string, key: string, value: string): Promise<void> {
    if (!this.#o.contributions.get('credentials', plugin, key)) throw new KernelError('not-found', `no credential ${key} in ${plugin}`)
    const { [key]: _replaced, ...others } = this.#secrets[plugin] ?? {}
    const values = value.trim() ? { ...others, [key]: value.trim() } : others
    const next = { ...this.#secrets, [plugin]: values }
    await this.#o.vault.save(next)
    this.#secrets = next
    this.#hosts.get(plugin)?.credentials(values)
    this.#o.changed(this.info())
    this.#o.backends.refresh()
  }

  async enable(id: string, on: boolean): Promise<void> {
    if (!this.#found.some((p) => p.manifest.id === id)) throw new KernelError('not-found', `no plugin ${id}`)
    const off = new Set(this.#o.prefs.value.disabledPlugins)
    if (on) off.delete(id)
    else off.add(id)
    await this.#o.prefs.update({ disabledPlugins: [...off] })
    // Turning on a plugin that is on starts it afresh, which is how a struck plugin gets another go.
    await this.load(on ? id : undefined)
  }

  /** Installs the plugin folder or archive at `source`; returns its name. */
  async install(source: string): Promise<string> {
    const taken = new Set(this.#found.filter((p) => this.#isBuiltIn(p.dir)).map((p) => p.manifest.id))
    const manifest = await installPlugin(source, this.#installed, taken)
    // A new version of an installed plugin replaced the files its process runs.
    await this.load(manifest.id)
    return manifest.name
  }

  async remove(id: string): Promise<void> {
    const plugin = this.#found.find((p) => p.manifest.id === id)
    if (!plugin) throw new KernelError('not-found', `no plugin ${id}`)
    if (this.#isBuiltIn(plugin.dir)) throw new KernelError('refused', '内置插件无法卸载，可将其停用')
    await this.#serially(async () => {
      // Its process stops first, so none of its files is in use while the folder is deleted (Windows refuses that).
      const host = this.#hosts.get(id)
      this.#hosts.delete(id)
      await host?.stop()
      await rm(plugin.dir, { recursive: true, force: true })
      await this.#discover()
      await this.#start()
    })
  }
}
