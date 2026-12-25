/**
 * The plugins: where they are found, which are on, what the user set and saved for them, and the process each one with
 * host code runs in. The kernel's other parts reach those processes only through this.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import type { AgentSecrets } from '@picreation/agent'
import type { Invocation, Outcome } from '@picreation/core'
import {
  settingValueSchema,
  type CheckResult,
  type Cost,
  type DownloadInfo,
  type JobState,
  type JobStatus,
  type Json,
  type Kind,
  type Made,
  type Manifest,
  type ModelEntry,
  type Progress,
  type RequestDescription,
} from '@picreation/plugin-api'
import { statedAmount } from '@picreation/provider-kit'
import { explainIssues } from '@picreation/plugin-api/issues'
import { z } from 'zod'
import { nothing, type BackendCalls, type Backends, type DeclaredBackend, type PluginCredentials } from './backend'
import type { Components } from './components'
import type { Gpu } from './gpu/probe'
import type { Contributions } from './contributions'
import type { Downloads } from './downloads'
import { workUnderWay } from './downloadWork'
import type { StepRuns } from './editSteps'
import type { Logs } from './logs'
import type { ModelLibrary } from './modelLibrary'
import { plain } from './plain'
import { pluginApi, type Payer, type PluginApiServices, type PluginCaller } from './pluginApi'
import type { CatalogEntry, PluginCatalog } from './pluginCatalog'
import type { HostedPlugin } from './plugin-host/protocol'
import { INVOKE_TIMEOUT_MS, NoTarget, PluginHost, SETTLE_MS, type HostEvents, type InvokeOptions } from './pluginHost'
import { installPlugin, unpackPlugin } from './pluginInstall'
import type { ProviderHealth } from './providerHealth'
import type { RequestFolders } from './requestFolders'
import { READY_TIMEOUT_MS, type ProcessSupervisor } from './processes'
import type { PythonEnvs } from './pythonEnvs'
import { discoverPlugins, fileInside, type FoundPlugin, type PluginProblem } from './plugins'
import type { PrefsStore } from './prefs'
import { PluginGone } from './runs'
import { newer } from './runtimes'
import { shownSaid } from './said'
import { OWNER } from './auth'
import { KeychainNeeded, type SecretStore, type Secrets, type Vault } from './secrets'
import type { KeyVault } from './ssh/keys'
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
import type { Principal } from './shared/auth'
import { APP } from './shared/nodeTypes'
import type { PersonPlugin } from './shared/calls/worker'
import type { NetSettings } from './shared/models'
import { KernelError } from './shared/rpc'
import { costSchema } from './shared/steps'
import { MACHINE_KINDS } from './worker'

/** A host may answer several agents and a page at once. PluginHost restores only the pending command's context. */
const commandAgent = new AsyncLocalStorage<Principal['acting']>()

/** A plugin event's payload as JSON, at most: an event says where the plugin stands, and pictures belong in assets. */
const MAX_EVENT_BYTES = 256 * 1024
/** The least time between two of one plugin's events, so a plugin emitting in a loop cannot flood the pages: 20 a second. */
const EVENT_GAP_MS = 50
/** The most of one plugin's events, topics and payloads as JSON, that may wait for the gap at once. */
const MAX_WAITING_BYTES = 1024 * 1024
/** A topic names what an event is about, such as `job`, not one per item: that is what the payload is for. */
const MAX_TOPIC_LENGTH = 128
/** The most of a run's note that is kept: a card shows one line of it. */
const MAX_NOTE_LENGTH = 200

/** A local backend's check may first start its engine, which has READY_TIMEOUT_MS to come up, then check as usual. */
const CHECK_TIMEOUT_MS = READY_TIMEOUT_MS + INVOKE_TIMEOUT_MS
/**
 * A platform's plugin waits as long as a call does for the platform to answer (provider-kit's ANSWER_MS), so a key
 * check's call waits longer: a platform that does not answer then reads as not reached, 平台长时间没有回应, rather than
 * as a plugin that did not answer, which says nothing of the network.
 */
const KEY_CHECK_TIMEOUT_MS = 2 * INVOKE_TIMEOUT_MS
/** Where in the vault the built-in agent's namespaces are. */
const AGENT_SECRETS = 'picreation.agent.'
/** Where in the vault the kernel's SSH secrets are (`sshVault`). */
const SSH_SECRETS = 'picreation.ssh.'
/** The shortest secret whose last four characters are shown: of a shorter one, four would be too large a part. */
const HINT_MIN_LENGTH = 12
/**
 * The library methods that may switch the engine, which restarts it: its environment can download a runtime library the
 * first time, and the library's state shows how that goes. Download, cancel and refresh answer within the usual limit.
 */
const RESTARTS_ENGINE = new Set<LibraryMethod>(['use', 'remove'])

const JSON_VALUE = z.json()
const STATUS = z.enum(['running', 'completed', 'failed', 'unknown']) satisfies z.ZodType<JobStatus>

/** Values returned by a plugin cross a process boundary, so their TypeScript declarations cannot make them safe here. */
const COST = costSchema.passthrough()
/** A field a result can do without: one that is not what it should be is left out, as what was made is paid for. */
const spared = <T extends z.ZodType>(type: T) => type.optional().catch(undefined)
const OUTPUT = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('image'), file: z.string(), mime: z.string(), width: z.number().finite(), height: z.number().finite() })
    .passthrough(),
  z
    .object({
      kind: z.literal('video'),
      file: z.string(),
      mime: z.string(),
      width: z.number().finite(),
      height: z.number().finite(),
      duration: z.number().finite(),
      fps: z.number().finite(),
      poster: spared(z.string()),
    })
    .passthrough(),
  z.object({ kind: z.literal('audio'), file: z.string(), mime: z.string(), duration: z.number().finite() }).passthrough(),
])
const CHECK_RESULT = z
  .object({ ok: z.boolean(), reason: z.string().optional(), seconds: z.number().nonnegative().optional(), cost: COST.optional() })
  .passthrough()
const MADE = z
  .object({
    outputs: z.array(OUTPUT),
    seed: spared(z.int()),
    cost: spared(COST.extend({ amount: z.unknown().transform(statedAmount).pipe(z.number()) })),
    gpuSeconds: spared(z.number().nonnegative()),
    note: spared(z.string().trim()),
  })
  .passthrough()
const PROGRESS = z
  .object({
    fraction: z.number().min(0).max(1).optional(),
    phase: z.string().optional(),
    etaSeconds: z.number().nonnegative().optional(),
    preview: z.boolean().optional(),
  })
  .passthrough()

function invalidBackendReply(part: string): Error {
  return new Error(`引擎${part}返回的数据无效`)
}

function checkedCheckResult(value: unknown): CheckResult {
  const parsed = CHECK_RESULT.safeParse(value)
  if (!parsed.success) throw invalidBackendReply('检查')
  return parsed.data
}

function checkedMade(value: unknown, part: string): Made {
  const parsed = MADE.safeParse(value)
  if (!parsed.success) throw invalidBackendReply(part)
  return parsed.data
}

function checkedProgress(value: unknown): Progress | undefined {
  const parsed = PROGRESS.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

/** `value` as the JSON a job's state is kept as, which leaves out what JSON has no word for; undefined when it is none. */
function jobState(value: unknown): JobState | undefined {
  try {
    const text = JSON.stringify(value) as string | undefined
    return text === undefined ? undefined : (JSON.parse(text) as JobState)
  } catch {
    // A cycle, a BigInt or nesting too deep, as in `jsonBytes`: not JSON, which is the answer.
    return undefined
  }
}

/**
 * Whether plugin `plugin`'s credentials are a person's: it declares backends and each is turned on and has said it
 * runs at a cloud provider, or it declares none but a model site or an agent provider. Any other plugin's, one whose
 * backends are turned off or one not found yet included, may be an engine's address and login on the machine, which
 * on a server are the machine's: kept in the kernel's own vault and used for everyone's calls.
 */
export function personalCredentials(
  plugin: string,
  contributions: Pick<Contributions, 'list'>,
  backends: Pick<Backends, 'inCloud'>,
): boolean {
  const of = (kind: 'backends' | 'sites' | 'agentProviders') => contributions.list(kind).filter((e) => e.plugin === plugin)
  const declared = of('backends')
  return declared.length > 0 ? declared.every((b) => backends.inCloud(plugin, b.id)) : of('sites').length + of('agentProviders').length > 0
}

/** What a server's kernel takes from every plugin it finds, listed by the worker or not (`served`): kinds that run nothing. */
const SERVED_KINDS: readonly Kind[] = ['modelFamilies']

/**
 * What a worker reads of the plugins: besides what only a machine runs (`MACHINE_KINDS`), the engines it runs, the sites
 * it downloads from, and the families its model library tells files by. Without the families, a checkpoint's own VAE
 * tensors are all the library recognises in it, and it lists the checkpoint as a VAE.
 */
const WORKER_KINDS = [...MACHINE_KINDS, 'backends', 'sites', 'modelFamilies'] as const satisfies readonly Kind[]

/** Whether a worker needs the plugin `manifest` declares, so a machine's bundle carries it (`workerPlugins`). */
export const runsOnWorker = ({ contributes }: Manifest): boolean => WORKER_KINDS.some((kind) => !!contributes?.[kind]?.length)

/** Throws unless an archive's manifest is the catalog entry's plugin, at its version. */
function refuseUnlike(manifest: Manifest, entry: CatalogEntry): void {
  if (manifest.id !== entry.id || manifest.version !== entry.version)
    throw new KernelError('refused', `插件包是 ${manifest.id} ${manifest.version}，插件目录里列的是 ${entry.id} ${entry.version}，没有安装`)
}

/**
 * The files a page module's folder serves: scripts, styles, data, pictures and fonts. Not HTML, which would open as a
 * page of the app's own origin, nor anything a browser could take for it.
 */
const UI_FILES = new Set(['.js', '.mjs', '.css', '.json', '.svg', '.png', '.webp', '.woff2'])
/** The files an icon a manifest or a site rule names may be (plugin-api's `pluginImage`). */
const ICON_FILES = new Set(['.svg', '.png'])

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

export interface PluginManagerOptions {
  /** Plugins' own data goes under plugins/<id> here, and the plugins the user installs beside it. */
  dataDir: string
  /** The path the kernel is served under, which page modules' addresses start with; `/` when not given. */
  base?: string
  /** The plugins that come with the app: they can be turned off but not removed. */
  builtIn?: string
  /** Ids of plugins in `builtIn` that are not loaded at all, as the demo backend is outside tests. */
  withheld?: ReadonlySet<string>
  /** More folders of plugins, such as ones being developed. */
  pluginDirs?: string[]
  /** Installs plugins from a folder or an archive, not only from the plugin catalog (`--allow-unlisted-plugins`). */
  allowUnlisted?: boolean
  /**
   * Runs as a kernel on a server's worker (`KernelOptions.clientOf`): the plugins are the worker's, and this kernel runs
   * only those the worker lists for it (`served`), with the settings the owner gave them there, none before it has;
   * each process starts at its plugin's first call, not at once. None is installed, removed, updated, set or turned on
   * or off here: the owner does that on the worker.
   */
  served?: boolean
  /** The open project's folder, whose pictures go to plugins by path; null while none is open. */
  project(): string | null
  /** The folders whose names say whose they are, which no page reads in an engine's words (`HostEvents.ownFolders`). */
  ownFolders(): string[]
  /** Which plugins an agent wrote need repair, which their settings show. */
  health?: Pick<ProviderHealth, 'failing' | 'forget'>
  /** Where the kernel makes the folders of the calls it hands to plugins. */
  requests: Pick<RequestFolders, 'of' | 'root'>
  /** What plugins install and update from, and its block list. */
  catalog: Pick<PluginCatalog, 'entries' | 'entry' | 'blocked' | 'download' | 'generated'>
  /**
   * Where the kernel's own secrets are kept, the machine's credentials of plugins among them (`personalCredentials`),
   * and on a single-user kernel every plugin's credentials and the agent's logins.
   */
  vault: SecretStore
  /**
   * Each person's vault of their credentials and agent logins, by account, on a server's kernel; null for an account
   * that has none. Their keys then go to a plugin's process only with the calls made for them, never as its
   * `context.credentials`.
   */
  people?: (account: string) => Vault | null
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
  /** The open project's document as a plugin reads it. */
  read: PluginApiServices['read']
  /** The agent tool calls under way, whose commands a plugin sends as part of the call. */
  agentTools: PluginApiServices['agentTools']
  /** Puts a plugin's question to the person (`context.ask`). */
  ask: PluginApiServices['ask']
  /** The budget gate that what a plugin spends goes through (`context.spend`). */
  spend: PluginApiServices['spend']
  /** The plugins or where one stands changed. */
  changed(plugins: Plugins): void
  /** A plugin's event for its pages, checked and throttled. */
  event(event: PluginEvent): void
  /** An engine or an edit step told to stop for `reason` has not answered in time (`HostEvents.silent`). */
  silent(reason: unknown): void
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
  /** The kernel's own vault as a person's, the one every account of a single-user kernel has. */
  readonly #own: Vault = { read: () => this.#secrets, change: (change) => this.#save(change) }
  /** The accounts whose vault could not be read, with why, so each reason is logged once and not at every read. */
  readonly #unreadable = new Map<string | undefined, string>()
  readonly #gates = new Map<string, EventGate>()
  /** Built-in and installed plugins whose version the catalog blocks, with why, from the last look. */
  #blocked = new Map<string, string>()
  /** The manifests of the built-in plugins a newer catalog copy replaces, by id, from the last look. */
  #bundled = new Map<string, Manifest>()
  /** With `served`, the plugins the worker last listed for this kernel, by id; null until it has. */
  #served: Map<string, PersonPlugin> | null = null
  /** With `served`, what to start each process the plugins run with, by plugin id, until its first call does. */
  readonly #startable = new Map<string, { plugin: HostedPlugin; name: string }>()
  /** With `served`, the plugins whose process their first call is starting, settled once it has activated or failed to. */
  readonly #waking = new Map<string, Promise<unknown>>()
  constructor(options: PluginManagerOptions) {
    this.#o = options
    this.#installed = join(options.dataDir, 'installed-plugins')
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
      execute: (invocation) => {
        const acting = commandAgent.getStore()
        if (!acting) return execute(invocation)
        workUnderWay.getStore()?.signal.throwIfAborted()
        // The plugin's own turn must not survive even when the agent has no turn.
        const { turn: _pluginTurn, ...request } = invocation
        return execute({ ...request, ...acting })
      },
      read: options.read,
      spend: options.spend,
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
      restarting: (backend) => backends.restarting(backend),
      library: (backend, state) => backends.library(backend, state),
      status: () => options.changed(this.info()),
      silent: options.silent,
      heard: (reason) => {
        for (const host of this.#hosts.values()) host.heard(reason)
      },
      log: (source, level, message) => logs.add(source, level, message),
      ownFolders: options.ownFolders,
      shared: () => ({ models: { dir: library.dir, models: library.list() }, downloads: queue.list(), proxy: options.net().proxy }),
      api: async (plugin, method, args, call, during) => api.call({ ...this.#caller(plugin, call), ...during }, method, args),
      emit: (plugin, topic, payload) => this.#emit(plugin, topic, payload),
      // A crash too: the programs and transfers of a process that is gone are nobody's, and a restarted one starts its own.
      exited: (plugin) => {
        api.exited(plugin)
        void processes.stopOwner(plugin)
      },
    }
    /**
     * Runs `use` with backend `backend`'s plugin's process, once started if it waits for its first call (`served`); with
     * one already running, in the same tick, so the call is under way before whatever the caller does next.
     */
    const onHost = async <T>(backend: string, use: (host: PluginHost) => Promise<T>): Promise<T> => {
      const declared = this.#declared.find((d) => d.id === backend)
      const plugin = declared?.plugin
      const waking = plugin === undefined ? undefined : this.#wake(plugin)
      if (waking) await waking
      const host = plugin === undefined ? undefined : this.#hosts.get(plugin)
      if (!host) throw new PluginGone(`引擎「${declared?.name ?? backend}」的插件没有运行`)
      return use(host)
    }
    // The targets a backend's plugin registers for it in its process: `backend:<id>` and, with a library, `library:<id>`.
    this.#calls = {
      check: async (backend, request, credentials) =>
        checkedCheckResult(
          await onHost(backend, (host) =>
            host.invoke(`backend:${backend}`, 'check', [request, credentials], { timeoutMs: CHECK_TIMEOUT_MS }),
          ),
        ),
      query: async (backend, state, credentials) => {
        const answer = await onHost(backend, (host) => host.invoke(`backend:${backend}`, 'query', [state, credentials]))
        const result = STATUS.safeParse(answer)
        if (!result.success) throw invalidBackendReply('任务状态')
        return result.data
      },
      generate: async (backend, request, { credentials, signal, progress, submitted, state, paid }) => {
        const resuming = state !== undefined
        const [method, args] = resuming ? ['resume', [request, credentials, state]] : ['generate', [request, credentials]]
        let progressError: Error | undefined
        const made = await onHost(backend, (host) =>
          host.invoke(`backend:${backend}`, method, args, {
            // A run may take as long as it takes; the user sees its progress and can cancel it.
            timeoutMs: null,
            signal,
            cloud: !!paid,
            progress: (kind, value) => {
              if (kind === 'ended') return paid?.ended()
              if (kind === 'sending') {
                const cost = COST.safeParse(value)
                return paid?.sending(cost.success ? cost.data : undefined)
              }
              if (kind === 'submitted') {
                const state = jobState(value)
                if (state !== undefined) return submitted(state)
                progressError = invalidBackendReply('提交状态')
                return undefined
              }
              if (signal.aborted) return undefined
              const checked = checkedProgress(value)
              if (checked) progress(checked)
              else progressError = invalidBackendReply('进度')
              return undefined
            },
          }),
        )
        const result = checkedMade(made, resuming ? '恢复任务' : '生成结果')
        if (progressError) {
          // A bad progress event must not discard a finished picture the person already paid for.
          if (!result.outputs.length && !result.cost) throw progressError
          this.#o.logs.add('kernel', 'warn', `${backend} ${progressError.message}`)
        }
        // It is kept with the result, so it goes wherever the project does. One too long is no reason to lose the picture.
        return result.note ? { ...result, note: shownSaid(result.note, this.#o.ownFolders()).slice(0, MAX_NOTE_LENGTH) } : result
      },
      describe: async (backend, request) =>
        (await onHost(backend, (host) => host.invoke(`backend:${backend}`, 'describe', [request]))) as RequestDescription | null,
      edit: async (backend, request) =>
        (await onHost(backend, (host) => host.invoke(`backend:${backend}`, 'edit', [request]))) as { url: string },
      balance: async (backend, credentials) =>
        (await onHost(backend, (host) =>
          host.invoke(`backend:${backend}`, 'balance', [credentials], { timeoutMs: KEY_CHECK_TIMEOUT_MS }),
        )) as Cost | null,
      checkKey: async (backend, credentials) =>
        (await onHost(backend, (host) =>
          host.invoke(`backend:${backend}`, 'checkKey', [credentials], { timeoutMs: KEY_CHECK_TIMEOUT_MS }),
        )) as boolean,
      libraryCall: async (backend, method, args) => {
        await onHost(backend, (host) =>
          host.invoke(`library:${backend}`, method, args, RESTARTS_ENGINE.has(method) ? { timeoutMs: null } : {}),
        )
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
      return error instanceof KeychainNeeded ? error.message : '保存的插件凭据无法读取，需要重新填写'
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
    const set = this.#setOf(plugin)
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

  /** What the user set for plugin `plugin`: on a server's kernel, its owner on the worker (`served`). */
  #setOf(plugin: string): Record<string, unknown> | undefined {
    return this.#o.served ? this.#served?.get(plugin)?.settings : this.#o.prefs.value.plugins?.[plugin]
  }

  /** Whether plugin `id` is off: turned off here, or on a server's kernel, not listed by the worker (`served`). */
  #off(id: string): boolean {
    return this.#o.served ? !this.#served?.has(id) : !!this.#o.prefs.value.disabledPlugins?.includes(id)
  }

  /**
   * The vault that holds `account`'s secrets of `namespace`. On a server, a person's credentials and agent logins are
   * in their own, and a call that names no one has none, so it never reaches anyone's keys; the credentials of a plugin
   * that are not a person's (`personalCredentials`), such as a local engine's address, are the machine's, in the
   * kernel's own vault for everyone's calls. On a single-user kernel everything is the owner's, which a call naming no
   * one is, and no other account, which only a gateway in front of it could name, has any.
   */
  #vaultOf(account: string | undefined, namespace: string): Vault | null {
    const { people, contributions, backends } = this.#o
    if (!people) return account === undefined || account === OWNER ? this.#own : null
    if (!namespace.startsWith(AGENT_SECRETS) && !personalCredentials(namespace, contributions, backends)) return this.#own
    return account === undefined ? null : people(account)
  }

  /** What `account` saved under `namespace`; nothing for a namespace the vault does not hold as its own. */
  #saved(namespace: string, account: string | undefined): Record<string, string> {
    const vault = this.#vaultOf(account, namespace)
    const secrets = !vault ? {} : vault === this.#own ? this.#secrets : this.#personal(vault, account)
    return (Object.hasOwn(secrets, namespace) ? secrets[namespace] : undefined) ?? {}
  }

  /**
   * The secrets in `account`'s own vault. One that cannot be read, its key lost or open to others, counts as empty for
   * them alone, so it stops no one else's news or calls; it is logged once for each reason, and saving to it still fails
   * with why.
   */
  #personal(vault: Vault, account: string | undefined): Secrets {
    try {
      const secrets = vault.read()
      this.#unreadable.delete(account)
      return secrets
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      if (this.#unreadable.get(account) !== why) this.#o.logs.add('kernel', 'error', `could not read the vault of ${account}: ${why}`)
      this.#unreadable.set(account, why)
      return {}
    }
  }

  /** The credentials a plugin declares, with whether `account` saved each; a secret's value never leaves the kernel. */
  credentialsInfo(plugin: string, account: string | undefined): CredentialInfo[] {
    const saved = this.#saved(plugin, account)
    return this.#o.contributions
      .list('credentials')
      .filter((e) => e.plugin === plugin)
      .map(({ id: key, data: c }) => {
        const value = Object.hasOwn(saved, key) ? saved[key] : undefined
        return { plugin, key, ...c, saved: value !== undefined, ...(c.type !== 'secret' && value !== undefined ? { value } : {}) }
      })
  }

  /**
   * The last four characters of a secret `account` saved, so they can tell which key is saved without the key coming
   * back to a page; null when none is saved, or when it is so short that four characters would give much of it away.
   * Only a secret the plugin declares: the vault also holds the built-in agent's logins, which no page may read any
   * part of.
   */
  credentialHint(plugin: string, key: string, account: string): string | null {
    if (this.#o.contributions.get('credentials', plugin, key)?.data.type !== 'secret') return null
    const saved = this.#saved(plugin, account)
    const value = Object.hasOwn(saved, key) ? saved[key] : undefined
    return value !== undefined && value.length >= HINT_MIN_LENGTH ? value.slice(-4) : null
  }

  /** What a backend's plugin gets with every call made for `account`, and the first credential it needs that is missing. */
  credentialsOf(plugin: string, account: string | undefined): PluginCredentials {
    const fields = this.credentialsInfo(plugin, account)
    const missing = fields.find((c) => !c.saved && !c.optional)
    return { fields, values: { ...this.#saved(plugin, account) }, ...(missing ? { missing: missing.title } : {}) }
  }

  /**
   * What a plugin's process holds as `context.credentials`: what a call naming no one gets (`#vaultOf`), so on a server
   * the machine's and none of any person's.
   */
  #pushed(plugin: string): Record<string, string> {
    return { ...this.#saved(plugin, undefined) }
  }

  /** Every plugin found and where it stands, for the plugins section of settings. */
  info(): Plugins {
    return {
      plugins: this.#found.map((found): PluginInfo => {
        const { manifest, dir, entry, ui } = found
        const off = this.#off(manifest.id)
        const status = off ? undefined : this.#hosts.get(manifest.id)?.status()
        const errors = manifest.meta && this.#o.health?.failing(manifest.id, manifest.version)
        return {
          id: manifest.id,
          name: manifest.name,
          version: manifest.version,
          ...(manifest.license ? { license: manifest.license } : {}),
          ...(manifest.description ? { description: manifest.description } : {}),
          ...(manifest.author ? { author: manifest.author } : {}),
          ...(manifest.homepage ? { homepage: manifest.homepage } : {}),
          ...(manifest.repository ? { repository: manifest.repository } : {}),
          dir,
          builtIn: this.#isBuiltIn(dir),
          enabled: !off,
          state: this.#blocked.has(manifest.id)
            ? 'blocked'
            : off
              ? 'off'
              : !entry || this.#startable.has(manifest.id)
                ? 'idle'
                : (status?.state ?? 'starting'),
          ...(this.#blocked.has(manifest.id)
            ? { reason: this.#blocked.get(manifest.id) }
            : status?.state === 'failed'
              ? { reason: status.reason, ...(status.detail === undefined ? {} : { detail: status.detail }) }
              : status?.state === 'crashed'
                ? { restartIn: status.restartIn }
                : {}),
          ...(manifest.meta && errors ? { repair: { docs: manifest.meta.docs, errors } } : {}),
          settings: this.settingsOf(manifest.id),
          // The owner's, as the `plugins` channel carries them; each other person's page gets their own (`personal.ts`).
          credentials: this.credentialsInfo(manifest.id, OWNER),
          processes: this.#o.processes.list(manifest.id),
          // A module, once imported, is kept by its address, as are the files it imports by relative paths: the version
          // in the path makes a page import a new version afresh, those files included.
          ...(ui && this.#uiFolder(found)
            ? { ui: { entry: `${this.#o.base ?? '/'}plugins/${manifest.id}@${manifest.version}/ui/${encodeURIComponent(basename(ui))}` } }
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

  /**
   * Restarts the plugins that did not answer a cancel (`PluginHost.silent`), with their engines, as the person asks: every
   * one, as an edit step that does not end may only be waiting for its engine. Looked for as its turn comes, so a second
   * press restarts nothing the first did. Other people's runs in it end too, and say why.
   */
  restartSilent(): Promise<void> {
    return this.#serially(async () => {
      for (const [id, host] of [...this.#hosts]) if (host.silent) await this.#start(id, '引擎已重新启动，这次运行中断了')
    })
  }

  #serially<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#busy.then(work)
    // The next one waits for this one to settle, however it went; this one's caller hears how.
    this.#busy = Promise.allSettled([run])
    return run
  }

  async #discover(): Promise<void> {
    const { builtIn, withheld, pluginDirs, logs, contributions, catalog } = this.#o
    // A server's kernel is given the worker's folders (`served`), whose catalog copies of the built-ins the worker runs.
    const updated = this.#o.served ? [this.#installed, ...(pluginDirs ?? [])] : [this.#installed]
    const discovered = await discoverPlugins(
      [...(builtIn ? [builtIn] : []), this.#installed, ...(pluginDirs ?? [])],
      builtIn ? { bundled: builtIn, installed: updated } : undefined,
    )
    const { problems, shadowed, superseded } = discovered
    const plugins = discovered.plugins.filter(({ manifest, dir }) => !(withheld?.has(manifest.id) && this.#isBuiltIn(dir)))
    for (const { dir, reason, detail } of problems)
      logs.add('kernel', 'warn', `skipped plugin folder ${dir}: ${reason}${detail ? ` (${detail})` : ''}`)
    // The worker's own it removes itself.
    for (const copy of superseded) if (dirname(copy.dir) === this.#installed) await this.#dropSuperseded(copy)
    this.#bundled = new Map(shadowed.map((p) => [p.manifest.id, p.manifest]))
    // `--plugins` folders are the developer's own, which the catalog's block list does not reach.
    this.#blocked = new Map(
      plugins.flatMap(({ manifest, dir }) => {
        const reason = this.#isBuiltIn(dir) || dirname(dir) === this.#installed ? catalog.blocked(manifest.id, manifest.version) : undefined
        return reason ? [[manifest.id, plain(reason, 200)] as const] : []
      }),
    )
    // A blocked plugin declares nothing that runs, as if it were off.
    const left = contributions.rebuild(
      plugins.map(({ manifest, dir }) => ({
        manifest,
        dir,
        builtIn: this.#isBuiltIn(dir),
        enabled: !this.#off(manifest.id) && !this.#blocked.has(manifest.id),
        // A server's kernel runs none of the plugins the worker keeps to itself (`served`), but names the families of the
        // server's models they declare.
        ...(this.#o.served && !this.#blocked.has(manifest.id) ? { alwaysOn: SERVED_KINDS } : {}),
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
   * Deletes a catalog copy of a built-in plugin that the app now bundles at its version or a higher one: the bundled one
   * runs. Its environments stay, since the bundled one uses them. One that cannot be deleted now is ignored until the next look.
   */
  async #dropSuperseded({ manifest, dir }: FoundPlugin): Promise<void> {
    try {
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

  /** Starts what is on and stops what is not; `restart` is stopped first, its calls under way ending with `reason`. */
  async #start(restart?: string, reason?: string): Promise<void> {
    const { dataDir, backends, contributions } = this.#o
    const recipeFields = contributions.list('recipeFields', { enabled: true })
    this.#declared = contributions.list('backends', { enabled: true }).map(({ id, data, plugin, version }) => ({
      id,
      name: data.name,
      plugin,
      version,
      recipeFields: recipeFields.filter((f) => f.plugin === plugin).map((f) => f.id),
      ...(this.#found.some((p) => p.manifest.id === plugin && p.manifest.meta) ? { generated: true } : {}),
    }))
    const wanted = new Map(
      this.#found.flatMap(({ manifest, entry, dir }) =>
        entry && !this.#off(manifest.id) && !this.#blocked.has(manifest.id)
          ? [[manifest.id, { entry, dir, name: manifest.name }] as const]
          : [],
      ),
    )
    await Promise.all(
      [...this.#hosts].flatMap(([id, host]) => {
        if (wanted.has(id) && id !== restart) return []
        this.#hosts.delete(id)
        this.#closeGate(id)
        // One restarted starts again below: its backends read as starting while its old process stops, not as gone.
        return [this.#stopHost(id, host, wanted.has(id), reason)]
      }),
    )
    for (const id of this.#startable.keys()) if (!wanted.has(id) || id === restart) this.#startable.delete(id)
    const starting = [...wanted].filter(([id]) => !this.#hosts.has(id) && !this.#startable.has(id))
    await Promise.all(starting.map(([id]) => mkdir(join(dataDir, 'plugins', id), { recursive: true })))
    if (this.#stopped) return
    for (const [id, { entry, name }] of starting) {
      const plugin = {
        id,
        entry,
        dataDir: join(dataDir, 'plugins', id),
        settings: this.#setOf(id) ?? {},
        credentials: this.#pushed(id),
        backends: this.#declared.filter((b) => b.plugin === id).map((b) => ({ id: b.id, name: b.name })),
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
      }
      // A server runs a kernel for each project open, and most of its people use few of the plugins.
      if (this.#o.served) this.#startable.set(id, { plugin, name })
      else {
        // Turned on again or restarted, it has not reported its backends since this process started.
        for (const backend of plugin.backends) backends.restarting(backend.id)
        this.#hosts.set(id, new PluginHost(plugin, name, this.#events))
      }
    }
    // The backends of a plugin with no code to run never report, and the app would wait for them for ever.
    for (const { id, plugin } of this.#declared) if (!wanted.has(plugin)) backends.catalog(id, nothing('插件没有可运行的代码'))
    backends.attach(this.#declared, this.#calls)
    this.#o.changed(this.info())
  }

  /**
   * Stops a plugin's process, then what still runs for it, and resolves once all of it has exited. Its backends read
   * as starting meanwhile if it `restarts`.
   */
  async #stopHost(id: string, host: PluginHost | undefined, restarts = false, reason?: string): Promise<void> {
    await host?.stop(reason, restarts)
    await this.#o.processes.stopOwner(id)
  }

  /**
   * Who a call from `plugin`'s process comes from, as the kernel knows the plugin, never as the process says, and in
   * the turn of the kernel's call `call` it was made in, if any.
   */
  #caller(plugin: string, call?: number): PluginCaller {
    if (!this.#found.some((p) => p.manifest.id === plugin)) throw new KernelError('not-found', `no plugin ${plugin}`)
    return {
      id: plugin,
      actor: `plugin:${plugin}`,
      ...(call === undefined ? {} : { turn: `plugin:${plugin}:${call}` }),
    }
  }

  /**
   * The folder of a plugin's page module while the page may load it: the plugin is on, is not struck or blocked and
   * declares `ui`.
   */
  #uiFolder({ manifest, ui }: FoundPlugin): string | undefined {
    if (!ui || this.#blocked.has(manifest.id)) return undefined
    if (this.#off(manifest.id)) return undefined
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
   * The icon file of plugin `id` at `path` in its folder, for `/plugins/<id>[@<tag>]/icons/<path>`, or null: an SVG or
   * PNG inside the folder once links are followed, of a plugin turned on and not blocked. Any such file of the plugin's
   * is served, not only those it names, as the plugin runs with the app's rights and its page module could show it anyway.
   */
  async pluginIcon(id: string, path: string): Promise<string | null> {
    const found = this.#found.find((p) => p.manifest.id === id)
    if (!found || this.#blocked.has(id) || this.#off(id)) return null
    const file = await fileInside(found.dir, path)
    return file && ICON_FILES.has(extname(file)) ? file : null
  }

  /**
   * The actor plugin `plugin`'s page components edit the document as, while the page may load its module.
   */
  pageActor(plugin: string): `plugin:${string}` {
    const found = this.#found.find((p) => p.manifest.id === plugin)
    if (!found) throw new KernelError('not-found', `没有插件 ${plugin}`)
    const { name } = found.manifest
    if (!this.#uiFolder(found)) throw new KernelError('refused', `插件「${name}」的界面不可用：重新启用插件`)
    return this.#caller(plugin).actor
  }

  /** The name the plugin's manifest gives it, for the user; its id when it is not found. */
  name(plugin: string): string {
    return this.#found.find((p) => p.manifest.id === plugin)?.manifest.name ?? plugin
  }

  /** Whether plugin `plugin`'s process is up and activated, so the targets it registered can be called. */
  running(plugin: string): boolean {
    // One not started yet starts at its first call (`served`).
    return this.#hosts.get(plugin)?.status().state === 'active' || this.#startable.has(plugin)
  }

  /** Resolves once plugin `plugin`'s process has activated or failed to, or has exited, at most SETTLE_MS; at once when none is starting. */
  async settled(plugin: string): Promise<void> {
    await this.#hosts.get(plugin)?.settled(SETTLE_MS)
  }

  /** Calls `method` of a target that plugin `plugin` registered in its process, such as `plan` of `editStep:inpaint`. */
  async invoke(plugin: string, target: string, method: string, args: unknown[], options?: InvokeOptions): Promise<unknown> {
    const waking = this.#wake(plugin)
    if (waking) await waking
    const host = this.#hosts.get(plugin)
    if (!host) throw new Error(`插件 ${plugin} 没有在运行`)
    return host.invoke(target, method, args, options)
  }

  /**
   * Starts plugin `plugin`'s process if it waits for its first call (`served`), resolving once it has activated or failed
   * to, for every call that comes while it does; undefined when there was none to start or starting, so that a call to a
   * running plugin is sent in the same tick, before whatever the caller does next reaches the plugin.
   */
  #wake(plugin: string): Promise<unknown> | undefined {
    const starting = this.#waking.get(plugin)
    if (starting) return starting
    const waiting = this.#startable.get(plugin)
    if (!waiting || this.#stopped) return undefined
    this.#startable.delete(plugin)
    const host = new PluginHost(waiting.plugin, waiting.name, this.#events)
    this.#hosts.set(plugin, host)
    this.#o.changed(this.info())
    // A call sent before the plugin registered its targets would find none.
    const settled = host.settled(SETTLE_MS).finally(() => this.#waking.delete(plugin))
    this.#waking.set(plugin, settled)
    return settled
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
   * The plugins' own folders and the folders of their calls, which models may not go into, with why, as the user is told.
   */
  guarded(): { path: string; why: string }[] {
    return [
      ...this.#found.map((p) => ({ path: p.dir, why: `插件「${p.manifest.name}」的文件夹` })),
      // The whole root, as it also holds what the calls of a plugin removed since left.
      { path: this.#o.requests.root, why: '插件调用的文件夹' },
    ]
  }

  /** The model library changed. */
  models(dir: string, models: ModelEntry[]): void {
    for (const host of this.#hosts.values()) host.event('models', { dir, models })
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
   * A page's command edits as the plugin; an agent's edits in its own turn. In either case `payer` pays for what
   * the plugin spends and its questions go to the person `account`.
   */
  async runCommand(
    entry: Contribution<'commands'>,
    args: unknown,
    payer: Payer | undefined,
    account: string,
    acting?: Principal['acting'],
  ): Promise<unknown> {
    const name = this.#found.find((p) => p.manifest.id === entry.plugin)?.manifest.name ?? entry.plugin
    if (!entry.enabled) throw new KernelError('refused', `插件「${name}」已停用`)
    const waking = this.#wake(entry.plugin)
    if (waking) await waking
    const host = this.#hosts.get(entry.plugin)
    if (!host) throw new KernelError('unavailable', `插件「${name}」没有在运行`)
    try {
      const signal = acting && workUnderWay.getStore()?.signal
      const options = { ...(payer && { spend: payer }), account, ...(signal && { signal }) }
      const run = () => host.invoke(`command:${entry.id}`, 'run', [args], options)
      return await (acting ? commandAgent.run(acting, run) : run())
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
    if (this.#off(plugin)) throw new KernelError('refused', `插件「${name}」已停用`)
    if (this.#blocked.has(plugin)) throw new KernelError('refused', `插件「${name}」已被封禁：${this.#blocked.get(plugin)}`)
    const waking = this.#wake(plugin)
    if (waking) await waking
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
    this.#ownersOnly()
    const setting = this.#o.contributions.get('settings', plugin, key)?.data
    if (!setting) throw new KernelError('not-found', `no setting ${key} in ${plugin}`)
    // Checked under its key, so that the refusal names the setting by its title.
    const read = z.strictObject({ [key]: settingValueSchema(setting) }).safeParse({ [key]: value })
    if (!read.success) throw new KernelError('invalid', explainIssues(read.error, { [key]: setting.title }))
    const { prefs } = this.#o
    const values = { ...prefs.value.plugins?.[plugin], [key]: value }
    await prefs.update({ plugins: { ...prefs.value.plugins, [plugin]: values } })
    this.#hosts.get(plugin)?.settings(values)
    // The pages show a plugin's settings from its info, so they hear of the new value as they do of a saved credential.
    this.#o.changed(this.info())
  }

  /** The vault to save `account`'s secrets of `namespace` in; refused where they have none. */
  #savingTo(account: string, namespace: string): Vault {
    const vault = this.#vaultOf(account, namespace)
    if (!vault) throw new KernelError('unavailable', '这台服务器没有保存个人密钥的位置')
    return vault
  }

  async saveCredential(plugin: string, key: string, value: string, account: string): Promise<void> {
    const declared = this.#o.contributions.get('credentials', plugin, key)?.data
    if (!declared) throw new KernelError('not-found', `no credential ${key} in ${plugin}`)
    if (declared.type === 'choice' && value.trim() && !declared.options.some((o) => o.value === value.trim()))
      throw new KernelError('invalid', `「${declared.title}」没有「${value}」这一项`)
    const vault = this.#savingTo(account, plugin)
    await vault.change((secrets) => {
      const { [key]: _replaced, ...others } = secrets[plugin] ?? {}
      return { ...secrets, [plugin]: value.trim() ? { ...others, [key]: value.trim() } : others }
    })
    // Only the kernel's own vault is pushed (`#pushed`); a person's keys go only with their calls. The save is answered
    // once the plugin has taken them up, so an engine's address is answered once the engine there was asked about it.
    // That may start an engine first, as ComfyUI does the one it installed once its address is cleared, so it gets a
    // check's time.
    const taken = vault === this.#own ? this.#hosts.get(plugin)?.credentials(this.#pushed(plugin), CHECK_TIMEOUT_MS) : undefined
    this.#o.changed(this.info())
    this.#o.backends.refresh()
    await taken
  }

  /**
   * The built-in agent's part of `account`'s vault, over the same copy and saves as their credentials. Its namespaces
   * have three parts (`picreation.agent.*`) and a plugin id two, so no plugin is ever handed one of them.
   */
  agentSecrets(account: string): AgentSecrets {
    const own = (namespace: string) => {
      if (!namespace.startsWith(AGENT_SECRETS)) throw new Error(`the agent keeps no secrets under ${namespace}`)
      return namespace
    }
    return {
      get: async (namespace) => ({ ...this.#saved(own(namespace), account) }),
      set: async (namespace, entries) => {
        const key = own(namespace)
        await this.#savingTo(account, key).change((secrets) => ({ ...secrets, [key]: entries }))
      },
    }
  }

  /**
   * Part `part` of the kernel's SSH secrets in the vault, over the same copy and saves as the plugins' credentials:
   * the app's key or the workers' tokens. Its namespaces have three parts (`picreation.ssh.*`), as the agent's do, so no
   * plugin is ever handed one of them.
   */
  sshVault(part: 'key' | 'tokens'): KeyVault {
    const key = `${SSH_SECRETS}${part}`
    return {
      get: async () => ({ ...this.#secrets[key] }),
      set: async (entries) => {
        await this.#save((secrets) => ({ ...secrets, [key]: entries }))
      },
    }
  }

  /**
   * The plugins a worker runs, by id and folder: those turned on that contribute anything a worker reads
   * (`runsOnWorker`). The others are this computer's: its pages, its agent, its exports.
   */
  workerPlugins(): { id: string; dir: string }[] {
    const off = new Set(this.#o.prefs.value.disabledPlugins)
    return this.#found
      .filter(({ manifest }) => !off.has(manifest.id) && !this.#blocked.has(manifest.id) && runsOnWorker(manifest))
      .map(({ manifest, dir }) => ({ id: manifest.id, dir }))
  }

  /** Refuses, on a server's kernel (`served`), what only the server's owner does to its plugins, on its worker. */
  #ownersOnly(): void {
    if (this.#o.served) throw new KernelError('unavailable', '服务器的插件由所有者管理')
  }

  /**
   * On a server's kernel (`served`), takes the plugins the worker lists for it now (`personPlugins`): runs those, with
   * the owner's settings, and lists the backends of each not started yet as the worker last heard them, until its own
   * process reports. Answers true when the worker lists a plugin, or a version of one, other than the one found here
   * when it last listed them: its folder changed under this kernel, which runs it only once it starts again.
   */
  async served(list: PersonPlugin[]): Promise<boolean> {
    const before = this.#served
    const versions = new Map(this.#found.map((p) => [p.manifest.id, p.manifest.version]))
    this.#served = new Map(list.map((p) => [p.id, p]))
    if (before?.size !== list.length || !list.every((p) => before.get(p.id)?.version === p.version)) await this.load()
    for (const { id, settings, catalogs } of list) {
      const host = this.#hosts.get(id)
      if (host) {
        host.settings(settings)
        continue
      }
      const waiting = this.#startable.get(id)
      if (waiting) waiting.plugin.settings = settings
      for (const { backend, catalog } of catalogs) this.#o.backends.catalog(backend, catalog)
    }
    return before !== null && list.some((p) => versions.get(p.id) !== p.version)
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
    this.#ownersOnly()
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
   * listed; returns its name. It runs at once unless the user turned it off.
   */
  async install(source: string, { written = false }: { written?: boolean } = {}): Promise<string> {
    this.#ownersOnly()
    if (!this.#o.allowUnlisted && !written) throw new KernelError('refused', '只能从插件目录安装；开发者可用 --allow-unlisted-plugins 启动')
    const manifest = await installPlugin(source, this.#installed, this.#builtInIds(), { models: this.#o.library.dir })
    // A new version of an installed plugin replaced the files its process runs.
    await this.load(manifest.id)
    return manifest.name
  }

  /** Installed plugin `id` when an agent wrote it: its folder and version. */
  generated(id: string): { dir: string; version: string } | undefined {
    const found = this.#found.find((p) => p.manifest.id === id)
    if (!found?.manifest.meta || dirname(found.dir) !== this.#installed) return undefined
    return { dir: found.dir, version: found.manifest.version }
  }

  /**
   * Puts the plugin folder the kernel wrote at `source`, a new version of an installed plugin an agent wrote, in place of
   * that one and starts it; the version it replaces comes back should the new one not start. Returns its name.
   */
  async replaceGenerated(source: string): Promise<string> {
    this.#ownersOnly()
    await mkdir(join(this.#o.dataDir, 'plugin-staging'), { recursive: true })
    const work = await mkdtemp(join(this.#o.dataDir, 'plugin-staging', 'update-'))
    try {
      const manifest = await installPlugin(source, work, new Set(), { models: this.#o.library.dir })
      if (!this.generated(manifest.id)) throw new KernelError('not-found', `没有由 Agent 编写的已安装插件 ${manifest.id}`)
      await this.#serially(() => this.#swapIn(manifest.id, join(work, manifest.id), join(work, 'previous')))
      return manifest.name
    } finally {
      await rm(work, { recursive: true, force: true })
    }
  }

  /**
   * The ids of the plugins the app comes with, those it withholds, as the demo backend outside tests, too: another
   * plugin by one of them would be taken for the app's own, or deleted as a copy of it the app has superseded.
   */
  #builtInIds(): Set<string> {
    return new Set([
      ...this.#found.filter((p) => this.#isBuiltIn(p.dir)).map((p) => p.manifest.id),
      ...this.#bundled.keys(),
      ...(this.#o.withheld ?? []),
    ])
  }

  /** What the catalog offers, each plugin against the copy found here; never a plugin the app withholds. */
  catalog(): PluginCatalogInfo {
    const { catalog, withheld } = this.#o
    const generated = catalog.generated()
    return {
      plugins: catalog.entries().flatMap((entry): CatalogPlugin[] => {
        if (withheld?.has(entry.id)) return []
        const found = this.#found.find((p) => p.manifest.id === entry.id)
        const blocked = catalog.blocked(entry.id, entry.version)
        const installed = found?.manifest.version
        // A `--plugins` copy is the developer's own, which `updatePlugin` leaves alone.
        const updatable = found !== undefined && (this.#isBuiltIn(found.dir) || dirname(found.dir) === this.#installed)
        const plugin: CatalogPlugin = {
          id: entry.id,
          name: plain(entry.name, 64),
          version: entry.version,
          ...(entry.license ? { license: entry.license } : {}),
          ...(entry.description ? { description: plain(entry.description, 200) } : {}),
          size: entry.size,
          ...(installed ? { installed } : {}),
          update: updatable && !blocked && newer(entry.version, found.manifest.version),
          ...(blocked ? { blocked: plain(blocked, 200) } : {}),
        }
        return [plugin]
      }),
      ...(generated ? { generated } : {}),
    }
  }

  /** Installs plugin `id` from the catalog; returns its name. It runs at once unless the user turned it off. */
  installFromCatalog(id: string): Promise<string> {
    const found = this.#found.find((p) => p.manifest.id === id)
    if (found) return Promise.reject(new KernelError('conflict', `已经装有「${found.manifest.name}」`))
    if (this.#builtInIds().has(id)) {
      const name = plain(this.#o.catalog.entry(id)?.name ?? id, 64)
      return Promise.reject(new KernelError('refused', `「${name}」和应用自带的插件同名，不能另外安装`))
    }
    return this.#fromCatalog(id)
  }

  /**
   * Updates installed or built-in plugin `id` to the catalog's newer version; returns its name.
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
   * id and version of its manifest. Returns its name.
   */
  async #fromCatalog(id: string): Promise<string> {
    this.#ownersOnly()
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
    // Its files are in use while it runs, and Windows refuses to move them. A copy starts next, the new one or the old.
    const host = this.#hosts.get(id)
    this.#hosts.delete(id)
    this.#closeGate(id)
    await this.#stopHost(id, host, true)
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
      await this.#start(id)
      // Absent while it is off or has no host code: then nothing of it runs that could fail.
      const status = await this.#hosts.get(id)?.settled(SETTLE_MS)
      if (status && status.state !== 'active')
        throw new KernelError(
          'unavailable',
          `新版本没有启动：${status.state === 'failed' ? status.reason : status.state === 'crashed' ? '进程意外退出' : '启动超时'}`,
          status.state === 'failed' ? { detail: status.detail } : {},
        )
    } catch (error) {
      const started = this.#hosts.get(id)
      this.#hosts.delete(id)
      this.#closeGate(id)
      await this.#stopHost(id, started)
      await rm(target, { recursive: true, force: true })
      if (had) await rename(previous, target)
      await this.#discover()
      await this.#start()
      throw error
    }
  }

  async remove(id: string): Promise<void> {
    this.#ownersOnly()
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
      this.#o.health?.forget(id)
      // The built-in plugin it replaced comes back, and uses the same environments.
      if (!this.#bundled.has(id)) await this.#o.envs.uninstalled(id)
      await rm(plugin.dir, { recursive: true, force: true })
      await this.#discover()
      await this.#start()
    })
  }
}
