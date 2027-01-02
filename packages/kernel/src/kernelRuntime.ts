import type { ModelEntry } from '@picreation/plugin-api'
import { mkdir, readdir, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { APP_MANIFEST } from './appManifest'
import { randomBytes } from 'node:crypto'
import { OWNER, Principals } from './auth'
import { Backends } from './backend'
import { Components } from './components'
import { Contributions } from './contributions'
import { envProxy } from './download'
import { Downloads } from './downloads'
import { FORMAT } from './formats'
import { GpuArbiter } from './gpu/arbiter'
import { GpuMonitor } from './gpu/monitor'
import { Gpu, probeProcesses } from './gpu/probe'
import { Logs } from './logs'
import { ModelLibrary } from './modelLibrary'
import { RuleFiles } from './net/rules'
import { Net } from './net/service'
import { RunHistory } from './performance'
import { GatewayPersons, PrefsPersons } from './person'
import { CATALOG_URL, PluginCatalog } from './pluginCatalog'
import { PluginManager } from './pluginManager'
import { ProcessSupervisor } from './processes'
import { PrefsStore } from './prefs'
import { ProviderHealth } from './providerHealth'
import { PythonEnvs } from './pythonEnvs'
import { RequestFolders } from './requestFolders'
import { applyNet } from './routes/downloads'
import { thisMachine } from './runtimes'
import { shownWith } from './said'
import { evaluationLogin, keyFile, keychainVault, peopleVaults, vaultWithoutKeychain, type Vault } from './secrets'
import { siteReader } from './sites/reader'
import { SiteRegistry } from './sites/registry'
import { SiteUpdates } from './sites/updates'
import type { BackendInfo, Channel, Events } from './shared/api'
import type { DownloadsState, NetSettings } from './shared/models'
import { DEFAULT_NET, renamedDefault } from './shared/prefs'
import type { uprightCopies } from './upright'
import type { workerNaming } from './worker'
import { messageOf } from './shared/reason'
import { recordInstall, Workspace, type PersonPatch } from './workspace'
import type { Kernel, KernelOptions } from './kernel'
import type { ProjectPluginApi } from './pluginApi'

/** Runtime services shared by a project and a worker, before either opens its own storage. */
interface RuntimeHost {
  backendChanged(info: BackendInfo): void
  pluginsChanged(info: Events['plugins']): void
  silent(reason: unknown): void
  /** A project's worker manages these resources instead. */
  restricted?: string
  project?: {
    dir(): string | null
    api: ProjectPluginApi
    upright: ReturnType<typeof uprightCopies>
    contributed(): void
    ffmpegReady(): void
    downloads(): DownloadsState['downloads']
    downloadAsked(id: string, queued: boolean): void
  }
  worker?: {
    naming: ReturnType<typeof workerNaming>
    activity(): void
    gpuChanged(): void
    changed(): void
  }
}

/** How often, in ms, the kernel asks whether the runtimes it downloaded have newer versions. */
const COMPONENT_CHECK_MS = 6 * 60 * 60 * 1000
/** The built-in plugin that brings the demo backend tests make pictures with. */
const FAKE_PLUGIN = 'picreation.fake-backend'
/**
 * Each person's vault on a server, by account. `OWNER` there is no one's account, only an in-process caller's, and gets
 * none, as everyone does on a server given no folder of people.
 */
function peopleOf(people: string | undefined): (account: string) => Vault | null {
  if (people === undefined) return () => null
  const vaults = peopleVaults(people)
  return (account) => (account === OWNER ? null : vaults(account))
}
export async function createRuntime(options: KernelOptions, host: RuntimeHost) {
  const { project, worker, restricted } = host
  const { dataDir, version, base = '/', diskFloor = 0 } = options
  const vault = (name: string) => {
    const file = join(dataDir, `${name}.bin`)
    const sealed = join(dataDir, `${name}.keychain`)
    return options.keychain
      ? keychainVault(sealed, options.keychain, file)
      : vaultWithoutKeychain(file, sealed, options.vaultKey === undefined ? undefined : keyFile(options.vaultKey))
  }
  const evaluation =
    options.evaluationOAuth === undefined ? undefined : await evaluationLogin(options.evaluationOAuth, vault('evaluation-oauth'))
  const temp = join(dataDir, 'temp')
  // A worker opens no project, so it never makes this folder.
  const workspace = new Workspace(options.projectsDir ?? join(dataDir, 'projects'), join(dataDir, 'prefs.json'))
  const prefs = new PrefsStore(workspace)
  const gateway = project && options.gateway
  const persons = gateway ? new GatewayPersons(new PrefsPersons(prefs), gateway) : new PrefsPersons(prefs)
  const listeners = new Map<Channel, Set<(payload: never) => void>>()
  const emit = <C extends Channel>(channel: C, payload: Events[C]) => {
    for (const listener of listeners.get(channel) ?? []) (listener as (payload: Events[C]) => void)(payload)
  }
  const on: Kernel['on'] = (channel, listener) => {
    const set = listeners.get(channel) ?? new Set()
    listeners.set(channel, set)
    set.add(listener)
    return () => set.delete(listener)
  }
  // A worker's outputs outlive a restart, as its client may fetch them later, and sit on the data folder's disk.
  const requests = await RequestFolders.create(worker ? join(dataDir, 'requests') : undefined)
  /**
   * The folders whose names say whose they are: the computer's owner's, its data and temp, and once the library and the
   * plugins are there, theirs.
   */
  let ownFolders = () => [homedir(), dataDir, tmpdir()]
  /** An engine's words as the log keeps them and a worker tells them to its clients and its owner. */
  const shown = shownWith(() => ownFolders())
  const logs = new Logs((batch) => emit('log', batch), {
    file: join(dataDir, 'logs', 'kernel.log'),
    shown,
    consoleKept: !!worker,
  })
  const mirrorRules = new RuleFiles((problem) => logs.add('kernel', 'warn', `left out a mirror rule: ${problem}`))
  const sites = new SiteRegistry((problem) => logs.add('kernel', 'warn', `left out a model site: ${problem}`))
  const contributions = new Contributions(APP_MANIFEST, (state) => {
    emit('contributions', state)
    library.declarationsChanged()
    // A worker reports file facts, not recommendations that its clients would mistake for file facts.
    if (!worker) {
      const families = contributions.list('modelFamilies', { enabled: true })
      backends.modelFamilies(
        families.map(({ id, data }) => ({ id, ...data })),
        contributions.list('modelSheets', { enabled: true }),
      )
    }
    mirrorRules.read(contributions)
    network.rulesChanged()
    sites.read(contributions)
    project?.contributed()
    // The server's environments are built on its worker.
    if (compute)
      compute.envs
        .read(contributions)
        .catch((error: unknown) =>
          logs.add('kernel', 'error', `could not read the Python environments: ${error instanceof Error ? error.message : String(error)}`),
        )
  })
  // Backends, the library and the queue tell the plugins of changes, and the plugins are built from them, so these
  // closures reach `plugins`, which is built before any of them is called.
  const health = new ProviderHealth(() => emit('plugins', plugins.info()))
  const runHistory: RunHistory | undefined =
    worker || gateway || restricted || options.principalHeader
      ? undefined
      : new RunHistory({
          file: join(dataDir, 'performance.json'),
          monitor: () => compute!.gpuMonitor,
          // A new timing changes neither the catalog nor which plugins can run.
          changed: () => emit('backend', backends.info(OWNER, true)),
          warn: (message) => logs.add('kernel', 'warn', message),
        })
  const backends = new Backends(
    (plugin, account) => plugins.credentialsOf(plugin, account),
    (info) => {
      host.backendChanged(info)
      renameModelChoices()
    },
    requests,
    health,
    (backend) => prefs.value.engineUpdates?.[backend] ?? 'notify',
    // On a server a call that names no one is no one's, and signs in with no one's keys.
    options.principalHeader ? null : OWNER,
    (plugin, message) => logs.add(plugin, 'warn', message),
    worker?.naming,
    // A worker may run where sharp does not load, and its clients hand it pictures that are upright.
    project?.upright,
    shown,
    runHistory,
  )
  /**
   * Each person's default model for new pictures follows its id as the backends' choices of where models run do
   * (`Backends.current`), or is dropped on a server's kernel when it holds a path (`renamedDefault`), once every backend
   * has reported, as one still starting may offer it.
   * Stars, usage and paid tool choices follow only a platform's own model when it gains an identity.
   */
  const renameModelChoices = () => {
    const server = !!options.principalHeader && !backends.starting()
    const cloud = (id: string) => backends.cloudIdentity(id)
    library.renameCloudModels(cloud)
    for (const account of persons.accounts()) {
      const { settings, favourites, preferences } = persons.get(account)
      const patch: PersonPatch = {}
      const chosen = settings?.model
      const model = chosen && renamedDefault(chosen, (kind, id) => backends.current(kind, id), server)
      if (model !== undefined && model !== chosen) patch.settings = { model }
      if (favourites?.length) {
        const rename: [string, string][] = []
        for (const id of favourites) {
          const current = cloud(id)
          if (current !== id) rename.push([id, current])
        }
        if (rename.length) patch.favourites = { rename }
      }
      if (preferences?.taskModels) {
        const changed = Object.entries(preferences.taskModels).flatMap(([task, place]) => {
          const model = backends.cloudIdentity(place.model, place.on)
          return model === place.model ? [] : [[task, { ...place, model }] as const]
        })
        if (changed.length) patch.preferences = { taskModels: Object.fromEntries(changed) }
      }
      if (!patch.settings && !patch.favourites && !patch.preferences) continue
      persons
        .patch(account, patch)
        .catch((error: unknown) => logs.add('kernel', 'warn', `could not save the updated model ids: ${String(error)}`))
    }
  }
  const net = (): NetSettings => prefs.value.net ?? DEFAULT_NET
  // A worker with no proxy set goes through its machine's, which its start took from the login environment. Only the
  // settings at work hold it: saved, it would outlive the machine's turning its proxy off.
  const machineProxy = worker ? envProxy(process.env, (message) => logs.add('kernel', 'warn', message)) : ''
  const netAtWork = (): NetSettings => {
    const set = net()
    return set.proxy || !machineProxy ? set : { ...set, proxy: machineProxy }
  }
  const network = new Net({
    rules: () => mirrorRules.rules(),
    settings: netAtWork,
    changed: () => emit('downloads', downloads()),
    error: (message) => logs.add('kernel', 'error', message),
  })
  // A worker has no machines, so its client hears its own queue's.
  const downloads = (): DownloadsState => {
    const groups = queue.groups(library.dir)
    return { downloads: project ? [...groups, ...project.downloads()] : groups, net: net(), upstreams: network.status() }
  }
  // One probe for the runtimes and the plugins, so the driver is asked once for both.
  const gpu = new Gpu(thisMachine)
  let ffmpegPath: string | undefined
  const components = new Components(
    join(dataDir, 'components'),
    network,
    (list) => {
      emit('components', list)
      worker?.activity()
      const path = list.find((component) => component.id === 'ffmpeg')?.path
      // Files of 素材库 may have waited for it.
      if (path !== undefined && path !== ffmpegPath) project?.ffmpegReady()
      ffmpegPath = path
    },
    // Only a plugin's `need` waits for a plugin, and none runs before `plugins` is made below.
    { declared: () => contributions.list('components', { enabled: true }), settled: (plugin) => plugins.settled(plugin) },
    thisMachine,
    gpu,
    restricted,
    options.ffmpeg,
  )
  /** This machine's models as the plugins were last sent them. */
  let shared: { dir: string; models: ModelEntry[] } = { dir: '', models: [] }
  const library = new ModelLibrary(
    join(dataDir, 'library.json'),
    join(dataDir, 'models'),
    (state) => {
      updates.modelsChanged(state)
      emit('models', { ...state, updates: updates.current() })
      backends.libraryModels(state.models)
      // A change of what a remote machine holds leaves this machine's models, which are all plugins see, as they were.
      if (library.list() !== shared.models || library.dir !== shared.dir) {
        shared = { dir: library.dir, models: library.list() }
        plugins.models(shared.dir, shared.models)
      }
    },
    (message, error) => (error === undefined ? logs.add('kernel', 'warn', message) : logs.failed(message, error)),
    contributions,
    (folder) => queue.pending(folder),
    { folders: !restricted },
  )
  const updates = new SiteUpdates({
    file: join(dataDir, 'site-updates.json'),
    sites,
    library,
    read: siteReader(network, { credentialsOf: (plugin, account) => plugins.credentialsOf(plugin, account) }),
    changed: (found) => emit('models', { ...library.state(), updates: found }),
    log: (message) => logs.add('kernel', 'warn', message),
  })
  const queue = new Downloads(
    join(dataDir, 'downloads.json'),
    {
      ...(project && { asked: project.downloadAsked }),
      changed: (list) => {
        emit('downloads', downloads())
        plugins.downloads(list)
        worker?.activity()
        worker?.changed()
      },
      failed: (file, error) => logs.add('kernel', 'warn', `could not download ${file}: ${messageOf(error)}`),
      // The folder downloads go to is listed as the library's, and the first download into a new one made it.
      kept: (folder): boolean => folder === resolve(library.dir),
      finished: async ({ file, urls, sha256, model, folder }, served) => {
        // One queued before the person moved downloads elsewhere finishes where it was queued for.
        if (!library.takesDownload(file)) return
        const from = served && served.url !== urls[0] ? { servedFrom: served.url } : {}
        const mirror = served?.mirror ? { mirror: served.mirror.name } : {}
        const of = folder ? { folder } : {}
        await library.downloaded(file, { url: urls[0], ...from, ...mirror, ...(sha256 ? { sha256 } : {}), ...model, ...of })
      },
      // The library lists what is on disk, which it reads again only when asked.
      deleted: () =>
        void library
          .rescan()
          .catch((error: unknown) => logs.add('kernel', 'warn', `could not look through the model folders: ${String(error)}`)),
      blocked: (file): Promise<string | undefined> => library.unreachable(file),
      hashed: (file, at): string | undefined => library.hashed(file, at),
      error: (what, error) => logs.failed(what, error),
    },
    network,
  )
  const processes = new ProcessSupervisor({
    log: (source, level, message) => logs.add(source, level, message),
    net: network,
    components,
    changed: () => emit('plugins', plugins.info()),
  })
  function localCompute() {
    // The uv cache sits by the environments on one disk, so uv links each package into every environment that has it.
    const envs = new PythonEnvs({
      root: join(dataDir, 'envs'),
      cache: join(dataDir, 'components', 'uv-cache'),
      python: (minor, signal) => components.python(minor, signal),
      uv: () => components.need('uv'),
      // The indexes are named on each install from `mirrors`, so the mirrors' own variables are left out.
      net: { env: () => network.env([]), mirrors: (index) => network.mirrors(index) },
      gpu,
      changed: (list) => {
        emit('envs', list)
        plugins.envs(list)
        worker?.activity()
        worker?.changed()
      },
      warn: (message) => logs.add('kernel', 'warn', message),
    })
    // The runtimes take turns on the GPU; the monitor tells whose its memory is, and the arbiter asks them to free it.
    const gpuArbiter: GpuArbiter = new GpuArbiter({
      measure: () => gpuMonitor.measure(),
      reclaim: async (plugin, need, signal) => {
        await plugins.invoke(plugin, 'gpu', 'reclaim', [need], { signal, timeoutMs: null })
      },
      stop: (plugin) => processes.stopGpu(plugin),
      log: (level, message) => logs.add('kernel', level, message),
      changed: () => {
        gpuMonitor.changed()
        worker?.gpuChanged()
      },
    })
    const gpuMonitor: GpuMonitor = new GpuMonitor({
      devices: () => gpu.devices(),
      processes: () => probeProcesses(thisMachine),
      owners: () => processes.pids(),
      holders: () => gpuArbiter.holders(),
      busy: () => gpuArbiter.busy(),
      name: (plugin) => plugins.name(plugin),
      emit: (state) => emit('gpu', state),
      warn: (message) => logs.add('kernel', 'warn', message),
    })
    return { envs, gpuArbiter, gpuMonitor, gpu }
  }
  const compute = restricted ? undefined : localCompute()
  const catalog = new PluginCatalog({
    file: join(dataDir, 'catalog.json'),
    source: options.pluginCatalog ?? CATALOG_URL,
    ...(options.pluginCatalogKey ? { publicKey: options.pluginCatalogKey } : {}),
    net: network,
    log: (level, message) => logs.add('kernel', level, message),
    // Its block list may stop plugins or let them run again.
    changed: () =>
      void plugins
        .load()
        .catch((error: unknown) =>
          logs.add('kernel', 'error', `could not apply the plugin catalog: ${error instanceof Error ? error.message : String(error)}`),
        ),
  })
  /** The plugins were looked for, which the bundle waits for: machines connect before, and one made then would lack them. */
  const discovered = Promise.withResolvers<void>()
  /** Settles once the plugins' processes were started. */
  const launched = Promise.withResolvers<void>()
  const plugins: PluginManager = new PluginManager({
    dataDir,
    base,
    builtIn: options.builtInPlugins,
    // The demo backend paints the same canned pictures whatever is asked: a user who met it would take it for the app.
    ...(options.fakeBackend ? {} : { withheld: new Set([FAKE_PLUGIN]) }),
    pluginDirs: options.pluginDirs,
    allowUnlisted: options.allowUnlistedPlugins ?? false,
    served: !!restricted,
    project: () => project?.dir() ?? null,
    ...(project && { projectApi: project.api }),
    ownFolders: () => ownFolders(),
    health,
    requests,
    catalog,
    vault: options.secrets ?? vault('credentials'),
    ...(evaluation ? { evaluation } : {}),
    ...(options.principalHeader ? { people: peopleOf(options.people) } : {}),
    prefs,
    logs,
    components,
    ...(compute && { gpu, arbiter: compute.gpuArbiter, envs: compute.envs }),
    backends,
    library,
    queue,
    contributions,
    processes,
    network,
    net: netAtWork,
    changed: host.pluginsChanged,
    event: (event) => emit('plugin', event),
    silent: host.silent,
  })
  const computers = ownFolders
  ownFolders = () => [...computers(), ...library.folders(), ...plugins.workerPlugins().map((plugin) => plugin.dir)]
  const principals = new Principals(join(dataDir, 'tokens.json'), options.token ?? randomBytes(32).toString('base64url'), (message) =>
    logs.add('kernel', 'warn', message),
  )
  const services = {
    version,
    base,
    dataDir,
    temp,
    diskFloor,
    emit,
    prefs,
    persons,
    workspace,
    logs,
    components,
    backends,
    downloads,
    library,
    queue,
    plugins,
    sites,
    updates,
    contributions,
    principals,
    net,
    proxy: () => netAtWork().proxy,
    proxyChanged: (proxy: string) => options.proxyChanged?.(proxy),
    network,
  }
  const common = {
    version,
    base,
    on,
    onRevoke: (listener) => principals.onRevoke(listener),
    log: (level, message) => logs.add('kernel', level, message),
    logged: () => logs.close(),
  } satisfies Pick<Kernel, 'version' | 'base' | 'on' | 'onRevoke' | 'log' | 'logged'>
  async function prepare() {
    await mkdir(dataDir, { recursive: true })
    await mkdir(temp, { recursive: true, mode: 0o700 })
    // What a kernel that was killed left in `temp`, and nothing else: the person may have had a folder of that name. The
    // upright copies of photos hold all that those say, such as where they were taken, and are made again when they are
    // needed. An FFmpeg that kernel left running may still hold a file, on Windows from being deleted, which is no reason
    // not to start.
    const left = (await readdir(temp)).filter((name) => name.startsWith('picreation-')).map((name) => join(temp, name))
    for (const path of project ? [...left, join(dataDir, 'upright')] : left)
      await rm(path, { recursive: true, force: true }).catch((error: unknown) =>
        logs.add('kernel', 'warn', `could not remove ${path}: ${String(error)}`),
      )
    await principals.load()
    await prefs.load()
    await runHistory?.load()
  }
  async function load() {
    await prefs.update({ installs: recordInstall(prefs.value.installs ?? [], { version, format: FORMAT, at: Date.now() }) })
    const notice = await plugins.loadSecrets()
    backends.remember({
      get: (account) => persons.get(account).runsOn ?? {},
      save: (account, runsOn) => persons.patch(account, { runsOn }),
      ...(options.principalHeader ? { pathFree: true } : {}),
    })
    return notice
  }
  let checking: NodeJS.Timeout | undefined
  let detecting: Promise<void> | undefined
  async function discover() {
    applyNet(services)
    // The block list applies from the first look, offline too.
    await catalog.load()
    // The library's first scan reads the declarations of the plugins turned on, so they are indexed before it.
    const found = plugins.discover()
    await found.catch(() => undefined)
    discovered.resolve()
    // The queue first, so the library's first scan knows which model folders are still downloading; a download that
    // finishes meanwhile waits for the library to have read what it keeps.
    await queue.load()
    await updates.load()
    // The server's models are its worker's, which its machine lists; this machine's folders are not looked through.
    if (compute) await library.load()
    return () => {
      // The GPU and the runtimes a kernel on a server runs with are its worker's.
      if (compute) {
        compute.gpuMonitor.start()
        checking = setInterval(() => void components.check(), COMPONENT_CHECK_MS).unref()
        detecting = components.detect().then(() => {
          if (checking) void components.check()
        })
      }
      if (options.pluginCatalog) catalog.start()
      found
        .then(() => plugins.start())
        .catch((error: unknown) =>
          logs.add('kernel', 'error', `could not load the plugins: ${error instanceof Error ? error.message : String(error)}`),
        )
        .finally(() => launched.resolve())
    }
  }
  function stopMonitoring() {
    clearInterval(checking)
    checking = undefined
    catalog.close()
    compute?.gpuMonitor.close()
  }
  function stopping(next: (name: string) => void) {
    /** Waits for `work`. One that fails holds up none after it, which let go of locks and files of their own. */
    const part = async (name: string, work: unknown) => {
      next(name)
      try {
        await work
      } catch (error) {
        logs.add('kernel', 'error', `could not stop ${name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    async function finish(materialsClosed?: Promise<void>) {
      await part('the downloads', queue.close())
      await part('the check for updates', updates.close())
      await part('the model library', library.close())
      if (materialsClosed) await part('the library of materials', materialsClosed)
      if (compute) await part('the Python environments', compute.envs.close())
      // Even `uv python find` can write to the data folder. Drain local discovery, not the network update check.
      if (detecting) await part('the component scan', detecting)
      await part('the plugins’ calls', requests.close())
      await part('the tokens', principals.close())
      await part('the log', logs.close())
    }
    return { part, finish }
  }
  return {
    services,
    common,
    compute,
    processes,
    requests,
    mirrorRules,
    shown,
    discovered,
    launched,
    runHistory,
    renameModelChoices,
    prepare,
    load,
    discover,
    stopMonitoring,
    stopping,
  }
}
