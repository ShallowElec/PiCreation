import { SKILLS_DIR } from '@picreation/agent/skills'
import { SYSTEM_PROMPT } from '@picreation/agent'
import { readdir, rm, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { APP_NODE_TYPES } from './appManifest'
import { randomBytes, randomUUID } from 'node:crypto'
import type { AgentStandings } from './agentModes'
import { modeHeld, modeSetter, modesHere } from './modeSetter'
import { continuityInput } from './agentContinuity'
import { directionInput } from './agentDirection'
import { filmAssistInput } from './agentFilmAssist'
import { AgentService } from './agentService'
import { Ask } from './ask'
import { accountOf, actorOf, namedAccount, OWNER, refusal } from './auth'
import { Carried, sourceModels } from './carried'
import { Clients } from './clients'
import { codec } from './codec'
import { EditSteps } from './editSteps'
import { embeddedPrompt } from './embedded'
import { ownFfmpeg } from './film/ffmpeg'
import { previewPath } from './film/previewCache'
import { runFailure } from './gpu/fixes'
import { ImageFormats } from './imageFormats'
import { KeptRuns } from './keptRuns'
import { KeptSources } from './keptSources'
import { dropProjectFiles, moveProjectFiles } from './projectFiles'
import { OwnActivity } from './ownActivity'
import { Live } from './live'
import { MachineDrafts, nodeRelease, probeTargets } from './machines/adding'
import { makeBundle, serverRelease, type Bundle } from './machines/bundle'
import { LEDGER, Ledger } from './ledger'
import { projectCharge } from './machines/billing'
import { backoff, Machines, type MachinesDeps } from './machines/machines'
import { MachineModels } from './machines/models'
import { SshHome } from './machines/ssh'
import { freePort } from './machines/sshTransport'
import { MachineServing } from './machines/serving'
import { ServerTunnels } from './machines/tunnels'
import { ffmpegIndexers, type FfmpegRuns } from './materials/ffmpeg'
import { Materials } from './materials/materials'
import { materialResult } from './materials/results'
import { IndexerProcess } from './materialsIndexer'
import { mcpHandler } from './mcp/server'
import { skillsIn } from './mcp/skills'
import { expand } from './net/mirrors'
import { NodeTypes } from './nodeTypes'
import { lockedProject, sameDirectory } from './lock'
import { openSession } from './openSession'
import { personalViews, type Personal } from './personal'
import type { KernelParts, Leaving } from './parts'
import { givenArgs, ownFolder, shownError, shownResult } from './ownFolder'
import { Grants } from './permissions'
import { personalCredentials } from './pluginManager'
import { runSpecSchema } from './processes'
import { ASSETS, folderGone, folderThere, namesIn, PROJECT_FILE, refuseMissing } from './project'
import { hasProject, holdsProject, Projects } from './projects'
import { LAN_SHARE, Remote } from './remote'
import { bindCalls, type Bound } from './routes'
import { agentRoutes } from './routes/agent'
import { assetsRoutes, importImage, importMedia } from './routes/assets'
import { backendsRoutes } from './routes/backends'
import { bundleRoutes, unpackProject, uploadProject } from './routes/bundle'
import { colabRoutes } from './routes/colab'
import { filmRoutes } from './routes/film'
import { workprintRoutes } from './routes/workprint'
import { productionRoutes } from './routes/production'
import { studioBatchRoutes } from './routes/studioBatch'
import { componentsRoutes } from './routes/components'
import { deliveryRoutes, PreparedDownloads } from './routes/delivery'
import { documentRoutes } from './routes/document'
import { askRoutes } from './routes/ask'
import { accessRoutes } from './routes/access'
import { adminRoutes } from './routes/admin'
import { ADMIN_CALLS } from './shared/admin'
import { downloadsRoutes } from './routes/downloads'
import { filesRoutes } from './routes/files'
import { firstRunRoutes } from './routes/firstRun'
import { logsRoutes } from './routes/logs'
import { collaborationRoutes } from './routes/collaboration'
import { machinesRoutes } from './routes/machines'
import { materialsRoutes } from './routes/materials'
import { modelsRoutes } from './routes/models'
import { pluginsRoutes } from './routes/plugins'
import { projectRoutes } from './routes/project'
import { runtimesRoutes } from './routes/runtimes'
import { sitesRoutes } from './routes/sites'
import { viewRoutes } from './routes/view'
import { activityRoutes } from './routes/activity'
import { personFolder, PERSON_FILES } from './secrets'
import type { Session } from './session'
import type { ServerAdmin } from './serverAdmin'
import { Shares } from './shares'
import { siteReader } from './sites/reader'
import { siteTools } from './sites/tools'
import { SpendGate } from './spend'
import { CALLS, type LostTasks, type Preferences, type Settings } from './shared/api'
import { filmUnderWay } from './shared/filmExport'
import { runnableModels } from './shared/image'
import { isPictureAsset, SOURCE_ID } from './shared/mediaId'
import { statusProblem } from './shared/http'
import { onHosts } from './shared/sites'
import { newPictureRecipe } from './shared/standing'
import { defaultPreferences, defaultSettings } from './shared/prefs'
import { KernelError, type CallContext, type Handlers } from './shared/rpc'
import { THUMB_WIDTHS } from './shared/thumbs'
import { thumbnails } from './thumbs'
import { uprightCopies } from './upright'
import { registerCutTools } from './tools/cut'
import { registerCutDelivery } from './tools/cutDelivery'
import { registerCutGeneration } from './tools/cutGeneration'
import { registerCutPatch } from './tools/cutPatch'
import { registerCutProduction } from './tools/cutProduction'
import { registerBatchTools } from './tools/studioBatch'
import { registerCutVoice } from './tools/cutVoice'
import { registerCutAudio } from './tools/cutAudio'
import { registerCutVisuals } from './tools/cutVisuals'
import { registerCutProbe } from './tools/cutProbe'
import { registerCutListen } from './tools/cutListen'
import { registerEditReview } from './tools/editReview'
import { Dispatcher, finishTask, startTask } from './tools/dispatcher'
import { checkReach, registerGeneral, type Invoke } from './tools/general'
import { actionRoutes } from './tools/actionRoutes'
import { importAction } from './tools/actionImports'
import { pageAction } from './tools/pageActions'
import { checkQuestion } from './tools/questions'
import { editTools } from './tools/edit'
import { editPicture } from './tools/editPicture'
import { PluginTools } from './tools/pluginTools'
import { Drafts, providerTools } from './tools/provider'
import { providerTrialTools } from './tools/providerTrial'
import { registerReadTools } from './tools/read'
import { learn } from './tools/learn'
import { readSkill } from './tools/readSkill'
import { registerFilmTools } from './tools/film'
import { registerComputeTools, reserveSiteDownload } from './tools/compute'
import { registerRunTools } from './tools/run'
import { type ToolContext, ToolRegistry } from './tools/registry'
import { registerStoryTools } from './tools/storySuggestions'
import { Views } from './views'
import { atMostEvery } from './worker'
import { NEW_PROJECT } from './shared/calls/project'
import { messageOf, saying } from './shared/reason'
import { Unfinished } from './unfinished'
import type { Kernel, KernelOptions, Busy } from './kernel'
import { createRuntime } from './kernelRuntime'
import type { componentsCalls } from './shared/calls/components'
import type { runtimesCalls } from './shared/calls/runtimes'

/** How often, in ms, pages are told how 素材库 stands, at most: adding a folder of pictures changes it for each. */
const MATERIALS_EVERY_MS = 1000
/** How long a platform that keeps jobs may take to number one before a person who opens another project is asked to wait. */
const NUMBERED_MS = 1000
/** How long that question waits for them, or for the platform's answer. */
const ANSWERED_MS = 5 * 60_000
export type ProjectOptions = Extract<KernelOptions, { projectsDir: string }>

interface ProjectPlatform {
  restricted?: string
  server?(emit: KernelParts['emit'], plugins: KernelParts['plugins']): NonNullable<MachinesDeps['server']>
  connect(
    parts: Pick<KernelParts, 'dataDir' | 'logs' | 'backends' | 'machines' | 'components' | 'asks'> & {
      machineCredentials(plugin: string): boolean
    },
  ): Pick<KernelParts, 'ffmpeg' | 'serverDownload' | 'serverLibrary' | 'serverCancel'> & {
    serverAdmin: ServerAdmin | null
    runtimes(parts: KernelParts): Handlers<typeof componentsCalls & typeof runtimesCalls>
    bind(handlers: Handlers<typeof CALLS>, personal: Personal): Bound<typeof CALLS>
  }
}

/** A local project can use its own runtimes as well as machines the user connects. */
export function createLocalKernel(options: ProjectOptions): Promise<Kernel> {
  return createProjectKernel(options, {
    connect: ({ components, logs }) => ({
      ffmpeg: ownFfmpeg(components, logs),
      serverAdmin: null,
      serverDownload: undefined,
      serverLibrary: undefined,
      serverCancel: undefined,
      runtimes: (parts) => ({
        ...componentsRoutes(parts),
        ...runtimesRoutes({ ...parts, envs: parts.envs!, gpuMonitor: parts.gpuMonitor!, gpuArbiter: parts.gpuArbiter! }),
      }),
      bind: (handlers) => bindCalls(CALLS, handlers),
    }),
  })
}

/** Project state belongs here, never to a worker. A platform supplies the machine that executes its requests. */
export async function createProjectKernel(options: ProjectOptions, platform: ProjectPlatform): Promise<Kernel> {
  const { gateway, dataDir, version, base = '/', desktopApp = false } = options
  const hasMaterials = !gateway && !platform.server
  const revokedAccounts = new Set<(account: string, closed?: string) => void>()
  let session: Session | null = null
  /** The folder of the project this kernel holds the lock of, the open one, and how to let go of it. */
  let locked: Awaited<ReturnType<typeof lockedProject>> | null = null
  /** Something the user should hear about when a page first loads, such as why their last project did not open. */
  let notice: string | undefined
  let lostTasks: LostTasks | undefined
  const nodeTypes = new NodeTypes(APP_NODE_TYPES)
  const [thumbDir, uprightDir] = [join(dataDir, 'thumbs'), join(dataDir, 'upright')]
  const upright = uprightCopies(uprightDir)
  /** The worker bundle as last made, which the enabled plugins are part of: made again once they changed. */
  let bundled: Promise<Bundle> | null = null
  const runtime = await createRuntime(options, {
    ...(platform.restricted && { restricted: platform.restricted }),
    project: {
      dir: () => session?.project.dir ?? null,
      upright,
      api: {
        // Steps use the engines and requests built by the runtime. Plugins can only call them after discovery.
        get steps() {
          return steps
        },
        // A plugin's write is kept under the person whose action it runs in only where undo goes by person.
        execute: ({ account, ...invocation }) => current().bus.execute({ ...invocation, ...current().stepAccount(account) }),
        read: () => ({ document: current().bus.document, rev: current().bus.rev }),
        agentTools: { execute: (plugin, call, command, args) => pluginTools.execute(plugin, call, command, args) },
        ask: (request, signal) => asks.ask(request, signal),
        spend: { run: (request, allowance) => spend.run(request, allowance) },
      },
      contributed() {
        nodeTypes.declare(contributions.list('nodeTypes'))
        agent.read(contributions)
      },
      ffmpegReady: () => materials.read(),
      downloads: () => machines.downloads(),
      downloadAsked: (id, queued) => live.downloadAsked(id, queued),
    },
    backendChanged(info) {
      emit('backend', info)
      // A model's id follows its file once the library knows the file, as each backend reports it or the file is hashed.
      session?.renameModels()
      session?.pluginsChanged()
      // A download that finished shows here once the library has its file and a backend offers it.
      session?.fillRefs(info, library.list())
      // A backend that now says what it offers may lack a model the open project carries the file of.
      void carried.ensure()
    },
    pluginsChanged(info) {
      bundled = null
      // A plugin's tools are offered while its process runs, which is what changed here, and edit_picture lists the
      // edit steps of the plugins turned on.
      pluginTools.sync()
      pictureEdits.sync()
      emit('plugins', info)
      session?.pluginsChanged()
    },
    silent: (reason) => session?.runs.unanswered(reason),
  })
  const { services, common, compute, processes, requests, mirrorRules, discovered, launched, runHistory } = runtime
  const {
    emit,
    prefs,
    persons,
    workspace,
    logs,
    components,
    backends,
    downloads,
    queue,
    library,
    plugins,
    sites,
    updates,
    contributions,
    principals,
    net,
    network,
  } = services
  /** The preferences that are the machine's, the same on every person's page. */
  const machinePreferences = () => {
    const { remoteMachines, pluginsNoticed } = defaultPreferences(version)
    return { remoteMachines, pluginsNoticed, ...prefs.value.machine }
  }
  const preferences = (account: string): Preferences => ({
    ...defaultPreferences(version),
    ...persons.get(account).preferences,
    ...machinePreferences(),
  })
  const settings = (account: string): Settings => ({
    ...defaultSettings(runnableModels(backends.info(account))),
    ...persons.get(account).settings,
  })
  const indexer = new IndexerProcess((message, level) => logs.add('kernel', level ?? 'warn', message))
  const ffmpeg: FfmpegRuns = {
    need: (fits) => components.found('ffmpeg', fits),
    run: (spec, heard) =>
      processes.run({ id: 'picreation.materials', nice: 19, quiet: true }, randomUUID(), runSpecSchema.parse(spec), heard),
    picture: (request) => indexer.ask(request),
  }
  const materials = new Materials({
    dir: join(dataDir, 'materials'),
    own: dataDir,
    indexers: [indexer, ...ffmpegIndexers(ffmpeg)],
    hash: (path, bytes) => indexer.hash(path, bytes),
    whole: (path, to) => indexer.whole(path, to),
    projects: () => projects.list(OWNER),
    made: async (file, type) => {
      // The plugins that read it may still be starting.
      await launched.promise
      const readers = contributions.list('importers', { enabled: true }).filter((importer) => importer.data.keeps === false)
      await Promise.all(readers.map((importer) => plugins.settled(importer.plugin)))
      return embeddedPrompt(formats, file, type)
    },
    // A picture that is in a project as well has them made again when they are next asked for.
    dropped: async (hashes) => {
      const gone = new Set(hashes)
      const drop = async (folder: string) => {
        for (const name of await namesIn(folder))
          if (gone.has(name.slice(0, 64)))
            await rm(join(folder, name), { force: true }).catch((error: unknown) =>
              logs.add('kernel', 'warn', `could not delete ${join(folder, name)}: ${String(error)}`),
            )
      }
      for (const width of THUMB_WIDTHS) await drop(join(thumbDir, String(width)))
      // A run of the open project may be about to read the upright copy of a photo in it, which goes at the next start.
      if (session) for (const name of await namesIn(join(session.project.dir, ASSETS))) gone.delete(name.slice(0, 64))
      await drop(uprightDir)
    },
    changed: () => materialsNews.changed(),
    warn: (message) => logs.add('kernel', 'warn', message),
  })
  const materialsNews = atMostEvery(
    MATERIALS_EVERY_MS,
    async () => emit('materials', materials.state()),
    (error) =>
      logs.add('kernel', 'warn', `could not tell how the library stands: ${error instanceof Error ? error.message : String(error)}`),
  )
  /** Only an edit may restore media from the trash. GLBs stay local to the scene tools and project view. */
  const handed = async (id: string, purpose: 'read' | 'edit') => {
    if (!SOURCE_ID.test(id)) return null
    const path = purpose === 'edit' ? session?.project.assetPath(id) : session?.project.peekAsset(id)
    return path ? upright(path) : null
  }
  // Checks and runs edit steps in their plugins' processes, and answers the redraws and engine calls those runs make.
  const steps = new EditSteps({
    contributions,
    invoke: (plugin, step, method, args, options) => plugins.invoke(plugin, `editStep:${step}`, method, args, options),
    backends,
    codec,
    assetPath: (id) => handed(id, 'edit'),
    requests,
    spend: { run: (request, allowance) => spend.run(request, allowance) },
    failure: (error) =>
      runFailure(error, { settings: plugins.settingsOf(error.plugin), ...(compute && { gpu: compute.gpuMonitor.state() }) }),
  })
  const formats = new ImageFormats({
    contributions,
    invoke: (plugin, target, method, args) => plugins.invoke(plugin, target, method, args),
    warn: (message) => logs.add('kernel', 'warn', message),
    requests,
    // A workflow's reader, an engine's plugin, runs on the server's worker, which keeps what it reads where its engine finds it.
    ...(platform.server ? { remote: () => machines.serverImporters() } : {}),
  })
  const carried = new Carried(join(dataDir, 'carried.json'), {
    open: () => {
      const open = session
      return open && { document: open.bus.document, assetPath: (asset) => open.project.assetPath(asset) }
    },
    backendsOf: (plugin) => backends.ofPlugin(plugin),
    reported: (backend) => backends.reported(backend),
    on: (id, model, by) => {
      const machine = machines.reachable(id)
      // A server's worker records a file as brought by the person it is read for: a pass no one's request led to, as on a
      // backend's change, reads nothing there, and the next page to connect has it read for its person.
      if (!machine || (platform.server && !by)) return null
      return (importer, file, name, mime) => machine.importerRead(importer, file, name, mime, by, { model })
    },
    formats,
    warn: (message) => logs.add('kernel', 'warn', message),
  })
  backends.carriedIn(() => (session ? sourceModels(session.bus.document) : new Set()))
  // Every project kernel on the server reaches the same folder for each person.
  const personFile = (account: string, file: string) => {
    if (account === OWNER) return join(dataDir, file)
    const folder = options.people === undefined ? null : personFolder(options.people, account)
    return folder && join(folder, file)
  }
  const keptSources = new KeptSources(
    (account) => personFile(account, PERSON_FILES.sources),
    (message) => logs.add('kernel', 'warn', message),
  )
  const ownActivity = new OwnActivity({
    file: (account) => personFile(account, PERSON_FILES.activity),
    cut: runtime.shown,
    warn: (message) => logs.add('kernel', 'warn', message),
    heard: (account, entry, unsaved) => emit('activity', { own: { account }, ...(entry ? { entry } : { unsaved }) }),
    shared: options.people !== undefined,
  })
  /** The source of model `model` from `account`'s kept copy, put into the open project (`KeptSources.into`). */
  const keptSource = (model: string, account: string) => {
    const plugins = backends.info(account).models.flatMap((m) => (m.id === model ? [backends.pluginOf(m.backend) ?? ''] : []))
    return keptSources.into(current().project, account, model, plugins)
  }
  // The machine's credentials of a plugin are the server's, kept by its worker (`personalCredentials`).
  const machineCredentials = (plugin: string) => !personalCredentials(plugin, contributions, backends)
  const kernelDist = options.kernelDist
  /** This app's worker bundle, which machines are installed and updated with; none for a kernel not started from its build. */
  const bundle = kernelDist
    ? () => {
        const made = (bundled ??= discovered.promise.then(() =>
          makeBundle(join(dataDir, 'ssh'), { kernel: kernelDist, plugins: plugins.workerPlugins() }),
        ))
        // One that failed is made again the next time it is asked for.
        made.catch(() => {
          if (bundled === made) bundled = null
        })
        return made
      }
    : undefined
  const ssh = {
    home: new SshHome(join(dataDir, 'ssh'), plugins.sshVault('key'), (message) => logs.add('kernel', 'warn', message)),
    // A worker of the tests' makes pictures with the demo backend, as they do here.
    workerArgs: options.fakeBackend ? ['--fake-backend'] : [],
    ...(bundle ? { bundle } : {}),
  }
  const machines = new Machines({
    file: join(dataDir, 'machines.json'),
    tokens: plugins.sshVault('tokens'),
    keyProtection: options.keychain ? 'keychain' : 'vault',
    ssh,
    backends,
    held: (machine, models) => library.held(machine, models),
    model: (id) => library.state().models.find((m) => m.id === id),
    mirrors: () => net().mirrors,
    downloadsChanged: () => emit('downloads', downloads()),
    enabled: () => machinePreferences().remoteMachines,
    emit: (state) => emit('machines', state),
    warn: (message) => emit('error', message),
    log: (message, level) => logs.add('kernel', level ?? 'warn', message),
    project: () => session?.project.dir,
    charge: projectCharge({
      open: () => session?.project.dir,
      // The machine stood for its owner, whoever ran on it last.
      gate: (s) => spend.run({ ...s, actor: 'user', account: OWNER }).then(() => undefined),
      ledger: async (project) => {
        const there = await stat(join(project, PROJECT_FILE)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null
          throw error
        })
        return there && Ledger.open(join(project, LEDGER), (message) => logs.add('kernel', 'warn', message))
      },
    }),
    // With no project open there is no budget to weigh against, as the budget holds each project.
    approve: async (s, by) => {
      if (session) await spend.run({ ...s, ...(by ?? { actor: 'user', account: OWNER }) })
      else await s.spend()
    },
    budget: () => preferences(OWNER).budget,
    ...(platform.server && { server: platform.server(emit, plugins) }),
  })
  const tunnels = new ServerTunnels({
    connection: (server) => ssh.home.connection(server.alias, server),
    via: () => (process.platform === 'win32' ? freePort() : ssh.home.socket(`tunnel-${randomBytes(8).toString('hex')}`)),
    retryMs: backoff,
    log: (message) => logs.add('kernel', 'warn', message),
  })
  const machineModels = new MachineModels({
    machine: (id) => machines.machine(id),
    models: () => library.state().models,
    dir: () => library.dir,
    async login(site, url, account) {
      const entry = (await sites.sites()).find((s) => s.rule.id === site)
      // Only to the site's own hosts, as a download on this machine signs in.
      if (!entry || !onHosts(url, entry.rule.hosts)) return null
      const headers = await siteReader(network, plugins).signIn(entry, account)
      return headers ? { site: entry.rule.name, headers } : null
    },
    ask: (request) => asks.ask(request),
  })
  const adding = new MachineDrafts({
    ...ssh,
    machines,
    probeUrls: async () =>
      probeTargets(
        await mirrorRules.rules(),
        (await sites.sites()).map((site) => site.rule.home),
      ),
    node: (arch) =>
      nodeRelease(process.versions.node, arch, {
        text: async (url) => {
          const response = await network.fetch(url)
          if (!response.ok) throw new Error(statusProblem(new URL(url).host, response.status))
          return response.text()
        },
        sources: async (url, sha256) => expand([url], await mirrorRules.rules(), net(), { sha256 }).map((source) => source.url),
      }),
    bundle: () => {
      if (!bundle) throw new KernelError('unavailable', '开发版没有远程程序，无法装到远程机器')
      return bundle()
    },
    progress: (step) => emit('machineInstall', step),
    enabled: () => machinePreferences().remoteMachines,
  })
  const serving = new MachineServing({
    machines,
    ssh,
    release: (arch) =>
      serverRelease(version, arch, {
        json: (url) => network.json(url, { headers: { accept: 'application/vnd.github+json' } }),
        sources: async (url, sha256) => expand([url], await mirrorRules.rules(), net(), { sha256 }).map((source) => source.url),
      }),
    progress: (step) => emit('machineServe', step),
  })
  const shares = new Shares(join(dataDir, 'shares'), (project) => {
    if (session?.project.dir === project) emit('shares', shares.list(project))
  })
  const asks = new Ask({
    present: (client, scope, account, principalId) => clients.present(client, scope, account, principalId),
    emit: (list) => emit('asks', list),
    accountNeeded: options.principalHeader ?? false,
  })
  const target = platform.connect({ dataDir, logs, backends, machines, components, asks, machineCredentials })
  const { serverAdmin, serverDownload, serverLibrary, serverCancel } = target
  // Built before the agent, whose state is read only once a stream is heard.
  const personal = personalViews({
    backend: (account, runsMachine) => backends.info(account, runsMachine),
    credentials: (plugin, account) =>
      (serverAdmin && machineCredentials(plugin) ? serverAdmin.credentials(plugin) : undefined) ?? plugins.credentialsInfo(plugin, account),
    personal: (plugin) => !machineCredentials(plugin),
    agent: (account) => agent.shown(account),
    spent: (account) => spend.spent(account),
    openRequests: (account) => session?.openRequests(account) ?? [],
    llmSpent: (account) => spend.outsideRuns(account),
    activity: (entry, account) => session?.viewOf(entry, account) ?? entry,
  })
  const views = new Views({
    present: (client, account, scope) => clients.unambiguous(client) && clients.present(client, scope, account),
    emit: (command) => emit('view', command),
    selected: (client, selection) => clients.select(client, selection),
  })
  const clients = new Clients(
    (client) => {
      asks.cancel((ask) => ask.client === client)
      void collaboration.disconnected(client).catch((error) => logs.add('kernel', 'warn', String(error)))
    },
    (present) => emit('clients', present),
    (client, principal) => {
      views.forget(client)
      agent.disconnected(client, principal)
    },
  )
  const grants = new Grants()
  const spend = new SpendGate({
    session: current,
    budget: (account) => preferences(account).budget,
    agreed: (account, { task, on, model }) => {
      const yes = preferences(account).taskModels[task]
      return yes?.on === on && yes.model === model && yes.prices?.length === 0
    },
    accountNeeded: options.principalHeader ?? false,
    ask: (request, signal) => asks.ask(request, signal),
    platform: (id) => backends.platform(id),
    warn: (message) => logs.add('kernel', 'warn', message),
  })
  const tools = new ToolRegistry()
  const pluginTools = new PluginTools({
    registry: tools,
    declared: () => contributions.list('agentTools', { enabled: true }),
    running: (plugin) => plugins.running(plugin),
    invoke: (plugin, target, method, args, options) => plugins.invoke(plugin, target, method, args, options),
    warn: (message) => logs.add('kernel', 'warn', message),
  })
  const pictureEdits = editPicture({
    registry: tools,
    steps: () => contributions.list('editSteps', { enabled: true }),
    newId: randomUUID,
  })
  pictureEdits.sync()
  const drafts = new Drafts()
  const providers = providerTools({ net: network, drafts })
  tools.register(providers.readDocs)
  tools.register(providers.draftProvider)
  const generatedProviders = providerTrialTools({
    net: network,
    drafts,
    ask: (request, signal) => asks.ask(request, signal),
    plugins: {
      taken: () => ({ plugins: plugins.info().plugins.map((p) => p.id), backends: contributions.list('backends').map((b) => b.id) }),
      install: (dir) => plugins.install(dir, { written: true }),
      generated: (id) => plugins.generated(id),
      replace: (dir) => plugins.replaceGenerated(dir),
      saveCredential: (plugin, key, value, account) => plugins.saveCredential(plugin, key, value, account),
    },
  })
  tools.register(generatedProviders.trialProvider)
  tools.register(generatedProviders.proposeProviderInstall)
  const standings: AgentStandings = gateway
    ? {
        setMode: (account, agent, mode, keep) => gateway.ask('agentMode', { account, agent, mode, keep }),
        setStopped: async (account, agent, at) => void (await gateway.ask('agentStopped', { account, agent, at })),
      }
    : principals
  const live = new Live({
    open: () => session,
    keepStopped: (account, id, at) => standings.setStopped(account, id, at),
    emit: () => emit('agents', live.list()),
    downloads: {
      underWay: (id) => queue.list().some((d) => d.id === id && (d.state === 'queued' || d.state === 'running' || d.state === 'paused')),
      filesOf: (id) => queue.filesOf(id),
      cancel: (id) =>
        void queue.cancel(id).catch((error: unknown) => logs.add('kernel', 'warn', `could not cancel a download: ${messageOf(error)}`)),
    },
  })
  const billed = (backend: string) => backends.info(OWNER).backends.find((b) => b.id === backend && b.billed)?.name
  const catalog = (account: string) => backends.info(account)
  const dispatcher = new Dispatcher({
    registry: tools,
    desktop: desktopApp,
    owner: () => principals.owner,
    offering: catalog,
    keptSource,
    pluginEffect: (id) => plugins.command(id).data.effect,
    billed,
    live,
    session: current,
    grants,
    spend,
    ask: (request, signal) => asks.ask(request, signal),
    turnCap: (account) => preferences(account).agent.turnCap,
    served: options.principalHeader !== undefined,
    missing: async (id) => {
      if (await components.present(id)) return null
      const known = components.list().find((c) => c.id === id)
      const bytes = known?.size
      return { name: known?.name ?? id, ...(bytes === undefined ? {} : { bytes }) }
    },
    own: (account = OWNER) => ownActivity.of(account),
    error: (message) => logs.add('kernel', 'error', message),
    newId: randomUUID,
  })
  const agent = new AgentService({
    dataDir,
    ...(gateway && { gateway }),
    open: () => session,
    present: (client, account, principalId) => clients.present(client, 'edit', account, principalId),
    continuityInput: (request, session, signal, caller) => continuityInput(parts, processes, request, session, signal, caller),
    directionInput: (request, session, signal, caller) => directionInput(parts, processes, request, session, signal, caller),
    filmAssistInput: (request, session, signal, caller) => filmAssistInput(parts, processes, request, session, signal, caller),
    secrets: (account) => plugins.agentSecrets(account),
    ...(options.agentModels ? { models: options.agentModels } : {}),
    registry: tools,
    dispatcher,
    live,
    asks,
    preferences: (account) => preferences(account).agent,
    mode: (account) => preferences(account).agentMode,
    systemPrompt: SYSTEM_PROMPT,
    catalog,
    views,
    emit: (state) => emit('agent', state),
    tell: (news) => emit('talk', news),
    newId: randomUUID,
    warn: (message) => logs.add('kernel', 'warn', message),
    error: (message) => logs.add('kernel', 'error', message),
  })
  tools.register(startTask)
  tools.register(finishTask)
  tools.register(checkQuestion)
  const newRecipe = (prompt: string, account: string) => newPictureRecipe(settings(account), catalog(account), prompt)
  const prepared = new PreparedDownloads(base)
  for (const tool of editTools({
    views,
    prepared,
    mediaInfo: (session, asset) => render.studioMediaInfo(session, asset),
    catalog,
    newRecipe,
    runOn: (model, backend, account) => backends.runOn(model, backend, account),
    pluginOf: (backend) => backends.pluginOf(backend),
    keptSource,
    billed,
    newId: randomUUID,
    steps: () => contributions.list('editSteps', { enabled: true }),
    currentSettings: (step, kind) => steps.currentSettings(step, kind),
  }))
    tools.register(tool)
  const skills = skillsIn(SKILLS_DIR, (message) => logs.add('kernel', 'warn', message))
  tools.register(readSkill(skills))
  tools.register(learn)
  const mcp = mcpHandler({
    version,
    registry: tools,
    dispatcher,
    client: (account) => views.active(account)?.client,
    spent: (actor) => current().ledger.spent(actor),
    assetPath: (id) => handed(id, 'read'),
    activity: (account, limit) => current().activityFor(account, { limit }),
    skills,
    warn: (message) => logs.add('kernel', 'warn', message),
  })
  const stopRevocations = principals.onRevoke((id) => {
    live.gone(`external:${id}`)
    void session?.questions?.withdraw(({ who }) => who === `external:${id}`, 'gone')
  })
  const { listen } = options
  // Called only once `kernel` below exists: at the end of this function, or by a call of the admin channel.
  // Remote access stays on the port the owner set; share links have no port to set, so they move off a taken one.
  const remote = new Remote(
    join(dataDir, 'remote.json'),
    base,
    listen && ((host, port, tls) => listen(kernel, host, port, tls, false, false)),
  )
  const lanShare = new Remote(
    join(dataDir, 'lan-share.json'),
    base,
    listen && ((host, port, tls) => listen(kernel, host, port, tls, true, true)),
    LAN_SHARE,
  )
  const thumbnailAt = thumbnails(thumbDir)
  registerReadTools(tools, {
    views,
    backends: catalog,
    modelSheets: { list: () => contributions.list('modelSheets', { enabled: true }), name: (id) => plugins.name(id) },
    ...(hasMaterials && { materialResult }),
    library,
    budget: (account) => preferences(account).budget,
    spend,
    thumbnailAt,
  })
  const filmTools = { newId: randomUUID, now: Date.now, views, catalog }
  registerStoryTools(tools, { ...filmTools, newRecipe })
  registerCutTools(tools, filmTools)
  registerRunTools(tools, { spend })
  const unfinished = new Unfinished(join(dataDir, 'unfinished'), (message) => logs.add('kernel', 'warn', message))
  const projects = new Projects({
    workspace,
    ...(!gateway ? { moveJournal: join(dataDir, 'local-project-moves') } : {}),
    persons,
    ...(gateway ? { gateway } : {}),
    open: () => (session ? locked : null),
    async close() {
      // The plugins still run, so the engines hear its runs cancelled; what runs at a platform is kept for a next opening.
      const closing = session
      await closing?.close()
      // Only now, as one that could not close goes on, with what it could not write still to save.
      if (session === closing) setSession(null)
    },
    async moved(from, to) {
      if (to === null) {
        await KeptRuns.drop(dataDir, from)
        await dropProjectFiles(dataDir, from)
        return shares.drop(from)
      }
      // The runs first, as they are only renamed, which a full disk still takes.
      await KeptRuns.move(dataDir, from, to)
      await moveProjectFiles(dataDir, from, to)
      await shares.move(from, to)
      if (hasMaterials) await materials.results.move(from, to)
    },
    warn: (message) => logs.add('kernel', 'warn', message),
  })

  let stopQuestions: (() => void) | undefined
  function setSession(opened: Session | null) {
    stopQuestions?.()
    stopQuestions = undefined
    session = opened
    if (!opened?.questions) return
    const { questions } = opened
    stopQuestions = questions.listen(({ answered, by, ended = [] }) => {
      if (opened.closed) return
      for (const over of ended) emit('questionOver', over)
      emit('questions', questions.pending())
      live.changed()
      if (answered) agent.answered(opened, answered, by)
    })
  }

  function current(): Session {
    if (!session || session.closed) throw new KernelError('unavailable', '没有打开的项目')
    return session
  }

  /**
   * Asks the person at page `client` whether the last changes of the project that is open are given up, where its file
   * cannot be written: that may never be possible again, as with its folder deleted. Answers the session they are given
   * up of. After any other answer, 重试 among them, it tries once more to write them, and refuses when that fails.
   */
  async function givesUp(client: string | undefined, account: string): Promise<Session | null> {
    const leaving = session
    const unsaved = await leaving?.unsaved()
    if (unsaved === undefined) return null
    const answer = await asks.ask({
      title: '更改还没有保存',
      message: unsaved,
      accept: '放弃更改并打开',
      decline: '重试',
      danger: true,
      origin: { kind: 'project', label: '切换项目' },
      account,
      ...(client === undefined ? {} : { client }),
    })
    if (answer.action === 'accept') return leaving
    await refuseUnsaved(leaving)
    return null
  }

  /** Refuses to close `leaving` while its file lacks its last changes. */
  async function refuseUnsaved(leaving: Session | null): Promise<void> {
    const unsaved = await leaving?.unsaved()
    if (unsaved !== undefined) throw new KernelError('unavailable', `更改还没有保存：${unsaved}`)
  }

  /**
   * Asks the person at page `client` before the project that is open closes on a request that a platform is still
   * answering, whose picture would be lost with the answer: whether it is to close without waiting for that. The question
   * ends by itself once the answer is there. With nobody to ask, the answer has as long as closing gives it.
   */
  async function leaves(client: string | undefined, account: string): Promise<boolean> {
    const leaving = session
    // A platform that keeps jobs answers at once with the job's number, which keeps it.
    await leaving?.answered(NUMBERED_MS)
    if (!leaving?.unanswered) return false
    const over = new AbortController()
    void leaving.answered(ANSWERED_MS, over.signal).then(() => over.abort())
    const answer = await asks.ask(
      {
        title: `还有 ${leaving.unanswered} 个任务在等结果`,
        message: '现在切换会丢失还没有收到的结果，平台可能仍会计费。',
        accept: '仍然切换',
        decline: '等它完成',
        danger: true,
        origin: { kind: 'project', label: '切换项目' },
        account,
        timeoutMs: ANSWERED_MS,
        ...(client === undefined ? {} : { client }),
      },
      over.signal,
    )
    over.abort()
    if (answer.action === 'accept') return true
    if (!leaving.unanswered || answer.action === 'unavailable') return false
    throw new KernelError('unavailable', '没有切换项目：还有任务在等结果')
  }

  /**
   * Opens the project in `dir`, as the person `account` asked, whose last and recent projects it becomes. The one open
   * before stays open while its file cannot be written, unless the person gave up what it lacks (`leaving`). One that is
   * open stays as it stands: opened from its file again, it would lose what is done to it meanwhile.
   */
  async function openProject(dir: string, name: string, account: string, leaving?: Leaving): Promise<void> {
    const at = resolve(dir)
    if (options.project !== undefined && at !== resolve(options.project))
      throw new KernelError('refused', '在服务器上，每个项目在自己的页面里打开')
    projects.refuseMoving(at)
    // A folder the person points at may become a new project. One on their list is opened for the project in it: with
    // its project.json gone, taken by a sync say, an empty one would be saved in its place. A server's kernel is given
    // one its gateway made.
    if (options.project !== undefined || projects.isListed(at, account)) await holdsProject(at)
    else await refuseMissing(at)
    if (await projects.isOpen(at)) return
    // The open project's lock is this kernel's already. Another's is taken before the project is read, so a second
    // kernel never writes it too, and let go when it does not open.
    const beforeOpen = locked
    const held = !session && beforeOpen && (await sameDirectory(beforeOpen.dir, at)) && locked === beforeOpen ? beforeOpen : null
    const next = held ?? (await lockedProject(at, gateway ? 'home' : 'shared'))
    let opened: Session
    let takeBack: (() => Promise<void>) | undefined
    try {
      const { name: called, start } = await openSession(parts, next.dir, name, (lost) => void (lostTasks = lost))
      const closing = session
      if (closing !== leaving?.givenUp) await refuseUnsaved(closing)
      // Before the one open closes, as a full disk may refuse it.
      takeBack = await projects.opened(dir, account)
      await projects.named({ [at]: called }, account)
      await closing?.close(false, leaving?.now)
      // While the new session starts, no project is open, rather than one that no longer saves what is done to it.
      if (session === closing) setSession(null)
      opened = await start()
      if (closing) opened.films.follow(closing.films.job)
    } catch (error) {
      await takeBack?.().catch((left: unknown) => logs.failed('could not take a project that did not open off the list', left))
      if (!held) await next.unlock()
      throw error
    }
    // A switch that finished meanwhile has its session closed rather than left running, and its lock let go.
    const other = session
    const before = locked
    locked = next
    setSession(opened)
    // Projects made before a model's id followed its file, and files that finished downloading while another was open.
    opened.renameModels()
    opened.chargeAgain()
    opened.pluginsChanged()
    opened.fillRefs(backends.info(OWNER), library.list())
    void carried.ensure()
    void machines.settleOwed()
    await other?.close()
    // The lock of one whose disk went stays there with it.
    if (!held) await before?.unlock().catch((error: unknown) => logs.failed('could not let go of the project before', error))
  }

  const parts: KernelParts = {
    ...services,
    ...compute,
    projects,
    unfinished,
    current,
    async leave({ principal, client }) {
      // On a server the open one stays, as each has a page of its own.
      if (gateway) return { givenUp: null, now: false }
      const account = accountOf(principal)
      return { givenUp: await givesUp(client, account), now: await leaves(client, account) }
    },
    async openProject(dir, name, by, leaving) {
      const { principal, client } = by
      if (gateway) return gateway.ask('open', { account: accountOf(principal), dir: resolve(dir) })
      await openProject(dir, name, accountOf(principal), leaving ?? ((await projects.isOpen(dir)) ? undefined : await parts.leave(by)))
      emit('project', { by: (principal ?? principals.owner).name, ...(client === undefined ? {} : { client }) })
      return null
    },
    ffmpeg: target.ffmpeg,
    machines,
    adding,
    machineModels,
    serving,
    tunnels,
    materials,
    shares,
    steps,
    formats,
    carried,
    keptSources,
    keptSource,
    ownActivity,
    live,
    personAt: (actor) => {
      const principal = clients.principalOf(actor)
      return principal && namedAccount(principal)
    },
    nodeTypes,
    asks,
    views,
    remote,
    lanShare,
    grants,
    spend,
    tools,
    dispatcher,
    settings,
    preferences,
    machinePreferences,
    personal,
    accountNeeded: options.principalHeader ?? false,
    gateway,
    serverName: options.serverName,
    serverDownload,
    serverLibrary,
    serverCancel,
  }
  const takeNotice = () => {
    const once = { ...(notice && { notice }), ...(lostTasks && { lostTasks }) }
    notice = lostTasks = undefined
    return once
  }

  const { routes: filmHandlers, render } = filmRoutes(parts, processes)
  registerComputeTools(tools, parts, (wake) => common.on('backend', wake))
  registerFilmTools(tools, { ...filmTools, newRecipe, keptSource, routes: filmHandlers, render })
  const workprints = workprintRoutes(parts, processes, prepared)
  const production = productionRoutes(parts, processes, prepared)
  const batch = studioBatchRoutes(parts, processes)
  registerCutProduction(tools, parts, production, agent)
  registerBatchTools(tools, parts, batch)
  registerCutDelivery(tools, parts, processes, workprints)
  registerCutGeneration(tools, parts, processes)
  registerCutPatch(tools, parts, processes)
  registerCutVoice(tools, parts)
  registerCutVisuals(tools, parts)
  registerCutAudio(tools, parts, processes)
  const reviewing = ({ client, principal }: CallContext) =>
    !!client && clients.unambiguous(client) && clients.present(client, 'own', accountOf(principal), principal?.id)
  registerCutProbe(tools, parts, processes, reviewing)
  registerCutListen(tools, parts, processes, reviewing)
  registerEditReview(tools, parts, production.editReview)
  const siteHandlers = sitesRoutes(parts)
  // Over the sites routes' own lookups and `downloadModel`, so an agent downloads only what the kernel offered.
  for (const tool of siteTools({
    offerAt: async (url, { principal }) => siteHandlers.siteOffer(url, principal ? { principal } : {}),
    pageOf: (sha256) => updates.lookup({ sha256 }),
    offer: (id) => sites.offer(id),
    has: (sha256) => library.list().some((m) => m.sha256 === sha256),
    download: async (request, ctx) => {
      reserveSiteDownload(parts, request, ctx)
      return siteHandlers.downloadModel(request, ctx.principal ? { principal: ctx.principal } : {})
    },
  }))
    tools.register(tool)
  const collaboration = collaborationRoutes(parts, clients, !gateway ? options.keychain : undefined)
  const stopWatchingComponents = common.on('components', collaboration.componentsChanged)
  const colab = colabRoutes(parts, !gateway)
  const setAgentMode = modeSetter({
    standings,
    persons,
    ownActivity,
    preferences,
    inApp: desktopApp,
    open: () => session,
    hold: (key, own) => modeHeld(session, live, key, own),
    letLoose: (principal, name) => {
      const { account, device } = principal ?? {}
      if (gateway && account !== undefined && device)
        return gateway.ask('agentLetLoose', { account, device: { id: device.id, name: device.name }, name })
    },
  })
  const handlers = {
    ...agentRoutes(agent, parts, setAgentMode, (principal, agents) => modesHere(session?.modes, principal, agents)),
    ...documentRoutes(parts, takeNotice, agent),
    ...assetsRoutes(parts),
    ...projectRoutes(parts, setAgentMode, agent),
    ...target.runtimes(parts),
    ...bundleRoutes(parts, prepared),
    ...colab.handlers,
    ...filmHandlers,
    ...workprints,
    ...production.routes,
    ...batch,
    ...backendsRoutes(parts),
    ...pluginsRoutes(parts),
    ...modelsRoutes(parts),
    ...materialsRoutes(parts),
    ...downloadsRoutes(parts),
    ...filesRoutes(parts),
    ...firstRunRoutes(
      { ...parts, clients, sampleBoard: options.sampleBoard },
      { ...siteHandlers, unpack: (archive, by) => unpackProject(parts, archive, by) },
    ),
    ...deliveryRoutes(parts, prepared),
    ...logsRoutes(parts),
    ...machinesRoutes(parts),
    ...collaboration.handlers,
    ...askRoutes(parts),
    ...accessRoutes(parts),
    ...siteHandlers,
    ...viewRoutes(parts),
    ...activityRoutes(parts),
  } satisfies Handlers<typeof CALLS>
  const { calls, dispatch: answer } = target.bind(handlers, personal)
  // A member's page names paths from their own folder, and is answered so (`ownFolder.ts`).
  const answerPage = async (name: string, args: unknown, ctx: CallContext): Promise<unknown> => {
    const own = ownFolder(ctx.principal)
    if (!own) return answer(name, args, ctx)
    try {
      return shownResult(own, name, await answer(name, givenArgs(own, name, args), ctx))
    } catch (error) {
      throw shownError(own, error)
    }
  }
  const admin = bindCalls(
    ADMIN_CALLS,
    adminRoutes(
      parts,
      async () => session?.project.saved(),
      async () => ({
        unsaved: (await session?.unsaved()) ?? null,
        runs: (session?.runs.states() ?? []).map(({ state }) => ({ state })),
        ended: session?.endedByQuitting() ?? { runs: 0, billed: false },
        turns: (await agent.state(OWNER)).running.length,
        film: session?.films.job?.state === 'running' ? { kind: session.films.job.kind, cut: session.films.job.cut } : null,
        downloads: downloads().downloads.map(({ state }) => ({ state })),
      }),
      setAgentMode,
      colab.move,
      options.mcpLaunch,
    ),
  )

  const hint: Invoke = (entry, args, ctx) => pageAction(entry, args, ctx, views)
  const routes = actionRoutes({ answerPage, admin: admin.dispatch, gateway, serverAdmin, machines, hint, parts })
  const uploads = { image: importImage(parts), media: importMedia(parts) }
  const checkProject = (ctx: ToolContext) => {
    ctx.signal.throwIfAborted()
    if (ctx.session !== current()) throw new KernelError('conflict', '项目已切换')
  }
  registerGeneral(tools, (entry, args, ctx) => {
    checkProject(ctx)
    checkReach(entry, ctx)
    if (entry.source === 'page' || entry.source === 'shell') return hint(entry, args, ctx)
    if (entry.source === 'upload') {
      // A path can take time to read. Never deliver it to the project opened in the meantime.
      return importAction(entry, args, ctx, {
        image: (bytes) => {
          checkProject(ctx)
          return uploads.image(bytes)
        },
        media: (stream) => {
          checkProject(ctx)
          return uploads.media(stream)
        },
      })
    }
    return routes(entry, args, ctx)
  })

  const kernel: Kernel = {
    ...common,
    on(channel, listener, principal, request) {
      const relayed = serverAdmin?.on(channel, listener, principal, request)
      if (relayed) return relayed
      return common.on(channel, listener)
    },
    ...calls,
    files: null,
    jobs: null,
    workerClients: null,
    dispatch: answerPage,
    importImage: uploads.image,
    importMedia: uploads.media,
    uploadProject: uploadProject(parts),
    uploadPluginArchive: (body, ctx) => {
      if (!serverAdmin) return Promise.reject(new KernelError('not-found', '不在服务器上：从本机文件安装插件包'))
      return serverAdmin.putArchive(body, ctx)
    },
    connect: (client, principal) => {
      // A person opening the project on a server has what it carries read on the server's worker for them, if they may
      // change it: what the worker reads it keeps, as their request (`ReadOptions`).
      if (platform.server && refusal(principal, 'edit') === null) void carried.ensure(namedAccount(principal))
      return clients.connect(client, principal)
    },
    // While another project opens, none is, and nothing is there to undo.
    historyOf: (principal) => session?.history(actorOf(principal), accountOf(principal)) ?? {},
    personal,
    loadPerson: (account) => persons.load(account),
    ask: (request, signal) => asks.ask(request, signal),
    assetPath: (id) => session?.project.assetPath(id) ?? null,
    async filmPreview(id) {
      const opened = session
      if (!opened) return null
      const path = await previewPath(join(dataDir, 'film-cache'), opened.project.dir, id)
      return session === opened ? path : null
    },
    preview: (node) => session?.runs.preview(node) ?? null,
    pluginFile: (id, path) => plugins.pluginFile(id, path),
    pluginIcon: (id, path) => plugins.pluginIcon(id, path),
    async thumbnail(id, width) {
      const path = session?.project.assetPath(id)
      return path && isPictureAsset(id) ? thumbnailAt(id, path, width) : null
    },
    thumbnailAt,
    async libraryThumbnail(key, asset, width) {
      const path = projects.pictureOf(key, asset)
      return path ? thumbnailAt(asset, path, width) : null
    },
    uploadMaterial: (body) => materials.upload(body),
    materialFile: (hash) => materials.file(hash),
    materialThumbnail: (hash, width) => materials.thumbnail(hash, width),
    download: (id) => prepared.get(id),
    share: (id, key) => shares.open(id, key),
    authenticate: (token) => principals.verify(token),
    redeem: (code, name) => principals.redeem(code, name),
    onAccountRevoked(listener) {
      revokedAccounts.add(listener)
      return () => revokedAccounts.delete(listener)
    },
    mcp: (request, principal) => mcp.fetch(request, principal),
    skillFile: (path) => skills.file(path),
    saved: () => session?.flush() ?? Promise.resolve(),
    admin: (name, args) => admin.dispatch(name, args, {}),
    async close(next = () => undefined) {
      const { part, finish } = runtime.stopping(next)
      stopGateway?.()
      stopPersonNews()
      stopRevocations()
      stopQuestions?.()
      serverAdmin?.stop()
      colab.closing()
      stopWatchingComponents()
      await part('the collaboration', collaboration.close())
      await part('remote access', remote.close())
      await part('the share links', lanShare.close())
      runtime.stopMonitoring()
      // Nobody is left to answer, and a waiting timer would hold the process open for minutes.
      asks.cancel(() => true)
      await part('the agents', mcp.close())
      materialsNews.stop()
      // Before the plugins stop, whose importers tell the recipe of the file being read: it is not entered without one, but
      // read again at the next start.
      const materialsClosed = materials.close(() => indexer.close())
      // While the plugins still run, for what a platform answers to a request just sent.
      await part('the requests just sent', session?.hold())
      // The plugins and the machines stop first, so no backend hears its runs cancelled: they are kept and picked up at
      // the next start. The session closes in the same tick, before its runs hear their requests fail, so it keeps them
      // rather than forgetting them as failed.
      const disconnected = Promise.all([machines.close(), tunnels.closeAll()]).then(() => ssh.home.close())
      const stopped = plugins.stop()
      const closing = session?.close(true)
      // Each is waited for in its own part below; one that fails before then would be a failure nobody handles, which ends
      // the process there and then.
      for (const work of [disconnected, stopped]) work.catch(() => undefined)
      // These first: the rest can take longer than the 40 s the whole stop has (`stopping.ts`), as the scan of a slow drive
      // does. A lock left behind keeps other computers out.
      await part('the project', closing)
      await part('the project’s lock', locked?.unlock())
      // The project's runs ended with it, so a Colab task under way is giving its GPU back by now.
      await part('Google Colab', colab.close())
      await part('the plugins and their programs', stopped)
      if (runHistory) await part('the local engine timings', runHistory.saved())
      await part('the machines', disconnected)
      await part('the record of settings', ownActivity.saved())
      await finish(materialsClosed)
    },
  }

  // A person's own state changed, on a server perhaps at another kernel, or was first read here.
  const stopPersonNews = persons.on((account, rollback) => {
    colab.preferencesChanged()
    if (gateway && !rollback) {
      backends.reread(account)
      runtime.renameModelChoices()
    }
    emit('person', { account, settings: settings(account), preferences: preferences(account) })
  })
  /** Has the open project's owner see to the requests of people who may not open it any more; without any, nothing is asked. */
  const askPeople = () => {
    const of = session
    if (!gateway || !of?.hasRequests) return
    gateway.ask('people', {}).then(
      (people) => of.openTo(people),
      (error: unknown) => logs.add('kernel', 'warn', `could not tell who may open the project: ${String(error)}`),
    )
  }
  const stopGateway = gateway?.on((message) => {
    if (message.type === 'shutdown' && message.closed !== undefined) emit('closed', message.closed)
    if (message.type === 'revokeAccount') {
      askPeople()
      // Questions put to their pages end as those pages leave; those for them in particular end only with their access.
      if (message.closed !== undefined) {
        asks.cancel((ask) => ask.account === message.account)
        void session?.questions?.withdraw((q) => q.account === message.account, 'gone')
      }
      for (const listener of revokedAccounts) listener(message.account, message.closed)
    }
    if (message.type === 'server-closing') machines.closing({ at: message.at, reason: message.reason })
    if (message.type === 'cancelAccount') {
      const { account } = message
      // The turns first, so none puts a new question once the person's are cancelled.
      agent.stopAccount(account)
      asks.cancel((ask) => ask.account === account)
      void session?.questions?.withdraw((q) => q.account === account, 'stopped')
      session?.cancelAccount(account)
    }
    if (message.type === 'agentStopped') {
      const { account, accountName, agent, name, at } = message
      live.heardStopped({ actor: `external:${agent}`, name, account, accountName }, at)
    }
    if (message.type === 'agentMode')
      modeHeld(session, live, `external:${message.agent}`, message.mode).catch((error: unknown) =>
        logs.add('kernel', 'warn', `could not go by an agent's mode set elsewhere: ${messageOf(error)}`),
      )
    if (message.type !== 'rename') return
    const renamed = (async () => {
      const s = current()
      s.project.name = message.name
      await s.project.save(s.bus.document)
    })()
    renamed.then(
      () => gateway.answer(message.id),
      (error: unknown) => gateway.answer(message.id, error),
    )
  })

  const { busyChanged } = options
  if (busyChanged) {
    // Heard before the project opens, as the runs it picks up again count too.
    let busy: Busy = { runs: 0, turns: 0, films: 0, exports: [], unsaved: false }
    const tell = (change: Partial<Busy>) => {
      const now = { ...busy, ...change }
      if ((Object.keys(now) as (keyof Busy)[]).every((key) => now[key] === busy[key])) return
      busy = now
      busyChanged(now)
    }
    // Only the runs that go on with no one acting: one held from before a restart waits for its person to let it go,
    // and would keep an idle kernel running, and its place among the server's, for ever.
    const going = (r: { state: string; paused?: true }) => r.state === 'running' || (r.state === 'queued' && !r.paused)
    kernel.on('runs', (runs) => tell({ runs: runs.filter(going).length }))
    kernel.on('agent', (agent) => tell({ turns: agent.running.length }))
    kernel.on('filmJob', (job) => tell({ films: filmUnderWay(job) ? 1 : 0 }))
    projects.onExports((exports) => tell({ exports }))
    kernel.on('save', ({ state }) => {
      if (state !== 'saving') tell({ unsaved: state === 'failed' })
    })
  }

  await runtime.prepare()
  for (const { id, name, stoppedAt, lastStop } of principals.list()) {
    if (stoppedAt !== undefined) live.heardStopped({ actor: `external:${id}`, name }, stoppedAt)
    else live.wasStopped(`external:${id}`, lastStop)
  }
  await shares.load()
  if (!gateway) await projects.recoverRelocations()
  await carried.load()
  const notices = [await runtime.load()]
  const { projects: chosen, lastProject: last, recentProjects: recent = [], projectNames = {} } = persons.get(OWNER)
  const { own } = workspace
  /** Has new projects go to this kernel's own folder until the next start rather than to `folder`, which `why` keeps from it. */
  const leaveFolder = (folder: string, why: string) => {
    workspace.projects = own
    logs.add('kernel', 'warn', `new projects go to ${own}, not the projects folder ${folder}: ${why}`)
    notices.push(`${folderGone(folder)}，新项目先放在默认文件夹`)
  }
  if (chosen) {
    try {
      // Gone with the projects in it, its disk not mounted say, it is not made again. Where the disk mounts on it, it
      // is there and empty meanwhile, and what is made in it now would be hidden once the disk is back.
      if (!(await folderThere(chosen))) leaveFolder(chosen, 'it is not there')
      else if (recent.some((dir) => dirname(dir) === resolve(chosen)) && (await readdir(chosen)).length === 0)
        leaveFolder(chosen, 'it is empty, though projects opened from it are remembered')
      else workspace.projects = chosen
    } catch (error) {
      leaveFolder(chosen, messageOf(error))
    }
  }
  /**
   * Opens the project a start begins in: the last one, else the default one, else a new one. One that does not open
   * counts as not there, whatever keeps it, or the app would not start at all while a disk is away or another computer
   * has the project open. Only what keeps a new project from this kernel's own folder too is thrown.
   */
  const openFirst = async (): Promise<void> => {
    if (last) {
      const name = projectNames[last] ?? basename(last)
      try {
        // Opened without its project.json, the folder would become a new, empty project under the name of theirs.
        if (await hasProject(last)) return await openProject(last, basename(last), OWNER)
        logs.add('kernel', 'warn', `could not find the last project ${last}`)
        notices.push(`找不到上次的项目「${name}」`)
      } catch (error) {
        logs.add('kernel', 'warn', `could not reopen ${last}: ${messageOf(error)}`)
        notices.push(saying(`无法打开上次的项目「${name}」`, error))
      }
    }
    for (;;) {
      const first = workspace.dirOf(NEW_PROJECT)
      try {
        // Unless it is the very one that did not open, the default project is the first the app made.
        if (first !== last && (await hasProject(first))) return await openProject(first, NEW_PROJECT, OWNER)
      } catch (error) {
        logs.add('kernel', 'warn', `could not open the default project ${first}: ${messageOf(error)}`)
      }
      try {
        const made = await projects.make(OWNER, version)
        return await openProject(made, basename(made), OWNER)
      } catch (error) {
        if (workspace.projects === own) throw error
        leaveFolder(workspace.projects, messageOf(error))
      }
    }
  }
  // Before the project opens, so a run it picks up on a machine finds that machine's backends.
  await machines.sync()
  if (options.project === undefined) await openFirst()
  else {
    await openProject(options.project, basename(options.project), OWNER)
    // The gateway may know it only by the folder it was registered at.
    void gateway
      ?.ask('renamed', { name: current().project.name })
      .catch((error: unknown) => logs.add('kernel', 'warn', `could not tell the gateway the project's name: ${messageOf(error)}`))
  }
  notice = notices.filter((said) => said !== undefined).join('；') || undefined
  const { sharesChanged } = options
  // Set by `openProject` above, which the narrowing of `session` cannot see.
  const started = session as Session | null
  askPeople()
  if (sharesChanged && started) {
    const project = started.project.dir
    let told: string | undefined
    const tell = () => {
      const ids = shares.list(project).map((share) => share.id)
      // Views and likes change a share too, and would tell the same ids again.
      if (ids.join() === told) return
      told = ids.join()
      sharesChanged(ids)
    }
    tell()
    kernel.on('shares', tell)
  }

  const launch = await runtime.discover()
  if (hasMaterials) await materials.open()
  updates.start()
  void projects
    .sweep()
    .catch((error: unknown) =>
      logs.add('kernel', 'warn', `could not look for what moving projects left: ${error instanceof Error ? error.message : String(error)}`),
    )
  void unfinished.clear().catch((error: unknown) => logs.failed('could not clear what was left unfinished', error))
  // The kernel serves this machine all the same, and the error says why the network is not.
  await remote
    .start()
    .catch((error: unknown) =>
      logs.add('kernel', 'error', `could not serve the network: ${error instanceof Error ? error.message : String(error)}`),
    )
  await lanShare
    .start()
    .catch((error: unknown) =>
      logs.add(
        'kernel',
        'error',
        `could not serve share links on the local network: ${error instanceof Error ? error.message : String(error)}`,
      ),
    )

  launch()
  return kernel
}
