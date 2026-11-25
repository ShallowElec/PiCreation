/**
 * The plugins: where they are found, which are on, what the user set and saved for them, and the plugin host that runs
 * their host entries. The kernel's other parts reach the host only through this.
 */
import { mkdir, rm } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import type { DownloadInfo, Manifest, ModelEntry } from '@picreation/plugin-api'
import type { Backends, PluginCredentials } from './backend'
import type { Components } from './components'
import { requestSchema, type Downloads } from './downloads'
import type { Logs } from './logs'
import { ruleSchema, toldSchema, type ModelLibrary } from './modelLibrary'
import { PluginHost } from './pluginHost'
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
  net(): NetSettings
  /** The plugins or where one stands changed. */
  changed(plugins: Plugins): void
}

export class PluginManager {
  readonly #o: PluginManagerOptions
  /** Where plugins the user installs go. */
  readonly #installed: string
  #host: PluginHost | null = null
  /** The plugins turned on, for the settings they declare. */
  #manifests: Manifest[] = []
  /** Everything the last look for plugins found, usable or not. */
  #found: { plugins: FoundPlugin[]; problems: PluginProblem[] } = { plugins: [], problems: [] }
  #secrets: Secrets = {}

  constructor(options: PluginManagerOptions) {
    this.#o = options
    this.#installed = join(options.dataDir, 'installed-plugins')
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
    const manifest = this.#manifests.find((m) => m.id === plugin)
    const set = this.#o.prefs.value.plugins?.[plugin]
    return Object.entries(manifest?.contributes?.settings ?? {}).map(([key, s]) => ({
      plugin,
      key,
      ...s,
      value: set?.[key] ?? (s.type === 'folders' ? [] : s.type === 'choice' ? s.options[0]?.value : ''),
    }))
  }

  /** The credentials a plugin declares, with whether each is saved; a secret's value never leaves the kernel. */
  credentialsInfo(plugin: string): CredentialInfo[] {
    const manifest = this.#manifests.find((m) => m.id === plugin) ?? this.#found.plugins.find((p) => p.manifest.id === plugin)?.manifest
    return Object.entries(manifest?.contributes?.credentials ?? {}).map(([key, c]) => {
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
      plugins: this.#found.plugins.map(({ manifest, dir, entry }): PluginInfo => {
        const status = off.has(manifest.id) ? undefined : this.#host?.status(manifest.id)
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
      problems: this.#found.problems,
    }
  }

  /** Built-in plugins, the ones the user installed, then the extra folders. */
  async load(): Promise<void> {
    const { dataDir, builtIn, pluginDirs, prefs, logs, components, backends, library, queue } = this.#o
    this.#found = await discoverPlugins([...(builtIn ? [builtIn] : []), this.#installed, ...(pluginDirs ?? [])])
    const { plugins, problems } = this.#found
    for (const { dir, reason } of problems) logs.add('kernel', 'warn', `skipped plugin folder ${dir}: ${reason}`)
    const off = new Set(prefs.value.disabledPlugins)
    const on = plugins.filter((p) => !off.has(p.manifest.id))
    this.#manifests = on.map((p) => p.manifest)
    const hosted = await Promise.all(
      on.flatMap(({ manifest, entry }) => {
        if (!entry) return []
        const pluginData = join(dataDir, 'plugins', manifest.id)
        return [
          mkdir(pluginData, { recursive: true }).then(() => ({
            id: manifest.id,
            entry,
            dataDir: pluginData,
            settings: prefs.value.plugins?.[manifest.id] ?? {},
            credentials: { ...this.#secrets[manifest.id] },
            backends: manifest.contributes?.backends?.map((b) => b.id) ?? [],
          })),
        ]
      }),
    )
    this.#host = new PluginHost(hosted, {
      catalog: (backend, catalog) => backends.catalog(backend, catalog),
      library: (backend, state) => backends.library(backend, state),
      status: () => this.#o.changed(this.info()),
      need: (id) => components.need(id),
      log: (source, level, message) => logs.add(source, level, message),
      shared: () => ({ dir: library.dir, models: library.list(), downloads: queue.list(), proxy: this.#o.net().proxy }),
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
    })
    backends.attach(
      this.#manifests.flatMap((m) => (m.contributes?.backends ?? []).map((b) => ({ ...b, plugin: m.id }))),
      this.#host,
    )
    this.#o.changed(this.info())
  }

  /** Stops the plugins and loads them again, after one was turned on or off, installed or removed. */
  async reload(): Promise<void> {
    await this.#host?.stop()
    this.#host = null
    await this.load()
  }

  /**
   * Stops the host. It is told to stop before this returns, so a caller can close the session in the same tick, before
   * any run hears its backend gone.
   */
  stop(): Promise<void> {
    const host = this.#host
    this.#host = null
    return host?.stop() ?? Promise.resolve()
  }

  /** The proxy changed. */
  proxy(proxy: string): void {
    this.#host?.proxy(proxy)
  }

  /** The model library changed. */
  models(dir: string, models: ModelEntry[]): void {
    this.#host?.models(dir, models)
  }

  /** The download queue changed. */
  downloads(downloads: DownloadInfo[]): void {
    this.#host?.downloads(downloads)
  }

  async saveSetting(plugin: string, key: string, value: unknown): Promise<void> {
    const setting = this.settingsOf(plugin).find((s) => s.key === key)
    if (!setting) throw new KernelError('not-found', `no setting ${key} in ${plugin}`)
    const ok =
      setting.type === 'file'
        ? typeof value === 'string'
        : setting.type === 'choice'
          ? setting.options?.some((o) => o.value === value)
          : Array.isArray(value) && value.every((v) => typeof v === 'string')
    if (!ok) throw new KernelError('invalid', `setting ${setting.key} does not take ${JSON.stringify(value)}`)
    const { prefs } = this.#o
    const values = { ...prefs.value.plugins?.[setting.plugin], [setting.key]: value }
    await prefs.update({ plugins: { ...prefs.value.plugins, [setting.plugin]: values } })
    this.#host?.settings(setting.plugin, values)
    this.#o.backends.refresh()
  }

  async saveCredential(plugin: string, key: string, value: string): Promise<void> {
    const credential = this.credentialsInfo(plugin).find((c) => c.key === key)
    if (!credential) throw new KernelError('not-found', `no credential ${key} in ${plugin}`)
    const { [credential.key]: _replaced, ...others } = this.#secrets[credential.plugin] ?? {}
    const values = value.trim() ? { ...others, [credential.key]: value.trim() } : others
    const next = { ...this.#secrets, [credential.plugin]: values }
    await this.#o.vault.save(next)
    this.#secrets = next
    this.#host?.credentials(credential.plugin, values)
    this.#o.changed(this.info())
    this.#o.backends.refresh()
  }

  async enable(id: string, on: boolean): Promise<void> {
    if (!this.#found.plugins.some((p) => p.manifest.id === id)) throw new KernelError('not-found', `no plugin ${id}`)
    const off = new Set(this.#o.prefs.value.disabledPlugins)
    if (on) off.delete(id)
    else off.add(id)
    await this.#o.prefs.update({ disabledPlugins: [...off] })
    await this.reload()
  }

  /** Installs the plugin folder or archive at `source`; returns its name. */
  async install(source: string): Promise<string> {
    const taken = new Set(this.#found.plugins.filter((p) => this.#isBuiltIn(p.dir)).map((p) => p.manifest.id))
    const manifest = await installPlugin(source, this.#installed, taken)
    await this.reload()
    return manifest.name
  }

  async remove(id: string): Promise<void> {
    const plugin = this.#found.plugins.find((p) => p.manifest.id === id)
    if (!plugin) throw new KernelError('not-found', `no plugin ${id}`)
    if (this.#isBuiltIn(plugin.dir)) throw new KernelError('refused', '内置插件无法卸载，可将其停用')
    await rm(plugin.dir, { recursive: true, force: true })
    await this.reload()
  }
}
