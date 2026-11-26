/**
 * The plugins: where they are found, which are on, what the user set and saved for them, and the process each one with
 * host code runs in. The kernel's other parts reach those processes only through this.
 */
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Invocation, Outcome } from '@picreation/core'
import type { CheckResult, Cost, DownloadInfo, JobState, Made, ModelEntry, Progress } from '@picreation/plugin-api'
import type { BackendCalls, Backends, DeclaredBackend, PluginCredentials } from './backend'
import type { Components } from './components'
import type { Gpu } from './gpu/probe'
import type { Contributions } from './contributions'
import type { Downloads } from './downloads'
import type { StepRuns } from './editSteps'
import type { Logs } from './logs'
import type { ModelLibrary } from './modelLibrary'
import { pluginApi, type PluginCaller } from './pluginApi'
import { NoTarget, PluginHost, type HostEvents, type InvokeOptions } from './pluginHost'
import { installPlugin } from './pluginInstall'
import { discoverPlugins, type FoundPlugin, type PluginProblem } from './plugins'
import type { PrefsStore } from './prefs'
import type { SecretStore, Secrets } from './secrets'
import type { Contribution, CredentialInfo, PluginInfo, PluginSetting, Plugins } from './shared/api'
import { contributionId } from './shared/appContributions'
import { APP } from './shared/nodeTypes'
import type { NetSettings } from './shared/models'
import { KernelError } from './shared/rpc'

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
  gpu: Pick<Gpu, 'devices'>
  backends: Backends
  library: ModelLibrary
  queue: Downloads
  /** Rebuilt at every (re)load; what the plugins declare is read from it. */
  contributions: Contributions
  /** The edit-step runs under way, whose redraws and engine calls the plugins running them ask for. */
  steps: StepRuns
  net(): NetSettings
  /** Runs a command a plugin sends on the open project's document. */
  execute(invocation: Invocation): Outcome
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
    const { dataDir, logs, components, gpu, backends, library, queue, steps, execute } = options
    const api = pluginApi({
      dataDir,
      backends,
      components,
      gpu,
      library,
      queue,
      steps,
      execute,
      declares: (plugin, backend) => this.#declared.some((d) => d.id === backend && d.plugin === plugin),
    })
    this.#events = {
      catalog: (backend, catalog) => backends.catalog(backend, catalog),
      library: (backend, state) => backends.library(backend, state),
      status: () => options.changed(this.info()),
      log: (source, level, message) => logs.add(source, level, message),
      shared: () => ({ models: { dir: library.dir, models: library.list() }, downloads: queue.list(), proxy: options.net().proxy }),
      api: async (plugin, method, args) => api.call(this.#caller(plugin), method, args),
    }
    const hostOf = (backend: string): PluginHost => {
      const plugin = this.#declared.find((d) => d.id === backend)?.plugin
      const host = plugin === undefined ? undefined : this.#hosts.get(plugin)
      if (!host) throw new Error(`后端 ${backend} 的插件没有在运行`)
      return host
    }
    // The targets a backend's plugin registers for it in its process: `backend:<id>` and, with a library, `library:<id>`.
    this.#calls = {
      check: async (backend, request, credentials) =>
        (await hostOf(backend).invoke(`backend:${backend}`, 'check', [request, credentials])) as CheckResult,
      generate: async (backend, request, { credentials, signal, progress, submitted, state }) => {
        const [method, args] = state === undefined ? ['generate', [request, credentials]] : ['resume', [request, credentials, state]]
        const made = await hostOf(backend).invoke(`backend:${backend}`, method, args, {
          signal,
          progress: (kind, value) => (kind === 'submitted' ? submitted(value as JobState) : progress(value as Progress)),
        })
        return made as Made
      },
      balance: async (backend, credentials) =>
        (await hostOf(backend).invoke(`backend:${backend}`, 'balance', [credentials])) as Cost | null,
      libraryCall: async (backend, method, args) => {
        await hostOf(backend).invoke(`library:${backend}`, method, args)
      },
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
    this.#declared = contributions
      .list('backends', { enabled: true })
      .map(({ id, data, plugin, version }) => ({ id, name: data.name, plugin, version }))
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
        editSteps: contributions
          .list('editSteps', { enabled: true })
          .filter((s) => s.plugin === id)
          .map((s) => s.id),
        exporters: contributions
          .list('exporters', { enabled: true })
          .filter((e) => e.plugin === id)
          .map((e) => e.id),
        commands: contributions
          .list('commands')
          .filter((c) => c.plugin === id)
          .map((c) => c.id),
        env: contributions.capabilitiesOf(id).env?.names ?? [],
      }
      this.#hosts.set(id, new PluginHost(plugin, this.#events))
    }
    backends.attach(this.#declared, this.#calls)
    this.#o.changed(this.info())
  }

  /** Who a call from `plugin`'s process comes from, as the kernel knows the plugin, never as the process says. */
  #caller(plugin: string): PluginCaller {
    const found = this.#found.find((p) => p.manifest.id === plugin)
    if (!found) throw new KernelError('not-found', `no plugin ${plugin}`)
    return { id: plugin, actor: `plugin:${plugin}`, dir: found.dir, capabilities: this.#o.contributions.capabilitiesOf(plugin) }
  }

  /** Calls `method` of a target that plugin `plugin` registered in its process, such as `plan` of `editStep:inpaint`. */
  invoke(plugin: string, target: string, method: string, args: unknown[], options?: InvokeOptions): Promise<unknown> {
    const host = this.#hosts.get(plugin)
    if (!host) return Promise.reject(new Error(`插件 ${plugin} 没有在运行`))
    return host.invoke(target, method, args, options)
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
    for (const host of this.#hosts.values()) host.event('proxy', proxy)
  }

  /** The model library changed. */
  models(dir: string, models: ModelEntry[]): void {
    for (const host of this.#hosts.values()) host.event('models', { dir, models })
  }

  /** The download queue changed. */
  downloads(downloads: DownloadInfo[]): void {
    for (const host of this.#hosts.values()) host.event('downloads', downloads)
  }

  /** The plugin command a key or a menu entry names by its global id; the app's own commands run in the page. */
  command(id: string): Contribution<'commands'> {
    const entry = this.#o.contributions.list('commands').find((c) => c.plugin !== APP && contributionId(c) === id)
    if (!entry) throw new KernelError('not-found', `没有命令 ${id}`)
    return entry
  }

  /**
   * Runs a plugin's command in the plugin's process; what its handler changes in the document is the plugin's doing
   * (pluginApi.ts). A plugin that is off runs nothing, and one with no handler for it cannot run it.
   */
  async runCommand(entry: Contribution<'commands'>, args: unknown): Promise<unknown> {
    const name = this.#found.find((p) => p.manifest.id === entry.plugin)?.manifest.name ?? entry.plugin
    if (!entry.enabled) throw new KernelError('refused', `插件「${name}」已停用`)
    const host = this.#hosts.get(entry.plugin)
    if (!host) throw new KernelError('unavailable', `插件「${name}」没有在运行`)
    try {
      return await host.invoke(`command:${entry.id}`, 'run', [args])
    } catch (error) {
      if (error instanceof NoTarget) throw new KernelError('unavailable', `插件「${name}」没有处理「${entry.data.title}」的代码`)
      throw error
    }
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
    const manifest = await installPlugin(source, this.#installed, taken, { models: this.#o.library.dir })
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
