/**
 * The plugins: where they are found, which are on, what the user set and saved for them, and the process each one with
 * host code runs in. The kernel's other parts reach those processes only through this.
 */
import { mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { basename, delimiter, dirname, extname, join, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { AgentSecrets } from '@picreation/agent'
import type { Invocation, Outcome } from '@picreation/core'
import type {
  CapabilityLine,
  CheckResult,
  Cost,
  DownloadInfo,
  JobState,
  Json,
  Made,
  Manifest,
  ModelEntry,
  Progress,
  RequestDescription,
} from '@picreation/plugin-api'
import { capabilityLines } from '@picreation/plugin-api'
import { z } from 'zod'
import { nothing, type BackendCalls, type Backends, type DeclaredBackend, type PluginCredentials } from './backend'
import type { Components } from './components'
import type { Gpu } from './gpu/probe'
import type { Contributions } from './contributions'
import type { Downloads } from './downloads'
import type { StepRuns } from './editSteps'
import type { Logs } from './logs'
import type { ModelLibrary } from './modelLibrary'
import { pluginApi, type PluginApiServices, type PluginCaller } from './pluginApi'
import type { CatalogEntry, PluginCatalog } from './pluginCatalog'
import { HOST_READS, INVOKE_TIMEOUT_MS, NoTarget, PluginHost, SETTLE_MS, type HostEvents, type InvokeOptions } from './pluginHost'
import { installPlugin, unpackPlugin } from './pluginInstall'
import { permissionFlags, pickedReads, type PluginPermissions } from './pluginPermissions'
import type { ProviderHealth } from './providerHealth'
import type { RequestFolders } from './requestFolders'
import { READY_TIMEOUT_MS, type ProcessSupervisor } from './processes'
import type { PythonEnvs } from './pythonEnvs'
import { discoverPlugins, fileInside, type FoundPlugin, type PluginProblem } from './plugins'
import type { PrefsStore } from './prefs'
import { newer } from './runtimes'
import type { SecretStore, Secrets } from './secrets'
import type { PendingConsent } from './shared/admin'
import type {
  CatalogPlugin,
  Contribution,
  CredentialInfo,
  EnvInfo,
  LibraryMethod,
  PluginCatalogInfo,
  PluginEvent,
  PluginInfo,
  PluginSetting,
  Plugins,
} from './shared/api'
import { contributionId } from './shared/appContributions'
import { APP } from './shared/nodeTypes'
import type { NetSettings } from './shared/models'
import { KernelError } from './shared/rpc'
import { Trust, type Asked } from './trust'

/** A plugin event's payload as JSON, at most: an event says where the plugin stands, and pictures belong in assets. */
const MAX_EVENT_BYTES = 256 * 1024
/** The least time between two of one plugin's events, so a plugin emitting in a loop cannot flood the pages: 20 a second. */
const EVENT_GAP_MS = 50
/** The most of one plugin's events, topics and payloads as JSON, that may wait for the gap at once. */
const MAX_WAITING_BYTES = 1024 * 1024
/** A topic names what an event is about, such as `job`, not one per item: that is what the payload is for. */
const MAX_TOPIC_LENGTH = 128

/** A local backend's check may first start its engine, which has READY_TIMEOUT_MS to come up, then check as usual. */
const CHECK_TIMEOUT_MS = READY_TIMEOUT_MS + INVOKE_TIMEOUT_MS
/** Where in the vault the built-in agent's namespaces are. */
const AGENT_SECRETS = 'picreation.agent.'
/** The shortest secret whose last four characters are shown: of a shorter one, four would be too large a part. */
const HINT_MIN_LENGTH = 12
/**
 * The library methods that may switch the engine, which restarts it: its environment can download a runtime library the
 * first time, and the library's state shows how that goes. Download, cancel and refresh answer within the usual limit.
 */
const RESTARTS_ENGINE = new Set<LibraryMethod>(['use', 'remove'])

const JSON_VALUE = z.json()

/** Characters that could break a consent dialog's or a terminal's lines, reorder its text or send escape codes. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu

/** Text a plugin wrote, as one line of at most `max` characters, so it cannot pass for the app's own lines. */
function plain(text: string, max: number): string {
  const chars = [...text.replace(UNPRINTABLE, ' ').trim()]
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('')
}

/** Capability lines as the user reads them, each reason a plain line. */
const shown = (lines: CapabilityLine[]) => lines.map((l) => ({ ...l, reason: plain(l.reason, 200) }))

/** Throws unless an archive's manifest is the catalog entry's plugin, at its version, declaring what it lists. */
function refuseUnlike(manifest: Manifest, entry: CatalogEntry): void {
  if (manifest.id !== entry.id || manifest.version !== entry.version)
    throw new KernelError('refused', `插件包是 ${manifest.id} ${manifest.version}，插件目录里列的是 ${entry.id} ${entry.version}，没有安装`)
  if (!isDeepStrictEqual(manifest.capabilities ?? {}, entry.capabilities ?? {}))
    throw new KernelError('refused', '插件包声明的权限与插件目录里列的不同，没有安装')
}

/**
 * The files a page module's folder serves: scripts, styles, data, pictures and fonts. Not HTML, which would open as a
 * page of the app's own origin, nor anything a browser could take for it.
 */
const UI_FILES = new Set(['.js', '.mjs', '.css', '.json', '.svg', '.png', '.webp', '.woff2'])

/**
 * The size of `value` as JSON in bytes, or undefined when it is not JSON. A plugin's process can send what JSON would
 * change or drop on the way to the page, such as a Map, a Date, undefined or a cycle, which the page would then not
 * see as the plugin sent it.
 */
function jsonBytes(value: unknown): number | undefined {
  try {
    const text = JSON.stringify(value)
    return text !== undefined && JSON_VALUE.safeParse(value).success ? Buffer.byteLength(text) : undefined
  } catch {
    // A cycle or a BigInt, or nesting deeper than the check can recurse (it overflows the stack at about 1,500 levels,
    // which a plugin's message can carry): not JSON, which is the answer.
    return undefined
  }
}

/**
 * One plugin's events on their way to the pages: when the last went, the newest payload of each topic waiting with
 * the bytes it takes, topic included, and the bytes of all of them.
 */
interface EventGate {
  last: number
  waiting: Map<string, { payload: Json; bytes: number }>
  bytes: number
  timer?: NodeJS.Timeout
}

/**
 * How the working folder of a staged version starts, in `plugin-staging`: with an underscore, which no plugin id has,
 * so no catalog download's folder (`<id>-…`) is taken for one.
 */
const STAGED = 'update_'

export interface PluginManagerOptions {
  /** Plugins' own data goes under plugins/<id> here, and the plugins the user installs beside it. */
  dataDir: string
  /** The plugins that come with the app: they can be turned off but not removed. */
  builtIn?: string
  /** Ids of plugins in `builtIn` that are not loaded at all, as the demo backend is outside tests. */
  withheld?: ReadonlySet<string>
  /** More folders of plugins, such as ones being developed; trusted, as the developer named them at start. */
  pluginDirs?: string[]
  /** Installs plugins from a folder or an archive, not only from the plugin catalog (`--allow-unlisted-plugins`). */
  allowUnlisted?: boolean
  /** How plugins' processes run under Node's permission model (`--plugin-permissions`); `off` when left out. */
  permissions?: PluginPermissions
  /** The open project's folder, whose pictures go to plugins by path; null while none is open. */
  project(): string | null
  /** Which plugins an agent wrote need repair, which their settings show. */
  health?: Pick<ProviderHealth, 'failing' | 'forget'>
  /** Where the kernel makes the folders of the calls it hands to plugins. */
  requests: Pick<RequestFolders, 'of' | 'root'>
  /** What plugins install and update from, and its block list. */
  catalog: Pick<PluginCatalog, 'entries' | 'entry' | 'blocked' | 'download' | 'generated'>
  /** Where plugins' credentials are kept. */
  vault: SecretStore
  prefs: PrefsStore
  logs: Logs
  components: Components
  gpu: Pick<Gpu, 'devices'>
  /** Turns on the GPU, which the plugins' processes take and free memory for. */
  arbiter: PluginApiServices['arbiter']
  backends: Backends
  library: ModelLibrary
  queue: Downloads
  /** Rebuilt at every (re)load; what the plugins declare is read from it. */
  contributions: Contributions
  /** The edit-step runs under way, whose redraws and engine calls the plugins running them ask for. */
  steps: StepRuns
  /** The programs run for plugins, which stop with their plugin's process. */
  processes: ProcessSupervisor
  /** The Python environments the plugins declare, which their processes use through `context.python`. */
  envs: PluginApiServices['envs'] & Pick<PythonEnvs, 'uninstalled'>
  /** Where the plugins' `context.net` downloads and requests go. */
  network: PluginApiServices['net']
  net(): NetSettings
  /** Runs a command a plugin sends on the open project's document. */
  execute(invocation: Invocation): Outcome
  /** The open project's document as a plugin reads it, and what a command does to it. */
  read: PluginApiServices['read']
  effectOf: PluginApiServices['effectOf']
  /** The agent tool calls under way, whose commands a plugin sends as part of the call. */
  agentTools: PluginApiServices['agentTools']
  /** Puts a plugin's question to the person (`context.ask`). */
  ask: PluginApiServices['ask']
  /** The plugins or where one stands changed. */
  changed(plugins: Plugins): void
  /** A plugin's event for its pages, checked and throttled. */
  event(event: PluginEvent): void
}

export class PluginManager {
  readonly #o: PluginManagerOptions
  /** Where plugins the user installs go. */
  readonly #installed: string
  /** The process of each plugin with host code that is on, by plugin id. */
  readonly #hosts = new Map<string, PluginHost>()
  readonly #events: HostEvents
  readonly #api: ReturnType<typeof pluginApi>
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
  /** The last save of the vault; the next waits for it and starts from what it saved, so no save undoes another. */
  #saving: Promise<unknown> = Promise.resolve()
  readonly #gates = new Map<string, EventGate>()
  readonly #trust: Trust
  /** The installed plugins that wait for the user's consent, with what to allow, from the last look. */
  #pending = new Map<string, Asked>()
  /** Built-in and installed plugins whose version the catalog blocks, with why, from the last look. */
  #blocked = new Map<string, string>()
  /** The manifests of the built-in plugins a newer catalog copy replaces, by id, from the last look. */
  #bundled = new Map<string, Manifest>()
  /**
   * The version of each plugin installed from the catalog since the kernel started, whose consent dialog leaves out
   * 未经目录审查. Kept in memory only, so after a restart the dialog shows the notice: the cautious side.
   */
  readonly #listed = new Map<string, string>()
  /**
   * Versions the kernel wrote of installed plugins, such as an agent's repair of a provider it wrote, that wait for the
   * user's consent while the version they replace keeps running: each one's working folder, holding the plugin at
   * `<work>/<id>`, its manifest, and what it changes, in the writer's words. Kept in memory: after a restart the writer
   * proposes again, and the first `discover` deletes the folders left behind.
   */
  readonly #staged = new Map<string, { work: string; manifest: Manifest; changes: string[] }>()
  /** Whether the folders staged before this kernel started are gone; `stage` needs a plugin found first, so none is ours. */
  #swept = false

  constructor(options: PluginManagerOptions) {
    this.#o = options
    this.#installed = join(options.dataDir, 'installed-plugins')
    this.#trust = new Trust(join(options.dataDir, 'trust.json'), (message) => options.logs.add('kernel', 'warn', message))
    const { dataDir, agentTools, logs, components, gpu, arbiter, backends, library, queue, steps, execute, processes, network, envs } =
      options
    const api = pluginApi({
      dataDir,
      agentTools,
      backends,
      components,
      gpu,
      arbiter,
      library,
      queue,
      steps,
      execute,
      read: options.read,
      effectOf: options.effectOf,
      processes,
      envs,
      net: network,
      tell: (plugin, topic, payload) => this.#hosts.get(plugin)?.event(topic, payload),
      ask: options.ask,
      name: (plugin) => this.name(plugin),
      invoke: (plugin, target, method, args, invokeOptions) => this.invoke(plugin, target, method, args, invokeOptions),
      declares: (plugin, backend) => this.#declared.some((d) => d.id === backend && d.plugin === plugin),
    })
    this.#api = api
    this.#events = {
      catalog: (backend, catalog) => backends.catalog(backend, catalog),
      library: (backend, state) => backends.library(backend, state),
      status: () => options.changed(this.info()),
      log: (source, level, message) => logs.add(source, level, message),
      shared: () => ({ models: { dir: library.dir, models: library.list() }, downloads: queue.list(), proxy: options.net().proxy }),
      api: async (plugin, method, args, call) => api.call(this.#caller(plugin, call), method, args),
      emit: (plugin, topic, payload) => this.#emit(plugin, topic, payload),
      // A crash too: the programs and transfers of a process that is gone are nobody's, and a restarted one starts its own.
      exited: (plugin) => {
        api.exited(plugin)
        void processes.stopOwner(plugin)
      },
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
        (await hostOf(backend).invoke(`backend:${backend}`, 'check', [request, credentials], {
          timeoutMs: CHECK_TIMEOUT_MS,
        })) as CheckResult,
      generate: async (backend, request, { credentials, signal, progress, submitted, state }) => {
        const [method, args] = state === undefined ? ['generate', [request, credentials]] : ['resume', [request, credentials, state]]
        const made = await hostOf(backend).invoke(`backend:${backend}`, method, args, {
          // A run may take as long as it takes; the user sees its progress and can cancel it.
          timeoutMs: null,
          signal,
          progress: (kind, value) => (kind === 'submitted' ? submitted(value as JobState) : progress(value as Progress)),
        })
        return made as Made
      },
      describe: async (backend, request) =>
        (await hostOf(backend).invoke(`backend:${backend}`, 'describe', [request])) as RequestDescription | null,
      balance: async (backend, credentials) =>
        (await hostOf(backend).invoke(`backend:${backend}`, 'balance', [credentials])) as Cost | null,
      libraryCall: async (backend, method, args) => {
        await hostOf(backend).invoke(`library:${backend}`, method, args, RESTARTS_ENGINE.has(method) ? { timeoutMs: null } : {})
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
    if (this.#o.builtIn === undefined) return false
    // A separator after the folder, so that a sibling sharing its name as a prefix, such as `plugins-dev`, is not built in.
    const root = resolve(this.#o.builtIn)
    const at = resolve(dir)
    return at === root || at.startsWith(root + sep)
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

  /**
   * The last four characters of a saved secret, so the user can tell which key is saved without the key coming back to
   * a page; null when none is saved, or when it is so short that four characters would give much of it away. Only a
   * secret the plugin declares: the vault also holds the built-in agent's logins, which no page may read any part of.
   */
  credentialHint(plugin: string, key: string): string | null {
    if (this.#o.contributions.get('credentials', plugin, key)?.data.type !== 'secret') return null
    const saved = this.#secrets[plugin]
    const value = saved && Object.hasOwn(saved, key) ? saved[key] : undefined
    return value !== undefined && value.length >= HINT_MIN_LENGTH ? value.slice(-4) : null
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
      plugins: this.#found.map((found): PluginInfo => {
        const { manifest, dir, entry, ui } = found
        const status = off.has(manifest.id) ? undefined : this.#hosts.get(manifest.id)?.status()
        const errors = manifest.meta && this.#o.health?.failing(manifest.id, manifest.version)
        const staged = this.#staged.get(manifest.id)
        return {
          id: manifest.id,
          name: manifest.name,
          version: manifest.version,
          ...(manifest.license ? { license: manifest.license } : {}),
          capabilities: shown(capabilityLines(manifest.capabilities ?? {})),
          dir,
          builtIn: this.#isBuiltIn(dir),
          enabled: !off.has(manifest.id),
          state: this.#blocked.has(manifest.id)
            ? 'blocked'
            : off.has(manifest.id)
              ? 'off'
              : this.#pending.has(manifest.id)
                ? 'needs-consent'
                : !entry
                  ? 'idle'
                  : (status?.state ?? 'starting'),
          ...(this.#blocked.has(manifest.id)
            ? { reason: this.#blocked.get(manifest.id) }
            : status?.state === 'failed'
              ? { reason: status.reason }
              : status?.state === 'crashed'
                ? { restartIn: status.restartIn }
                : {}),
          ...(manifest.meta && errors ? { repair: { docs: manifest.meta.docs, errors } } : {}),
          ...(staged ? { update: staged.manifest.version } : {}),
          settings: this.settingsOf(manifest.id),
          credentials: this.credentialsInfo(manifest.id),
          processes: this.#o.processes.list(manifest.id),
          // A module, once imported, is kept by its address, as are the files it imports by relative paths: the version
          // in the path makes a page import a new version afresh, those files included.
          ...(ui && this.#uiFolder(found)
            ? { ui: { entry: `/plugins/${manifest.id}@${manifest.version}/ui/${encodeURIComponent(basename(ui))}` } }
            : {}),
        }
      }),
      problems: this.#problems,
      allowsUnlisted: this.#o.allowUnlisted ?? false,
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
    const { builtIn, withheld, pluginDirs, prefs, logs, contributions, catalog } = this.#o
    const discovered = await discoverPlugins(
      [...(builtIn ? [builtIn] : []), this.#installed, ...(pluginDirs ?? [])],
      builtIn ? { bundled: builtIn, installed: this.#installed } : undefined,
    )
    const { problems, shadowed, superseded } = discovered
    const plugins = discovered.plugins.filter(({ manifest, dir }) => !(withheld?.has(manifest.id) && this.#isBuiltIn(dir)))
    for (const { dir, reason } of problems) logs.add('kernel', 'warn', `skipped plugin folder ${dir}: ${reason}`)
    if (!this.#swept) await this.#sweepStaged()
    await this.#trust.load()
    // One after another: each rewrites trust.json.
    for (const copy of superseded) await this.#dropSuperseded(copy)
    this.#bundled = new Map(shadowed.map((p) => [p.manifest.id, p.manifest]))
    // `--plugins` folders are the developer's own, which the catalog's block list does not reach.
    this.#blocked = new Map(
      plugins.flatMap(({ manifest, dir }) => {
        const reason = this.#isBuiltIn(dir) || dirname(dir) === this.#installed ? catalog.blocked(manifest.id, manifest.version) : undefined
        return reason ? [[manifest.id, plain(reason, 200)] as const] : []
      }),
    )
    // Only what the user installed waits: built-in plugins come with the app, and `--plugins` folders are named at start.
    this.#pending = new Map(
      plugins.flatMap(({ manifest, dir }) => {
        const installed = dirname(dir) === this.#installed && !this.#blocked.has(manifest.id)
        const asked = installed ? this.#trust.needsConsent(manifest, this.#bundled.get(manifest.id)) : null
        return asked ? [[manifest.id, asked] as const] : []
      }),
    )
    const off = new Set(prefs.value.disabledPlugins)
    // A plugin waiting for consent, or blocked, declares nothing that runs, as if it were off.
    const left = contributions.rebuild(
      plugins.map(({ manifest, dir }) => ({
        manifest,
        dir,
        builtIn: this.#isBuiltIn(dir),
        enabled: !off.has(manifest.id) && !this.#pending.has(manifest.id) && !this.#blocked.has(manifest.id),
      })),
    )
    for (const { plugin, reason } of left) logs.add('kernel', 'warn', `skipped a declaration of plugin ${plugin}: ${reason}`)
    this.#found = plugins
    this.#problems = [
      ...problems,
      ...left.flatMap(({ plugin, reason }) => plugins.filter((p) => p.manifest.id === plugin).map(({ dir }) => ({ dir, reason }))),
    ]
  }

  /**
   * Deletes a catalog copy of a built-in plugin that the app now bundles at its version or a higher one, with what the
   * user allowed it: the bundled one runs, and a later copy from the catalog is asked about anew. Its environments stay,
   * since the bundled one uses them. One that cannot be deleted now is ignored until the next look.
   */
  async #dropSuperseded({ manifest, dir }: FoundPlugin): Promise<void> {
    try {
      await this.#trust.revoke(manifest.id)
      this.#listed.delete(manifest.id)
      await rm(dir, { recursive: true, force: true })
      this.#o.logs.add(
        'kernel',
        'info',
        `removed ${manifest.id} ${manifest.version} from ${dir}: the app now comes with this version or a newer one`,
      )
    } catch (error) {
      this.#o.logs.add('kernel', 'warn', `could not remove ${dir}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async #start(restart?: string): Promise<void> {
    const { dataDir, prefs, backends, contributions } = this.#o
    const off = new Set(prefs.value.disabledPlugins)
    this.#declared = contributions.list('backends', { enabled: true }).map(({ id, data, plugin, version }) => ({
      id,
      name: data.name,
      plugin,
      version,
      ...(this.#found.some((p) => p.manifest.id === plugin && p.manifest.meta) ? { generated: true } : {}),
    }))
    const wanted = new Map(
      this.#found.flatMap(({ manifest, entry, dir }) =>
        entry && !off.has(manifest.id) && !this.#pending.has(manifest.id) && !this.#blocked.has(manifest.id)
          ? [[manifest.id, { entry, dir, name: manifest.name }] as const]
          : [],
      ),
    )
    await Promise.all(
      [...this.#hosts].flatMap(([id, host]) => {
        if (wanted.has(id) && id !== restart) return []
        this.#hosts.delete(id)
        this.#closeGate(id)
        return [this.#stopHost(id, host)]
      }),
    )
    const starting = [...wanted].filter(([id]) => !this.#hosts.has(id))
    await Promise.all(starting.map(([id]) => mkdir(join(dataDir, 'plugins', id), { recursive: true })))
    if (this.#stopped) return
    const mode = this.#o.permissions ?? 'off'
    for (const [id, { entry, dir, name }] of starting) {
      const capabilities = contributions.capabilitiesOf(id)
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
        importers: contributions
          .list('importers', { enabled: true })
          .filter((e) => e.plugin === id)
          .map((e) => e.id),
        commands: contributions
          .list('commands')
          .filter((c) => c.plugin === id)
          .map((c) => c.id),
        agentTools: contributions
          .list('agentTools', { enabled: true })
          .filter((t) => t.plugin === id)
          .map((t) => t.id),
        components: contributions
          .list('components', { enabled: true })
          .filter((c) => c.plugin === id)
          .map((c) => c.id),
        env: capabilities.env?.names ?? [],
      }
      /** The refusals logged, so a path picked once is not logged again at every derivation. */
      const told = new Set<string>()
      // Read at each start of the process and at each `renew`, as the library finds other tools' folders after the
      // plugins have started, the user opens other projects, and picks other paths in the plugin's settings.
      const flags = () => {
        const project = this.#o.project()
        const { folders, found } = this.#o.library.state()
        const { picked, refused } = pickedReads(this.settingsOf(id), [{ path: dataDir, why: '内核的数据文件夹' }, ...this.guarded(id)])
        for (const { title, path, why } of refused) {
          const line = `不让插件「${name}」读取设置「${title}」中的 ${path}：${why}`
          if (!told.has(line)) this.#o.logs.add('kernel', 'warn', line)
          told.add(line)
        }
        return permissionFlags(
          capabilities,
          {
            plugin: dir,
            host: HOST_READS,
            data: plugin.dataDir,
            requests: this.#o.requests.of(id),
            models: folders.map((f) => f.path),
            toolFolders: found.map((f) => f.path),
            project: project === null ? [] : [project],
            programs: (process.env['PATH'] ?? '').split(delimiter).filter(Boolean),
            picked,
          },
          {
            media: plugin.backends.length + plugin.editSteps.length + plugin.importers.length > 0,
            calls: plugin.backends.length + plugin.editSteps.length + plugin.exporters.length > 0,
          },
        )
      }
      this.#hosts.set(id, new PluginHost(plugin, name, this.#events, { mode, flags }))
    }
    // The backends of a plugin with no code to run never report, and the app would wait for them for ever.
    for (const { id, plugin } of this.#declared) if (!wanted.has(plugin)) backends.catalog(id, nothing('插件没有可运行的代码'))
    backends.attach(this.#declared, this.#calls)
    this.#o.changed(this.info())
  }

  /** Stops a plugin's process, then what still runs for it, and resolves once all of it has exited. */
  async #stopHost(id: string, host: PluginHost | undefined): Promise<void> {
    await host?.stop()
    await this.#o.processes.stopOwner(id)
  }

  /**
   * Who a call from `plugin`'s process comes from, as the kernel knows the plugin, never as the process says, and in
   * the turn of the kernel's call `call` it was made in, if any.
   */
  #caller(plugin: string, call?: number): PluginCaller {
    const found = this.#found.find((p) => p.manifest.id === plugin)
    if (!found) throw new KernelError('not-found', `no plugin ${plugin}`)
    const capabilities = this.#o.contributions.capabilitiesOf(plugin)
    return {
      id: plugin,
      actor: `plugin:${plugin}`,
      dir: found.dir,
      capabilities,
      ...(call === undefined ? {} : { turn: `plugin:${plugin}:${call}` }),
    }
  }

  /**
   * The folder of a plugin's page module while the page may load it: the plugin is on, has the user's consent, is not
   * struck or blocked and declares `ui`.
   */
  #uiFolder({ manifest, ui }: FoundPlugin): string | undefined {
    if (!ui || !manifest.capabilities?.ui || this.#pending.has(manifest.id) || this.#blocked.has(manifest.id)) return undefined
    if (this.#o.prefs.value.disabledPlugins?.includes(manifest.id)) return undefined
    return this.#hosts.get(manifest.id)?.status().state === 'struck' ? undefined : dirname(ui)
  }

  /**
   * The file of plugin `id`'s page module folder at `path`, for `/plugins/<id>[@<tag>]/ui/<path>`, or null: while the page may
   * load the module, for a file that is in that folder once links are followed and of a type in UI_FILES.
   */
  async pluginFile(id: string, path: string): Promise<string | null> {
    const found = this.#found.find((p) => p.manifest.id === id)
    const folder = found && this.#uiFolder(found)
    const file = folder && (await fileInside(folder, path))
    return file && UI_FILES.has(extname(file)) ? file : null
  }

  /**
   * The actor plugin `plugin`'s page components edit the document as: while the page may load its module, and only
   * with `project.access: write`, which its process needs to edit too.
   */
  pageActor(plugin: string): `plugin:${string}` {
    const found = this.#found.find((p) => p.manifest.id === plugin)
    if (!found) throw new KernelError('not-found', `没有插件 ${plugin}`)
    const { name } = found.manifest
    if (!this.#uiFolder(found)) throw new KernelError('refused', `插件「${name}」的界面现在不能使用`)
    const { actor, capabilities } = this.#caller(plugin)
    if (capabilities.project?.access !== 'write') throw new KernelError('refused', `插件「${name}」未声明能力「project.access: write」`)
    return actor
  }

  /** The name the plugin's manifest gives it, for the user; its id when it is not found. */
  name(plugin: string): string {
    return this.#found.find((p) => p.manifest.id === plugin)?.manifest.name ?? plugin
  }

  /** Whether plugin `plugin`'s process is up and activated, so the targets it registered can be called. */
  running(plugin: string): boolean {
    return this.#hosts.get(plugin)?.status().state === 'active'
  }

  /** Resolves once plugin `plugin`'s process has activated or failed to, or has exited, at most SETTLE_MS; at once when none is starting. */
  async settled(plugin: string): Promise<void> {
    await this.#hosts.get(plugin)?.settled(SETTLE_MS)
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
    for (const id of [...this.#gates.keys()]) this.#closeGate(id)
    return Promise.all(hosts.map((host) => host.stop())).then(() => this.#o.processes.close())
  }

  /** The proxy changed. */
  proxy(proxy: string): void {
    for (const host of this.#hosts.values()) host.event('proxy', proxy)
  }

  /**
   * The plugins' own folders, but that of plugin `except`, and the folders of their calls: what no path a plugin is
   * given to read may overlap, with why, as the user is told.
   */
  guarded(except?: string): { path: string; why: string }[] {
    return [
      ...this.#found.filter((p) => p.manifest.id !== except).map((p) => ({ path: p.dir, why: `插件「${p.manifest.name}」的文件夹` })),
      // The whole root, as it also holds what the calls of a plugin removed since left; a plugin reaches its own call
      // folders without a pick.
      { path: this.#o.requests.root, why: '插件调用的文件夹' },
    ]
  }

  /** The model library changed. */
  models(dir: string, models: ModelEntry[]): void {
    for (const host of this.#hosts.values()) host.event('models', { dir, models })
  }

  /**
   * What plugins' permission flags are derived from changed: the library's folders, or the project open. Each process
   * whose flags differ by now starts again with them (`PluginHost.renew`).
   */
  renew(): void {
    for (const host of this.#hosts.values()) host.renew()
  }

  /** The download queue changed. */
  downloads(downloads: DownloadInfo[]): void {
    for (const host of this.#hosts.values()) host.event('downloads', downloads)
  }

  /** The Python environments changed; a plugin whose environment gives another Python hears of it. */
  envs(list: EnvInfo[]): void {
    this.#api.envs(list)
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

  /**
   * Calls what plugin `plugin` handles as `method` (`context.handle`), for a page, and answers what it returns. A
   * plugin that is not running answers nothing, so the call is refused, as is one the plugin does not handle.
   */
  async pluginCall(plugin: string, method: string, args: Json[]): Promise<Json> {
    const found = this.#found.find((p) => p.manifest.id === plugin)
    if (!found) throw new KernelError('not-found', `没有插件 ${plugin}`)
    const { name } = found.manifest
    if (this.#o.prefs.value.disabledPlugins?.includes(plugin)) throw new KernelError('refused', `插件「${name}」已停用`)
    if (this.#pending.has(plugin)) throw new KernelError('refused', `插件「${name}」需要确认后才能运行`)
    if (this.#blocked.has(plugin)) throw new KernelError('refused', `插件「${name}」已被封禁：${this.#blocked.get(plugin)}`)
    const host = this.#hosts.get(plugin)
    const state = host?.status().state
    if (state === 'struck') throw new KernelError('refused', `插件「${name}」多次崩溃，已停用`)
    // A plugin still activating has not handled its methods yet; it would answer that it has none.
    if (!host || state !== 'active') throw new KernelError('unavailable', `插件「${name}」没有在运行`)
    let value: unknown
    try {
      value = await host.invoke(`ui:${method}`, 'call', args)
    } catch (error) {
      if (error instanceof NoTarget) throw new KernelError('not-found', `插件「${name}」没有提供 ${method}`)
      throw error
    }
    if (jsonBytes(value) === undefined) throw new Error(`插件「${name}」的 ${method} 返回的不是 JSON`)
    return value as Json
  }

  /** Checks an event a plugin's process sent, and passes it on, at most one every EVENT_GAP_MS per plugin. */
  #emit(plugin: string, topic: unknown, payload: unknown): void {
    // A process being stopped can still send; the plugin is off, removed or starting afresh, so its pages are done with it.
    if (!this.#hosts.has(plugin)) return
    const refuse = (why: string) => this.#o.logs.add(plugin, 'error', `event ${String(topic).slice(0, MAX_TOPIC_LENGTH)} dropped: ${why}`)
    if (typeof topic !== 'string' || !topic) return refuse('it has no topic')
    if (topic.length > MAX_TOPIC_LENGTH) return refuse(`its topic is longer than ${MAX_TOPIC_LENGTH} characters`)
    const size = jsonBytes(payload)
    if (size === undefined) return refuse('its payload is not JSON')
    if (size > MAX_EVENT_BYTES)
      return refuse(`its payload is ${Math.ceil(size / 1024)} KB as JSON, over the ${MAX_EVENT_BYTES / 1024} KB limit`)
    const gate = this.#gates.get(plugin) ?? { last: -Infinity, waiting: new Map(), bytes: 0 }
    this.#gates.set(plugin, gate)
    const bytes = Buffer.byteLength(topic) + size
    // Coalescing bounds the line only when topics repeat; a plugin emitting a new topic each time must not fill the kernel.
    const waiting = gate.bytes - (gate.waiting.get(topic)?.bytes ?? 0) + bytes
    if (waiting > MAX_WAITING_BYTES)
      return refuse(`its events waiting would come to ${Math.ceil(waiting / 1024)} KB, over the ${MAX_WAITING_BYTES / 1024} KB limit`)
    // A topic already waiting keeps its place in line with the newer payload: pages want where it stands, not each step.
    gate.waiting.set(topic, { payload: payload as Json, bytes })
    gate.bytes = waiting
    this.#release(plugin, gate)
  }

  /** Forgets a plugin's events still waiting, whose process is being stopped. */
  #closeGate(plugin: string): void {
    clearTimeout(this.#gates.get(plugin)?.timer)
    this.#gates.delete(plugin)
  }

  /** Passes on the gate's first waiting event if the last went EVENT_GAP_MS ago, and otherwise waits until then. */
  #release(plugin: string, gate: EventGate): void {
    if (gate.timer || !gate.waiting.size) return
    const wait = gate.last + EVENT_GAP_MS - performance.now()
    if (wait > 0) {
      gate.timer = setTimeout(() => {
        gate.timer = undefined
        this.#release(plugin, gate)
      }, wait)
      // Events still waiting need not keep the kernel's process from exiting.
      gate.timer.unref()
      return
    }
    const [topic, { payload, bytes }] = gate.waiting.entries().next().value!
    gate.waiting.delete(topic)
    gate.bytes -= bytes
    gate.last = performance.now()
    this.#o.event({ plugin, topic, payload })
    this.#release(plugin, gate)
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
    const host = this.#hosts.get(plugin)
    // A path picked in a file or folder setting is the plugin's to read: its process starts again with the flags that
    // allow it before it hears of the change, rather than reach for it first and be denied.
    host?.renew()
    host?.settings(values)
    // The pages show a plugin's settings from its info, so they hear of the new value as they do of a saved credential.
    this.#o.changed(this.info())
  }

  async saveCredential(plugin: string, key: string, value: string): Promise<void> {
    if (!this.#o.contributions.get('credentials', plugin, key)) throw new KernelError('not-found', `no credential ${key} in ${plugin}`)
    const saved = await this.#save((secrets) => {
      const { [key]: _replaced, ...others } = secrets[plugin] ?? {}
      return { ...secrets, [plugin]: value.trim() ? { ...others, [key]: value.trim() } : others }
    })
    const values = saved[plugin] ?? {}
    this.#hosts.get(plugin)?.credentials(values)
    this.#o.changed(this.info())
    this.#o.backends.refresh()
  }

  /**
   * The built-in agent's part of the vault, over the same copy and saves as the plugins' credentials. Its namespaces
   * have three parts (`picreation.agent.*`) and a plugin id two, so no plugin is ever handed one of them.
   */
  agentSecrets(): AgentSecrets {
    const own = (namespace: string) => {
      if (!namespace.startsWith(AGENT_SECRETS)) throw new Error(`the agent keeps no secrets under ${namespace}`)
      return namespace
    }
    return {
      get: async (namespace) => ({ ...this.#secrets[own(namespace)] }),
      set: async (namespace, entries) => {
        const key = own(namespace)
        await this.#save((secrets) => ({ ...secrets, [key]: entries }))
      },
    }
  }

  /** Saves the vault changed by `change`, after the saves before it; the copy in memory follows once it is on disk. */
  #save(change: (secrets: Secrets) => Secrets): Promise<Secrets> {
    const saving = this.#saving.then(async () => {
      const next = change(this.#secrets)
      await this.#o.vault.save(next)
      this.#secrets = next
      return next
    })
    this.#saving = saving.catch(() => undefined)
    return saving
  }

  async enable(id: string, on: boolean): Promise<void> {
    const found = this.#found.find((p) => p.manifest.id === id)
    if (!found) throw new KernelError('not-found', `no plugin ${id}`)
    const blocked = this.#blocked.get(id)
    if (on && blocked) throw new KernelError('refused', `插件「${found.manifest.name}」已被封禁：${blocked}`)
    const off = new Set(this.#o.prefs.value.disabledPlugins)
    if (on) off.delete(id)
    else off.add(id)
    await this.#o.prefs.update({ disabledPlugins: [...off] })
    // Turning on a plugin that is on starts it afresh, which is how a struck plugin gets another go.
    await this.load(on ? id : undefined)
  }

  /**
   * Installs the plugin folder or archive at `source`, which only a kernel started with `--allow-unlisted-plugins`
   * does, or a folder the kernel `written` itself, such as a provider an agent drafted, which no catalog could have
   * listed; returns its name. The plugin then waits for the user's consent, as does a new version that allows more.
   */
  async install(source: string, { written = false }: { written?: boolean } = {}): Promise<string> {
    if (!this.#o.allowUnlisted && !written) throw new KernelError('refused', '只能从插件目录安装；开发者可用 --allow-unlisted-plugins 启动')
    const taken = new Set([...this.#found.filter((p) => this.#isBuiltIn(p.dir)).map((p) => p.manifest.id), ...this.#bundled.keys()])
    const manifest = await installPlugin(source, this.#installed, taken, { models: this.#o.library.dir })
    this.#listed.delete(manifest.id)
    // A new version of an installed plugin replaced the files its process runs.
    await this.load(manifest.id)
    return manifest.name
  }

  /** Installed plugin `id` when an agent wrote it: its folder and version, and the version waiting for consent, if any. */
  generated(id: string): { dir: string; version: string; staged?: string } | undefined {
    const found = this.#found.find((p) => p.manifest.id === id)
    if (!found?.manifest.meta || dirname(found.dir) !== this.#installed) return undefined
    const staged = this.#staged.get(id)?.manifest.version
    return { dir: found.dir, version: found.manifest.version, ...(staged ? { staged } : {}) }
  }

  /**
   * Puts the plugin folder the kernel wrote at `source`, a new version of an installed plugin an agent wrote, beside it
   * to wait for the user's consent, in place of one that waited before. The installed version keeps running until the
   * user allows the new one, and goes on running if they never do. `changes` are what the new version changes, which
   * the consent dialog lists. Returns the plugin's name.
   */
  stage(source: string, changes: string[]): Promise<string> {
    return this.#serially(async () => {
      await mkdir(join(this.#o.dataDir, 'plugin-staging'), { recursive: true })
      const work = await mkdtemp(join(this.#o.dataDir, 'plugin-staging', STAGED))
      try {
        const manifest = await installPlugin(source, work, new Set(), { models: this.#o.library.dir })
        const found = this.#found.find((p) => p.manifest.id === manifest.id)
        if (!found || !this.generated(manifest.id)) throw new KernelError('not-found', `没有由 Agent 编写的已安装插件 ${manifest.id}`)
        // Its first version is not allowed yet: the user is asked about the one they would run, not two.
        if (this.#pending.has(manifest.id)) throw new KernelError('conflict', `「${found.manifest.name}」还在等待确认，确认后才能更新`)
        await this.#unstage(manifest.id)
        this.#staged.set(manifest.id, { work, manifest, changes })
        this.#o.changed(this.info())
        return manifest.name
      } catch (error) {
        await rm(work, { recursive: true, force: true })
        throw error
      }
    })
  }

  /**
   * Deletes the working folders of the versions staged when the kernel last stopped, before anything is staged here: a
   * staged version is kept in memory only, so its copy would otherwise stay in the data folder for good.
   */
  async #sweepStaged(): Promise<void> {
    const staging = join(this.#o.dataDir, 'plugin-staging')
    const names = await readdir(staging).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const name of names) if (name.startsWith(STAGED)) await rm(join(staging, name), { recursive: true, force: true })
    this.#swept = true
  }

  async #unstage(id: string): Promise<void> {
    const staged = this.#staged.get(id)
    this.#staged.delete(id)
    if (staged) await rm(staged.work, { recursive: true, force: true })
  }

  /** What the catalog offers, each plugin against the copy found here and what the user allowed that copy. */
  catalog(): PluginCatalogInfo {
    const { catalog } = this.#o
    const generated = catalog.generated()
    return {
      plugins: catalog.entries().map((entry): CatalogPlugin => {
        const found = this.#found.find((p) => p.manifest.id === entry.id)
        const blocked = catalog.blocked(entry.id, entry.version)
        const installed = found?.manifest.version
        // A `--plugins` copy is the developer's own, which `updatePlugin` leaves alone.
        const updatable = found !== undefined && (this.#isBuiltIn(found.dir) || dirname(found.dir) === this.#installed)
        // A built-in plugin counts as allowed what it declares; host code is not in the catalog, so only capabilities count.
        const allowed = this.#bundled.get(entry.id) ?? (found && this.#isBuiltIn(found.dir) ? found.manifest : undefined)
        const asked = this.#trust.needsConsent(entry, allowed && { capabilities: allowed.capabilities })
        return {
          id: entry.id,
          name: plain(entry.name, 64),
          version: entry.version,
          ...(entry.license ? { license: entry.license } : {}),
          size: entry.size,
          capabilities: shown(capabilityLines(entry.capabilities ?? {})),
          ...(installed ? { installed } : {}),
          update: updatable && !blocked && newer(entry.version, found.manifest.version),
          added: shown(asked?.capabilities ?? []),
          ...(blocked ? { blocked: plain(blocked, 200) } : {}),
        }
      }),
      ...(generated ? { generated } : {}),
    }
  }

  /** Installs plugin `id` from the catalog; returns its name. It then waits for the user's consent. */
  installFromCatalog(id: string): Promise<string> {
    const found = this.#found.find((p) => p.manifest.id === id)
    if (found) return Promise.reject(new KernelError('conflict', `已经装有「${found.manifest.name}」`))
    return this.#fromCatalog(id)
  }

  /**
   * Updates installed or built-in plugin `id` to the catalog's newer version; returns its name. It waits for consent
   * only when it asks for more than the user allowed, or than the built-in version declares.
   */
  updatePlugin(id: string): Promise<string> {
    const found = this.#found.find((p) => p.manifest.id === id)
    if (!found) return Promise.reject(new KernelError('not-found', `没有插件 ${id}`))
    const { name, version } = found.manifest
    if (!this.#isBuiltIn(found.dir) && dirname(found.dir) !== this.#installed)
      return Promise.reject(new KernelError('refused', `「${name}」来自 --plugins 文件夹，不从插件目录更新`))
    const entry = this.#o.catalog.entry(id)
    if (entry && !newer(entry.version, version)) return Promise.reject(new KernelError('conflict', `「${name}」已是最新版本`))
    return this.#fromCatalog(id)
  }

  /**
   * Fetches plugin `id`'s archive from the catalog into a staging folder in the data folder, beside the installed
   * plugins so that moving it in is one rename, and checks that it is what the catalog lists: the SHA-256, then the
   * id, version and capabilities of its manifest. Returns its name.
   */
  async #fromCatalog(id: string): Promise<string> {
    const { catalog, dataDir } = this.#o
    const entry = catalog.entry(id)
    if (!entry) throw new KernelError('not-found', `插件目录里没有 ${id}`)
    const blocked = catalog.blocked(id, entry.version)
    if (blocked)
      throw new KernelError('refused', `插件目录里的「${plain(entry.name, 64)}」${entry.version} 已被封禁：${plain(blocked, 200)}`)
    await mkdir(join(dataDir, 'plugin-staging'), { recursive: true })
    const work = await mkdtemp(join(dataDir, 'plugin-staging', `${id}-`))
    try {
      const archive = join(work, 'plugin.zip')
      await catalog.download(entry, archive)
      const { root, manifest } = await unpackPlugin(archive, join(work, 'unpacked'))
      refuseUnlike(manifest, entry)
      await this.#serially(() => this.#swapIn(id, root, join(work, 'previous')))
      return manifest.name
    } finally {
      await rm(work, { recursive: true, force: true })
    }
  }

  /**
   * Puts the plugin folder `root` in place of installed plugin `id` and starts it. The copy it replaces, installed at
   * `previous` or built in, stays until the new one is found in its place and, when it runs at once, has activated;
   * otherwise the new one goes and the old one comes back and starts again.
   */
  async #swapIn(id: string, root: string, previous: string): Promise<void> {
    const target = join(this.#installed, id)
    // Its files are in use while it runs, and Windows refuses to move them.
    const host = this.#hosts.get(id)
    this.#hosts.delete(id)
    this.#closeGate(id)
    await this.#stopHost(id, host)
    const listed = this.#listed.get(id)
    const had = await rename(target, previous).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false
        throw error
      },
    )
    try {
      await mkdir(this.#installed, { recursive: true })
      await rename(root, target)
      await this.#discover()
      const found = this.#found.find((p) => p.manifest.id === id)
      if (found?.dir !== target) throw new Error(this.#problems.find((p) => p.dir === target)?.reason ?? `${id} 装好后没有被找到`)
      this.#listed.set(id, found.manifest.version)
      await this.#start(id)
      // Absent while it waits for consent, is off or has no host code: then nothing of it runs that could fail.
      const status = await this.#hosts.get(id)?.settled(SETTLE_MS)
      if (status && status.state !== 'active')
        throw new Error(
          `新版本没有启动：${status.state === 'failed' ? status.reason : status.state === 'crashed' ? '进程意外退出' : '启动超时'}`,
        )
    } catch (error) {
      const started = this.#hosts.get(id)
      this.#hosts.delete(id)
      this.#closeGate(id)
      await this.#stopHost(id, started)
      if (listed === undefined) this.#listed.delete(id)
      else this.#listed.set(id, listed)
      await rm(target, { recursive: true, force: true })
      if (had) await rename(previous, target)
      await this.#discover()
      await this.#start()
      throw error
    }
  }

  /**
   * What the user reads before allowing installed plugin `id` to run, for the admin channel: everything it declares,
   * what it adds to what was allowed when it was allowed before, and the fixed notices. Text the plugin wrote comes
   * as plain single lines.
   */
  pending(id: string): PendingConsent {
    const found = this.#found.find((p) => p.manifest.id === id)
    const staged = this.#staged.get(id)
    // A staged version is asked about as a whole: what it changes, and what it declares beyond what was allowed.
    const asked = staged ? (this.#trust.needsConsent(staged.manifest) ?? { capabilities: [], host: false }) : this.#pending.get(id)
    if (!found || !asked) throw new KernelError('not-found', `插件 ${id} 没有等待确认`)
    const manifest = staged?.manifest ?? found.manifest
    // Credentials are kept by plugin id, so whatever plugin now has the id gets those saved before, such as a trial's key.
    const keys = this.credentialsInfo(id)
      .filter((c) => c.saved)
      .map((c) => plain(c.title, 64))
    return {
      plugin: { id, name: plain(manifest.name, 64), version: manifest.version },
      capabilities: shown(capabilityLines(manifest.capabilities ?? {})),
      ...(staged || this.#trust.known(id) || this.#bundled.has(id) ? { added: shown(asked.capabilities), addedHost: asked.host } : {}),
      ...(staged ? { update: { from: found.manifest.version, changes: staged.changes.map((c) => plain(c, 200)) } } : {}),
      notices: [
        ...(manifest.host ? ['代码插件以你的权限运行，不是沙箱'] : []),
        ...(manifest.capabilities?.ui ? ['插件界面在页面里运行，拥有与应用相同的全部权限，远程连接的每个浏览器也会运行它'] : []),
        ...(manifest.meta ? [`由 Agent 根据文档编写：${plain(manifest.meta.docs, 200)}`] : []),
        ...(keys.length ? [`允许后，插件会拿到已保存的凭据：${keys.join('、')}`] : []),
        ...(this.#listed.get(id) === manifest.version ? [] : ['未经目录审查']),
      ],
    }
  }

  /**
   * Records the user's consent to installed plugin `id` as its manifest is now, whatever the caller thinks it allows,
   * and starts it; a version staged for it is put in place of the installed one first. With `version`, the version the
   * user read about, a different one waiting is refused: it took that one's place after they were asked. Only the admin
   * channel calls this, after the user confirmed.
   */
  consent(id: string, version?: string): Promise<void> {
    return this.#serially(async () => {
      const found = this.#found.find((p) => p.manifest.id === id)
      const staged = this.#staged.get(id)
      const waiting = staged?.manifest ?? (this.#pending.has(id) ? found?.manifest : undefined)
      if (!found || !waiting) throw new KernelError('not-found', `插件 ${id} 没有等待确认`)
      if (version !== undefined && version !== waiting.version)
        throw new KernelError('conflict', `插件 ${id} 等待确认的已是 ${waiting.version} 版，请重新确认`)
      await this.#trust.grant(waiting)
      if (!staged) {
        await this.#discover()
        await this.#start()
        return
      }
      this.#staged.delete(id)
      try {
        // Allowed first, so the new version starts in the swap and comes back out should it not activate.
        await this.#swapIn(id, join(staged.work, id), join(staged.work, 'previous'))
      } catch (error) {
        // The version back in place is allowed what the user allowed it, not what the new one declared, and runs
        // again even where the new one declared less.
        await this.#trust.grant(found.manifest)
        await this.#discover()
        await this.#start()
        throw error
      } finally {
        await rm(staged.work, { recursive: true, force: true })
      }
      // No catalog listed it, whatever the swap recorded.
      this.#listed.delete(id)
    })
  }

  async remove(id: string): Promise<void> {
    const plugin = this.#found.find((p) => p.manifest.id === id)
    if (!plugin) throw new KernelError('not-found', `no plugin ${id}`)
    if (this.#isBuiltIn(plugin.dir)) throw new KernelError('refused', '内置插件无法卸载，可将其停用')
    // A plugin from a `--plugins` or PICREATION_PLUGIN_DIRS folder is a developer's source, which the app did not write.
    if (dirname(plugin.dir) !== this.#installed) throw new KernelError('refused', '开发文件夹中的插件无法卸载，可将其停用')
    await this.#serially(async () => {
      // Its process and programs stop first, so none of its files is in use while the folder is deleted (Windows refuses that).
      const host = this.#hosts.get(id)
      this.#hosts.delete(id)
      this.#closeGate(id)
      await this.#stopHost(id, host)
      await this.#unstage(id)
      this.#o.health?.forget(id)
      // The built-in plugin it replaced comes back, and uses the same environments.
      if (!this.#bundled.has(id)) await this.#o.envs.uninstalled(id)
      // Before the files go: should deleting fail, the plugin left behind waits for consent rather than keeping it.
      await this.#trust.revoke(id)
      this.#listed.delete(id)
      await rm(plugin.dir, { recursive: true, force: true })
      await this.#discover()
      await this.#start()
    })
  }
}
