/**
 * The kernel: the open project, its runs, the plugins and the runtimes they share, as one object with the calls and
 * events of `Api`. It knows nothing of how it is reached: `serve` puts it on HTTP, tests call it in-process.
 *
 * This file only assembles: it builds the parts once and serves the calls from one route module per domain
 * (`routes/<domain>.ts`), so a new domain adds a line here rather than code.
 */
import { SKILLS_DIR } from '@picreation/agent/skills'
import type { DownloadRequest, LoginProvider, LogLevel, ModelEntry } from '@picreation/plugin-api'
import { SYSTEM_PROMPT, type AgentModels } from '@picreation/agent'
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { APP_MANIFEST, APP_NODE_TYPES } from './appManifest'
import { randomBytes, randomUUID } from 'node:crypto'
import type { AgentStandings } from './agentModes'
import { modeHeld, modeSetter, modesHere } from './modeSetter'
import { AgentService } from './agentService'
import { Ask } from './ask'
import { accountOf, actorOf, namedAccount, OWNER, Principals, refusal } from './auth'
import { Backends } from './backend'
import { Carried, sourceModels } from './carried'
import { Clients } from './clients'
import { codec } from './codec'
import { Components } from './components'
import { Contributions } from './contributions'
import { envProxy } from './download'
import { Downloads } from './downloads'
import { FileStore } from './fileStore'
import { EditSteps } from './editSteps'
import { embeddedPrompt } from './embedded'
import { ownFfmpeg, workerFfmpeg } from './film/ffmpeg'
import { FORMAT } from './formats'
import { GpuArbiter } from './gpu/arbiter'
import { runFailure } from './gpu/fixes'
import { GpuMonitor } from './gpu/monitor'
import { Gpu, probeProcesses } from './gpu/probe'
import { ImageFormats } from './imageFormats'
import { KeptRuns } from './keptRuns'
import { dropProjectFiles, moveProjectFiles } from './projectFiles'
import { KeptSources } from './keptSources'
import { OwnActivity } from './ownActivity'
import { Live } from './live'
import { Logs } from './logs'
import { MachineDrafts, nodeRelease, probeTargets } from './machines/adding'
import { makeBundle, serverRelease, type Bundle } from './machines/bundle'
import { LEDGER, Ledger } from './ledger'
import { projectCharge } from './machines/billing'
import { backoff, Machines } from './machines/machines'
import { MachineModels } from './machines/models'
import { SshHome } from './machines/ssh'
import { freePort } from './machines/sshTransport'
import { MachineServing } from './machines/serving'
import { ServerTunnels } from './machines/tunnels'
import { ffmpegIndexers, type FfmpegRuns } from './materials/ffmpeg'
import { Materials } from './materials/materials'
import { IndexerProcess } from './materialsIndexer'
import { mcpHandler } from './mcp/server'
import { skillsIn } from './mcp/skills'
import { ModelLibrary } from './modelLibrary'
import { expand } from './net/mirrors'
import { RuleFiles } from './net/rules'
import { Net } from './net/service'
import { NodeTypes } from './nodeTypes'
import { lockProject } from './lock'
import { openSession } from './openSession'
import { GatewayPersons, PrefsPersons } from './person'
import { personalViews, type Personal } from './personal'
import type { GatewayLink, WorkerLink } from './gatewayLink'
import type { KernelParts, Leaving } from './parts'
import { givenArgs, ownFolder, shownError, shownResult } from './ownFolder'
import { Grants } from './permissions'
import { CATALOG_URL, PluginCatalog } from './pluginCatalog'
import { personalCredentials, PluginManager } from './pluginManager'
import { ProcessSupervisor, runSpecSchema } from './processes'
import { PrefsStore } from './prefs'
import { ASSETS, folderGone, folderThere, namesIn, PROJECT_FILE, refuseMissing } from './project'
import { hasProject, holdsProject, Projects } from './projects'
import { ProviderHealth } from './providerHealth'
import { PythonEnvs } from './pythonEnvs'
import { LAN_SHARE, Remote, type Listener } from './remote'
import { RequestFolders } from './requestFolders'
import { bindCalls } from './routes'
import { agentRoutes } from './routes/agent'
import { assetsRoutes, importImage, importMedia } from './routes/assets'
import { backendsRoutes } from './routes/backends'
import { bundleRoutes, unpackProject, uploadProject } from './routes/bundle'
import { colabRoutes } from './routes/colab'
import { filmRoutes } from './routes/film'
import { componentsRoutes } from './routes/components'
import { deliveryRoutes, PreparedDownloads, type Download } from './routes/delivery'
import { documentRoutes } from './routes/document'
import { askRoutes } from './routes/ask'
import { accessRoutes } from './routes/access'
import { adminRoutes } from './routes/admin'
import { ADMIN_CALLS, type McpLaunch, type TlsFiles } from './shared/admin'
import type { Principal } from './shared/auth'
import { applyNet, downloadsRoutes } from './routes/downloads'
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
import { thisMachine } from './runtimes'
import { shownWith } from './said'
import {
  keyFile,
  keychainVault,
  peopleVaults,
  personFolder,
  PERSON_FILES,
  vaultWithoutKeychain,
  type Keychain,
  type SecretStore,
  type Vault,
} from './secrets'
import type { Session } from './session'
import { ServerAdmin } from './serverAdmin'
import { Shares, type Access } from './shares'
import { siteReader } from './sites/reader'
import { SiteRegistry } from './sites/registry'
import { siteTools } from './sites/tools'
import { SiteUpdates } from './sites/updates'
import { SpendGate } from './spend'
import type { AskAnswer, AskRequest } from './shared/ask'
import {
  CALLS,
  type Api,
  type BackendInfo,
  type Channel,
  type Events,
  type History,
  type LostTasks,
  type Preferences,
  type Session as SessionInfo,
  type Settings,
} from './shared/api'
import { filmUnderWay } from './shared/filmExport'
import { isPictureAsset, runnableModels } from './shared/image'
import { statusProblem } from './shared/http'
import { materialsCalls } from './shared/calls/materials'
import type { DownloadsState, NetSettings } from './shared/models'
import type { FirstRunInfo } from './shared/firstRun'
import { onHosts } from './shared/sites'
import { newPictureRecipe } from './shared/standing'
import { DEFAULT_NET, defaultPreferences, defaultSettings, renamedDefault } from './shared/prefs'
import { KernelError, type CallContext, type Handlers } from './shared/rpc'
import { THUMB_WIDTHS, type ThumbWidth } from './shared/thumbs'
import { thumbnails } from './thumbs'
import { uprightCopies } from './upright'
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
import { registerFilmTools } from './tools/film'
import { registerRunTools } from './tools/run'
import { ToolRegistry } from './tools/registry'
import { registerStoryTools } from './tools/storySuggestions'
import { Views } from './views'
import {
  atMostEvery,
  idsKey,
  listedByWorker,
  personPlugins,
  serverViews,
  sweepTakeovers,
  workerDispatch,
  workerNaming,
  workerRoutes,
  viewerOf,
} from './worker'
import { CarriedModels, carriedTo } from './workerCarried'
import { WorkerClients } from './workerClients'
import { WorkerJobs } from './workerJobs'
import { DownloadRequests } from './workerRequests'
import { GpuRate } from './workerRate'
import { WorkerUsage } from './workerUsage'
import { haltMachine, IdleShutdown, underway } from './idleShutdown'
import { NEW_PROJECT } from './shared/calls/project'
import { messageOf, saying } from './shared/reason'
import { workerCalls, type RequestedDownload } from './shared/calls/worker'
import { SERVER_MACHINE } from './shared/calls/machines'
import { Unfinished } from './unfinished'
import { recordInstall, Workspace } from './workspace'

interface CommonOptions {
  /** Where the kernel keeps preferences, thumbnails, runtimes, installed plugins and the plugins' own data. */
  dataDir: string
  /** The plugins that come with the app: they can be turned off but not removed. */
  builtInPlugins?: string
  /** More folders of plugins, such as ones being developed. */
  pluginDirs?: string[]
  /**
   * The project bundle of the sample board that comes with the app, which the first run offers to open as a project of
   * its own; without it none is offered.
   */
  sampleBoard?: string
  /** The folder of the `ffmpeg` and `ffprobe` that came with the app, used before any other on the machine. */
  ffmpeg?: string
  /** Lets `installPlugin` install from a folder or an archive. */
  allowUnlistedPlugins?: boolean
  /**
   * Where the plugin catalog is read from, a URL or a path. Without it the kernel reads none and uses the copy it kept;
   * the CLI always gives one, CATALOG_URL unless `--plugin-catalog` says otherwise.
   */
  pluginCatalog?: string
  /**
   * The PEM public key catalogs are checked with instead of the publisher's, as tests do with a catalog they sign.
   * Whoever starts the kernel can already run unlisted code with `pluginDirs`, so this trusts no one more.
   */
  pluginCatalogKey?: string
  /** The app's version, written into every project saved and shown to the user. */
  version: string
  /** Loads the built-in demo backend, which tests make pictures with; no user meets it otherwise. */
  fakeBackend?: boolean
  /** The built-in agent's models instead of those of the login providers, as tests do with a scripted one. */
  agentModels?(providers: readonly LoginProvider[]): AgentModels
  /** Where plugins' credentials are kept; an encrypted file in `dataDir` unless `keychain` is given. Tests pass their own. */
  secrets?: SecretStore
  /** The desktop app started it, whose main process alone has an agent go by 全部放行, as its pages may not (`modeSetter.ts`). */
  desktopApp?: boolean
  /** The OS keychain the shell offers, which the secrets are then kept with (`keychainVault`). */
  keychain?: Keychain
  /**
   * The file the vault's key is kept in (`keyFile`) instead of one made from this machine, for a server whose data
   * outlives its container; without a keychain only.
   */
  vaultKey?: string
  /**
   * Serves the people a server's gateway names (`ServeOptions.principalHeader`): a question for no one in particular is
   * refused, as it would reach people it is not about.
   */
  principalHeader?: boolean
  /**
   * With `principalHeader`, the folder each person's own is in: their saved keys and agent logins are kept in
   * `<people>/<account>/vault/`, which every kernel of the server writes. Without it a server keeps no one's keys.
   */
  people?: string
  /**
   * The project this kernel opens at start and the only one it opens, as a server runs a kernel per project: opening
   * another is refused, rather than switching the project under everyone else at its pages.
   */
  project?: string
  /**
   * Hears what is under way whenever that changes, so that a server keeps the kernel up meanwhile, and a project that is
   * exported where it is.
   */
  busyChanged?(busy: Busy): void
  /** With `project`, hears the ids of its share links once it is open and whenever they change, as a server routes them. */
  sharesChanged?(ids: string[]): void
  /** The name of the server whose gateway started the kernel, which its pages show (`Session.server`). */
  serverName?: string
  /**
   * The free bytes of its disk below which a worker takes no new job and no download a kernel client starts, and a
   * project's kernel exports no film, as a server's gateway sets it: the disk holds everyone's projects too.
   */
  diskFloor?: number
  /**
   * The server's gateway that started the kernel, with `project`: it keeps each person's own state (`GatewayPersons`)
   * and the projects, so opening, making and trashing one goes to it, and opening another is going to that one's page.
   */
  gateway?: GatewayLink
  /**
   * The kernel's built folder (`dist/`) it runs from, which the worker bundle for remote machines is made of; without
   * it, as when run from source, no machine can be set up over SSH.
   */
  kernelDist?: string
  /**
   * The launch token: the owner's, which opens everything and never expires. A kernel that is never served needs none;
   * it then makes one that only its own process knows.
   */
  token?: string
  /**
   * The path every route is served under and every address the kernel hands out starts with, beginning and ending with
   * `/` (see `basePath`); `/` when not given. A server gives each project's kernel its own, `/p/<project>/`.
   */
  base?: string
  /** Hears the proxy the user set (empty for none) at start and whenever it changes, so the shell can use it too. */
  proxyChanged?(proxy: string): void
  /**
   * Opens a listener that serves `kernel` to a network on `host` and `port`, over HTTPS with `tls`, when remote access
   * is turned on, or its share links alone (`sharesOnly`) when share links on the local network are; `serve` does it.
   * With `nextFree`, a taken port is no failure: it listens on the next free one above it. Without it neither can be
   * turned on.
   */
  listen?(kernel: Kernel, host: string, port: number, tls: TlsFiles | null, sharesOnly: boolean, nextFree: boolean): Promise<Listener>
  /**
   * How an external agent's MCP client reaches this kernel once it is served, which an agent's token is made with so
   * the settings can show configs that work as copied; asked for only by a call of the admin channel.
   */
  mcpLaunch?: () => McpLaunch
}

/**
 * What goes on in a kernel with no one acting: how many runs, queued or running, agent turns and film jobs, and the
 * folder of the project each export reads. `unsaved`, the last changes could not be written, which is tried again.
 */
export type Busy = Record<'runs' | 'turns' | 'films', number> & { exports: string[]; unsaved: boolean }

export type KernelOptions = CommonOptions &
  (
    | {
        /** Where new projects go until the user picks another folder. */
        projectsDir: string
        worker?: false
        /**
         * The worker of the server this kernel runs on, for a server's gateway (`principalHeader`), reached at `url` as a
         * kernel client of it with `token`: everything runs there, on its one machine, 服务器. The kernel installs no
         * runtimes or Python environments, scans no model folders, watches no GPU and adds no machine of its own. It runs
         * only the plugins the worker lists for it (`personPlugins`), each at its first call. With `admin`, its line to
         * the gateway, which holds the worker's admin's token, an owner's page administers the worker (`serverAdmin.ts`).
         */
        clientOf?: { url: string; token: string; admin?: WorkerLink }
      }
    | {
        /**
         * Runs as a worker (see `worker.ts`): no project is opened, only the calls `workerDispatch` lets through are
         * answered, the requests' folders are kept under `<data>/requests`, and `files` is its store.
         */
        worker: true
        projectsDir?: never
        clientOf?: never
        /**
         * Never shuts its machine down, whoever asks: a server several people use stays up, as the owner set it up;
         * no way to halt the machine is made at all.
         */
        noHalt?: boolean
      }
  )

export interface Kernel extends Api {
  /**
   * Listens to one channel as a stream of `principal` hears it, in the request a server's gateway named `request`: an
   * owner's hears what a server's worker says on the channels its kernel relays (`serverAdmin.ts`), and everyone else
   * the kernel's own.
   */
  on<C extends Channel>(channel: C, listener: (payload: Events[C]) => void, principal?: Principal, request?: string): () => void
  readonly version: string
  /** The path it is served under, `KernelOptions.base`. */
  readonly base: string
  /** A worker's file store, `<data>/store`; null for a kernel that is not a worker, which `serve` gives no files routes. */
  readonly files: FileStore | null
  /** A worker's jobs, journaled in `<data>/jobs`; null for a kernel that is not a worker. */
  readonly jobs: WorkerJobs | null
  /** A worker's clients besides the owner's computer (`workerClients.ts`); null for a kernel that is not a worker. */
  readonly workerClients: WorkerClients | null
  /** Answers a call that came over HTTP, by name, with its arguments as they arrived; the calls above go through it too. */
  dispatch(name: string, args: unknown, ctx: CallContext): Promise<unknown>
  /** The file of one of the open project's assets; null for anything that is not an asset id. */
  assetPath(id: string): string | null
  /** Streams an uploaded project asset without buffering a movie in kernel memory. */
  importMedia(body: AsyncIterable<Uint8Array>): Promise<string>
  /**
   * Sends a plugin archive, the body of `POST /plugin-archive` from an owner's page, to the worker of the server the
   * kernel runs on; answers the source `installPlugin` takes for it. Refused where there is no such worker.
   */
  uploadPluginArchive(body: AsyncIterable<Uint8Array>, ctx: CallContext & { principal: Principal }): Promise<string>
  /** Keeps a project bundle, the body of `POST /projects/import`, for `importProject`; returns its upload id. */
  uploadProject(body: AsyncIterable<Uint8Array>): Promise<string>
  /**
   * Counts the page `client` as there while its event stream is open; returns what to call when the stream closes.
   * A page's last stream closing ends the questions put to it. `principal` holds the token it opened the stream with.
   */
  connect(client: string, principal: Principal): () => void
  /** The steps `principal`'s undo and redo would take now, which an update names to them. */
  historyOf(principal: Principal): History
  /** A `person` channel's news as the stream of `hearer` gets it (`personal.ts`). */
  personal: Personal
  /** Has the person `account`'s own state at hand, which a server's gateway keeps, before they are served. */
  loadPerson(account: string): Promise<void>
  /** Asks the person at a page, as the kernel's own services do; see `Ask.ask`. */
  ask(request: AskRequest, signal?: AbortSignal): Promise<AskAnswer>
  /** A WebP of an asset `width` pixels wide at most, made on first use and kept; null when the project has no such asset. */
  thumbnail(id: string, width: ThumbWidth): Promise<Uint8Array | null>
  /** The newest preview PNG of a running picture; null when it is not running or has none yet. */
  preview(node: string): Uint8Array | null
  /** The file `GET /plugins/<id>/ui/<path>` serves; null when there is none or the page may not load it (`PluginManager.pluginFile`). */
  pluginFile(id: string, path: string): Promise<string | null>
  /** The file `GET /plugins/<id>/icons/<path>` serves; null when the plugin may not show it (`PluginManager.pluginIcon`). */
  pluginIcon(id: string, path: string): Promise<string | null>
  /** A download readied by `prepareDownload`: its file name and type, and a way to send it; null once it expired. */
  download(id: string): Download | null
  /** What a share link opens, when `key` is its key; null otherwise. */
  share(id: string, key: string): Access | null
  /** A WebP of the picture `asset` in the file at `path`, as `thumbnail` makes and keeps them. */
  thumbnailAt(asset: string, path: string, width: ThumbWidth): Promise<Uint8Array | null>
  /** A WebP of a picture of the project `key` names in the last `listProjects`, as `thumbnail` makes; null for any other. */
  libraryThumbnail(key: string, asset: string, width: ThumbWidth): Promise<Uint8Array | null>
  /** Keeps a file, the body of `POST /materials`, for `addMaterials`; returns its upload id. */
  uploadMaterial(body: AsyncIterable<Uint8Array>): Promise<string>
  /** The file `hash` of 素材库 and the media type it is served as (`Materials.file`). */
  materialFile(hash: string): ReturnType<Materials['file']>
  /** A WebP of a file of 素材库 (`Materials.thumbnail`). */
  materialThumbnail(hash: string, width: ThumbWidth): ReturnType<Materials['thumbnail']>
  /** Who holds `token`, the launch token or one made since; null for an unknown, revoked or expired one. */
  authenticate(token: string): Principal | null
  /** Redeems a pairing code for a device's token; null for a code that is wrong, used, void or expired. */
  redeem(code: string, name: string): Promise<{ principal: Principal; token: string } | null>
  /** Hears the id of each token revoked, at once. */
  onRevoke(listener: (id: string) => void): () => void
  /**
   * Hears each person a server's gateway changed the rights of in the project (`revokeAccount`), whose streams must
   * end; with `closed`, why they may no longer open it.
   */
  onAccountRevoked(listener: (account: string, closed?: string) => void): () => void
  /** Answers a request to `/mcp` of the agent `principal`, whose token `serve` has checked (see `mcp/server.ts`). */
  mcp(request: Request, principal: Principal): Promise<Response>
  /** A file of the skills agents are offered over MCP, for `GET /skills/<path>`; see `Skills.file`. */
  skillFile(path: string): Promise<Uint8Array | null>
  /** Adds a line of the kernel's own to the app's log, where the user reads what went wrong. */
  log(level: LogLevel, message: string): void
  /** Resolves once the log's file has every line so far. */
  logged(): Promise<void>
  /** Resolves once the open project is saved as it is, with its runs and what was spent, or could not be. */
  saved(): Promise<void>
  /**
   * Answers a call of the admin channel (`ADMIN_CALLS`), by name, with its arguments as they arrived. Not a page call:
   * `serve` takes it only from this machine with the admin secret.
   */
  admin(name: string, args: unknown): Promise<unknown>
  /** Stops the plugins and waits for the last save, telling `next` each part before it waits for it. */
  close(next?: (part: string) => void): Promise<void>
}

/** How often, in ms, the kernel asks whether the runtimes it downloaded have newer versions. */
const COMPONENT_CHECK_MS = 6 * 60 * 60 * 1000
/** How often a worker removes what it keeps no longer: acknowledged jobs, files no job names, puts left half done. */
const SWEEP_MS = 60 * 60 * 1000
/** The built-in plugin that brings the demo backend tests make pictures with. */
const FAKE_PLUGIN = 'picreation.fake-backend'
/** How often, in ms, a worker tells its clients what its people see of it, at most. */
const SERVER_EVERY_MS = 1000
/** How often, in ms, pages are told how 素材库 stands, at most: adding a folder of pictures changes it for each. */
const MATERIALS_EVERY_MS = 1000
/** How long a person's download waits for the server's worker to answer before they hear it cannot be reached. */
const SERVER_REACH_MS = 60_000
/** How long a platform that keeps jobs may take to number one before a person who opens another project is asked to wait. */
const NUMBERED_MS = 1000
/** How long that question waits for them, or for the platform's answer. */
const ANSWERED_MS = 5 * 60_000
const RUNTIMES_OWNED = '服务器的运行环境由所有者管理'
const MACHINES_OWNED = '服务器由所有者管理'
const NO_MATERIALS = '不支持：服务器上还不能使用素材库'
/**
 * The calls a kernel that runs on a server's worker refuses, and why: the runtimes are the worker's, its one machine
 * is the server, which only its owner sets up, and a library of one person's is not the project's to open.
 */
const SERVER_OWNED = {
  componentInstall: RUNTIMES_OWNED,
  componentRemove: RUNTIMES_OWNED,
  componentCheck: RUNTIMES_OWNED,
  envInstall: RUNTIMES_OWNED,
  envCancel: RUNTIMES_OWNED,
  envRemove: RUNTIMES_OWNED,
  envRepair: RUNTIMES_OWNED,
  envRollback: RUNTIMES_OWNED,
  gpuFree: RUNTIMES_OWNED,
  machinesAdd: MACHINES_OWNED,
  machinesRemove: MACHINES_OWNED,
  machinesRename: MACHINES_OWNED,
  machineParse: MACHINES_OWNED,
  machineScan: MACHINES_OWNED,
  machineTrust: MACHINES_OWNED,
  machineProbe: MACHINES_OWNED,
  machineInstall: MACHINES_OWNED,
  machineSettings: MACHINES_OWNED,
  machineKeep: MACHINES_OWNED,
  machineShutdown: MACHINES_OWNED,
  machineJobs: MACHINES_OWNED,
  machineRestartEngine: MACHINES_OWNED,
  machineServe: MACHINES_OWNED,
  machineOwnerInvite: MACHINES_OWNED,
  machineServerUpdate: MACHINES_OWNED,
  ...Object.fromEntries(Object.keys(materialsCalls).map((name) => [name, NO_MATERIALS])),
} satisfies Partial<Record<keyof typeof CALLS, string>>

/**
 * Each person's vault on a server, by account. `OWNER` there is no one's account, only an in-process caller's, and gets
 * none, as everyone does on a server given no folder of people.
 */
function peopleOf(people: string | undefined): (account: string) => Vault | null {
  if (people === undefined) return () => null
  const vaults = peopleVaults(people)
  return (account) => (account === OWNER ? null : vaults(account))
}

/**
 * Opens the project used last (when it does not open, the default one or a new one) and returns the kernel. The plugins
 * start after it returns, so serving the page is never held up by a plugin. Rejects when no project can be opened at all.
 */
export async function createKernel(options: KernelOptions): Promise<Kernel> {
  const { dataDir, version, base = '/', diskFloor = 0 } = options
  const temp = join(dataDir, 'temp')
  const clientOf = options.worker ? undefined : options.clientOf
  // A worker opens no project, so it never makes this folder.
  const workspace = new Workspace(options.projectsDir ?? join(dataDir, 'projects'), join(dataDir, 'prefs.json'))
  const prefs = new PrefsStore(workspace)
  const { gateway } = options
  /** Whether it keeps the library of materials of the person at this computer. */
  const hasMaterials = !gateway && !clientOf && !options.worker
  const persons = gateway ? new GatewayPersons(new PrefsPersons(prefs), gateway) : new PrefsPersons(prefs)
  const listeners = new Map<Channel, Set<(payload: never) => void>>()
  const revokedAccounts = new Set<(account: string, closed?: string) => void>()
  const emit = <C extends Channel>(channel: C, payload: Events[C]) => {
    for (const listener of listeners.get(channel) ?? []) (listener as (payload: Events[C]) => void)(payload)
  }
  /** The plugins a worker lists for the kernels on its server (`personPlugins`). */
  const personsNow = () =>
    personPlugins({ plugins: plugins.info().plugins, contributions, backends, settings: (id) => prefs.value.plugins?.[id] ?? {} })
  /** What a worker last told its clients it lists for them, but for the backends' catalogs, which change often. */
  let toldPersons = ''
  /** Tells a worker's clients when what it lists for them changed, as they then ask again; a kernel that is no worker tells none. */
  const tellPersons = () => {
    if (!options.worker) return
    const now = JSON.stringify(personsNow().map(({ catalogs: _catalogs, ...plugin }) => plugin))
    if (now === toldPersons) return
    toldPersons = now
    emit('pluginsChanged', null)
  }

  let session: Session | null = null
  /** The folder of the project this kernel holds the lock of, the open one, and how to let go of it. */
  let locked: { dir: string; unlock: () => Promise<void> } | null = null
  // A worker's outputs outlive a restart, as its client may fetch them later, and sit on the data folder's disk.
  const requests = await RequestFolders.create(options.worker ? join(dataDir, 'requests') : undefined)
  const files = options.worker ? new FileStore(join(dataDir, 'store'), () => idle?.activity()) : null
  const usage = options.worker ? new WorkerUsage(join(dataDir, 'usage.jsonl'), (what, error) => logs.failed(what, error)) : null
  // Its clients read the rate again with the server's state, which they ask for when told it changed.
  const gpuRate = options.worker ? new GpuRate(join(dataDir, 'gpu-rate.json'), () => serverNews?.changed()) : null
  const workerClients = options.worker ? new WorkerClients(dataDir) : null
  // Its clients ask again what their people asked for once told the server's state changed.
  const requested = options.worker ? new DownloadRequests(join(dataDir, 'download-requests.json'), () => serverNews?.changed()) : null
  // Its clients hear the backends again once someone brings a model, or the owner decides on one, as it is listed anew to each.
  const carriedModels = options.worker
    ? new CarriedModels(join(dataDir, 'carried-models.json'), () =>
        emit('backend', listedByWorker(backends.info(OWNER), library.list(), shown)),
      )
    : null
  // A worker's clients know a choice of no file by an id that holds none of its paths, the same after a restart.
  const naming = options.worker ? workerNaming(await idsKey(dataDir)) : undefined
  /**
   * The folders whose names say whose they are: the computer's owner's, its data and temp, and once the library and the
   * plugins are there, theirs.
   */
  let ownFolders = () => [homedir(), dataDir, tmpdir()]
  /** An engine's words as the log keeps them and a worker tells them to its clients and its owner. */
  const shown = shownWith(() => ownFolders())
  // Made before the GPU's arbiter, which tells it whose turn it is, and given the backends, made later, when it runs a job.
  const jobs = files
    ? new WorkerJobs({
        dir: join(dataDir, 'jobs'),
        store: files,
        run: (backend, request, call, take) => backends.run(backend, request, call, take),
        // The owner's own jobs, the admin's, run any model; a kernel client's as the owner decided on its workflow.
        refused: (backend, model, account) => (account.id === OWNER ? undefined : carriedModels?.refusal(backend, model)),
        pluginOf: (backend) => backends.pluginOf(backend),
        processorOnly: (backend, model) => backends.processorOnly(backend, model),
        turn: () => gpuArbiter.holders().find((holder) => holder.busy)?.plugin,
        now: Date.now,
        log: (message) => logs.add('kernel', 'warn', message),
        failed: (what, error) => logs.failed(what, error),
        told: shown,
        activity: () => {
          idle?.activity()
          serverNews?.changed()
        },
        ended: (line) => usage?.record(line),
      })
    : null
  const idle = jobs
    ? new IdleShutdown({
        file: join(dataDir, 'idle.json'),
        busy: () =>
          underway({
            jobs: jobs.busy(),
            uploads: files?.putting ?? 0,
            downloads: queue.list(),
            components: components.list(),
            envs: envs.list(),
          }),
        now: Date.now,
        ...(options.worker && options.noHalt
          ? {}
          : {
              // Tests and the E2E run workers with the fake backend on the developer's own computer, which must stay on.
              halt: options.fakeBackend
                ? async () => logs.add('kernel', 'info', 'a test worker does not shut its computer down')
                : haltMachine,
            }),
        changed: (state) => emit('idle', state),
        log: (message) => logs.add('kernel', 'info', message),
      })
    : null
  /** Something the user should hear about when a page first loads, such as why their last project did not open. */
  let notice: string | undefined
  let lostTasks: LostTasks | undefined

  const logs = new Logs((batch) => emit('log', batch), {
    file: join(dataDir, 'logs', 'kernel.log'),
    shown,
    consoleKept: options.worker === true,
  })
  const mirrorRules = new RuleFiles((problem) => logs.add('kernel', 'warn', `left out a mirror rule: ${problem}`))
  const nodeTypes = new NodeTypes(APP_NODE_TYPES)
  const sites = new SiteRegistry((problem) => logs.add('kernel', 'warn', `left out a model site: ${problem}`))
  const contributions = new Contributions(APP_MANIFEST, (state) => {
    nodeTypes.declare(contributions.list('nodeTypes'))
    emit('contributions', state)
    library.declarationsChanged()
    mirrorRules.read(contributions)
    network.rulesChanged()
    sites.read(contributions)
    agent.read(contributions)
    // The server's environments are built on its worker.
    if (!clientOf)
      envs
        .read(contributions)
        .catch((error: unknown) =>
          logs.add('kernel', 'error', `could not read the Python environments: ${error instanceof Error ? error.message : String(error)}`),
        )
  })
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
  // The agent's choices, and what a machine's rate is shown against, are the owner's: the machine and its agent are.
  const ownerPreferences = () => preferences(OWNER)
  // Backends, the library and the queue tell the plugins of changes, and the plugins are built from them, so these
  // closures reach `plugins`, which is built before any of them is called.
  const health = new ProviderHealth(() => emit('plugins', plugins.info()))
  const [thumbDir, uprightDir] = [join(dataDir, 'thumbs'), join(dataDir, 'upright')]
  const upright = uprightCopies(uprightDir)
  const backends = new Backends(
    (plugin, account) => plugins.credentialsOf(plugin, account),
    (info) => {
      emit('backend', options.worker ? listedByWorker(info, library.list(), shown) : info)
      // Where each engine stands is in what the server's people see of it.
      serverNews?.changed()
      // A plugin's backends say they run in the cloud only once its process reports.
      tellPersons()
      // A model's id follows its file once the library knows the file, as each backend reports it or the file is hashed.
      session?.renameModels()
      session?.pluginsChanged()
      jobs?.offersChanged()
      renameDefaultModel()
      // A download that finished shows here once the library has its file and a backend offers it.
      session?.fillRefs(info, library.list())
      // A backend that now says what it offers may lack a model the open project carries the file of.
      void carried.ensure()
    },
    requests,
    health,
    (backend) => prefs.value.engineUpdates?.[backend] ?? 'notify',
    // On a server a call that names no one is no one's, and signs in with no one's keys.
    options.principalHeader ? null : OWNER,
    (plugin, message) => logs.add(plugin, 'warn', message),
    naming,
    // A worker may run where sharp does not load, and its clients hand it pictures that are upright.
    options.worker ? undefined : upright,
    shown,
  )
  const settings = (account: string): Settings => ({
    ...defaultSettings(runnableModels(backends.info(account))),
    ...persons.get(account).settings,
  })
  /**
   * Each person's default model for new pictures follows its id as the backends' choices of where models run do
   * (`Backends.current`), or is dropped on a server's kernel when it holds a path (`renamedDefault`), once every backend
   * has reported, as one still starting may offer it.
   */
  const renameDefaultModel = () => {
    const server = !!options.principalHeader && !backends.starting()
    for (const account of persons.accounts()) {
      const chosen = persons.get(account).settings?.model
      const model = chosen && renamedDefault(chosen, (kind, id) => backends.current(kind, id), server)
      if (model === undefined || model === chosen) continue
      persons
        .patch(account, { settings: { model } })
        .catch((error: unknown) => logs.add('kernel', 'warn', `could not save the default model's id now: ${String(error)}`))
    }
  }
  const net = (): NetSettings => prefs.value.net ?? DEFAULT_NET
  // A worker with no proxy set goes through its machine's, which its start took from the login environment. Only the
  // settings at work hold it: saved, it would outlive the machine's turning its proxy off.
  const machineProxy = options.worker ? envProxy(process.env, (message) => logs.add('kernel', 'warn', message)) : ''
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
  const downloads = (): DownloadsState => ({
    downloads: [...queue.groups(library.dir), ...machines.downloads()],
    net: net(),
    upstreams: network.status(),
  })
  // One probe for the runtimes and the plugins, so the driver is asked once for both.
  const gpu = new Gpu(thisMachine)
  let ffmpegPath: string | undefined
  const components = new Components(
    join(dataDir, 'components'),
    network,
    (list) => {
      emit('components', list)
      idle?.activity()
      const path = list.find((component) => component.id === 'ffmpeg')?.path
      // Files of 素材库 may have waited for it.
      if (path !== undefined && path !== ffmpegPath) materials.read()
      ffmpegPath = path
    },
    // Only a plugin's `need` waits for a plugin, and none runs before `plugins` is made below.
    { declared: () => contributions.list('components', { enabled: true }), settled: (plugin) => plugins.settled(plugin) },
    thisMachine,
    gpu,
    clientOf ? RUNTIMES_OWNED : undefined,
    options.ffmpeg,
  )
  // The uv cache sits by the environments on one disk, so uv links each package into every environment that has it.
  const envs = new PythonEnvs({
    root: join(dataDir, 'envs'),
    cache: join(dataDir, 'components', 'uv-cache'),
    // A system Python of another version than the lock is made for cannot build it, so the app's own is used then.
    python: async (minor) => {
      const { path, version } = await components.found('python', (found) => !!found.version?.startsWith(`${minor}.`))
      if (!version) throw new Error(`无法确认 Python 的版本（${path}）`)
      return { path, version }
    },
    uv: () => components.need('uv'),
    // The indexes are named on each install from `mirrors`, so the mirrors' own variables are left out.
    net: { env: () => network.env([]), mirrors: (index) => network.mirrors(index) },
    gpu,
    changed: (list) => {
      emit('envs', list)
      plugins.envs(list)
      idle?.activity()
      serverNews?.changed()
    },
    warn: (message) => logs.add('kernel', 'warn', message),
  })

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
    { folders: !clientOf },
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
      asked: (id, queued) => live.downloadAsked(id, queued),
      changed: (list) => {
        emit('downloads', downloads())
        plugins.downloads(list)
        idle?.activity()
        serverNews?.changed()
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
  /** The file of the open project's asset `id` for a plugin or an agent, to which a picture goes upright. */
  const handed = async (id: string) => {
    const path = session?.project.assetPath(id)
    return path ? upright(path) : null
  }
  // Checks and runs edit steps in their plugins' processes, and answers the redraws and engine calls those runs make.
  const steps = new EditSteps({
    contributions,
    invoke: (plugin, step, method, args, options) => plugins.invoke(plugin, `editStep:${step}`, method, args, options),
    backends,
    codec,
    assetPath: handed,
    requests,
    spend: { run: (request, allowance) => spend.run(request, allowance) },
    failure: (error) => runFailure(error, { settings: plugins.settingsOf(error.plugin), gpu: gpuMonitor.state() }),
  })
  const formats = new ImageFormats({
    contributions,
    invoke: (plugin, target, method, args) => plugins.invoke(plugin, target, method, args),
    warn: (message) => logs.add('kernel', 'warn', message),
    requests,
    // A workflow's reader, an engine's plugin, runs on the server's worker, which keeps what it reads where its engine finds it.
    ...(clientOf ? { remote: () => machines.serverImporters() } : {}),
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
      if (!machine || (clientOf && !by)) return null
      return (importer, file, name, mime) => machine.importerRead(importer, file, name, mime, by, { model })
    },
    formats,
    warn: (message) => logs.add('kernel', 'warn', message),
  })
  backends.carriedIn(() => (session ? sourceModels(session.bus.document) : new Set()))
  const keptSources = new KeptSources(
    (account) => {
      if (account === OWNER) return join(dataDir, PERSON_FILES.sources)
      // On a server, in the person's own folder, which every project kernel of theirs reaches and which goes where they go.
      const folder = options.people === undefined ? null : personFolder(options.people, account)
      return folder && join(folder, PERSON_FILES.sources)
    },
    (message) => logs.add('kernel', 'warn', message),
  )
  const ownActivity = new OwnActivity({
    file(account) {
      if (account === OWNER) return join(dataDir, PERSON_FILES.activity)
      const folder = options.people === undefined ? null : personFolder(options.people, account)
      return folder && join(folder, PERSON_FILES.activity)
    },
    cut: shown,
    warn: (message) => logs.add('kernel', 'warn', message),
    heard: (account, entry, unsaved) => emit('activity', { own: { account }, ...(entry ? { entry } : { unsaved }) }),
    shared: options.people !== undefined,
  })
  /** The source of model `model` from `account`'s kept copy, put into the open project (`KeptSources.into`). */
  const keptSource = (model: string, account: string) => {
    const plugins = backends.info(account).models.flatMap((m) => (m.id === model ? [backends.pluginOf(m.backend) ?? ''] : []))
    return keptSources.into(current().project, account, model, plugins)
  }
  const processes = new ProcessSupervisor({
    log: (source, level, message) => logs.add(source, level, message),
    net: network,
    components,
    changed: () => emit('plugins', plugins.info()),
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
      jobs?.gpuChanged()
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
  /** The worker bundle as last made, which the enabled plugins are part of: made again once they changed. */
  let bundled: Promise<Bundle> | null = null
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
    served: !!clientOf,
    project: () => session?.project.dir ?? null,
    ownFolders: () => ownFolders(),
    health,
    requests,
    catalog,
    vault:
      options.secrets ??
      (options.keychain
        ? keychainVault(join(dataDir, 'credentials.keychain'), options.keychain, join(dataDir, 'credentials.bin'))
        : vaultWithoutKeychain(
            join(dataDir, 'credentials.bin'),
            join(dataDir, 'credentials.keychain'),
            options.vaultKey === undefined ? undefined : keyFile(options.vaultKey),
          )),
    ...(options.principalHeader ? { people: peopleOf(options.people) } : {}),
    prefs,
    logs,
    components,
    gpu,
    arbiter: gpuArbiter,
    backends,
    library,
    queue,
    contributions,
    steps,
    processes,
    envs,
    network,
    net: netAtWork,
    // A plugin's write is kept under the person whose action it runs in only where undo goes by person.
    execute: ({ account, ...invocation }) => current().bus.execute({ ...invocation, ...current().stepAccount(account) }),
    read: () => ({ document: current().bus.document, rev: current().bus.rev }),
    agentTools: { execute: (plugin, call, command, args) => pluginTools.execute(plugin, call, command, args) },
    ask: (request, signal) => asks.ask(request, signal),
    spend: { run: (request, allowance) => spend.run(request, allowance) },
    changed: (info) => {
      bundled = null
      // A plugin's tools are offered while its process runs, which is what changed here, and edit_picture lists the
      // edit steps of the plugins turned on.
      pluginTools.sync()
      pictureEdits.sync()
      emit('plugins', info)
      session?.pluginsChanged()
      tellPersons()
    },
    event: (event) => emit('plugin', event),
    silent: (reason) => {
      session?.runs.unanswered(reason)
      jobs?.unanswered(reason)
    },
  })
  const computers = ownFolders
  ownFolders = () => [...computers(), ...library.folders(), ...plugins.workerPlugins().map((plugin) => plugin.dir)]
  // The machine's credentials of a plugin are the server's, kept by its worker (`personalCredentials`).
  const machineCredentials = (plugin: string) => !personalCredentials(plugin, contributions, backends)
  const serverAdmin = clientOf?.admin
    ? new ServerAdmin({
        link: clientOf.admin,
        staging: dataDir,
        machineCredentials,
        workerBackends: () => {
          const on = `@${SERVER_MACHINE}`
          const listed = backends.info(OWNER).backends.filter((b) => b.machine === SERVER_MACHINE)
          return new Set(listed.map((b) => b.id.slice(0, -on.length)))
        },
        ask: (request) => asks.ask(request),
        log: (message) => logs.add('kernel', 'warn', message),
      })
    : null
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
    budget: () => ownerPreferences().budget,
    ...(clientOf
      ? {
          server: {
            url: clientOf.url,
            token: clientOf.token,
            changed: (info) => emit('server', info),
            // Told to every page, whoever they are: each runs what the kernel runs.
            plugins: async (list) => {
              if (await plugins.served(list)) emit('pluginsChanged', null)
            },
          },
        }
      : {}),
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
  const asks = new Ask({
    present: (client, scope, account) => clients.present(client, scope, account),
    emit: (list) => emit('asks', list),
    accountNeeded: options.principalHeader ?? false,
  })
  const views = new Views({
    present: (client, account, scope) => clients.present(client, scope, account),
    emit: (command) => emit('view', command),
    selected: (client, selection) => clients.select(client, selection),
  })
  const clients = new Clients(
    (client) => {
      asks.cancel((ask) => ask.client === client)
      views.forget(client)
      void collaboration.disconnected(client).catch((error) => logs.add('kernel', 'warn', String(error)))
    },
    (present) => emit('clients', present),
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
  const live = new Live({
    open: () => session,
    keepStopped: (account, id, at) => standings.setStopped(account, id, at),
    emit: () => emit('agents', live.list()),
    downloads: {
      underWay: (id) => queue.list().some((d) => d.id === id && ['queued', 'running', 'paused'].includes(d.state)),
      filesOf: (id) => queue.filesOf(id),
      cancel: (id) =>
        void queue.cancel(id).catch((error: unknown) => logs.add('kernel', 'warn', `could not cancel a download: ${messageOf(error)}`)),
    },
  })
  const billed = (backend: string) => backends.info(OWNER).backends.find((b) => b.id === backend && b.billed)?.name
  const dispatcher = new Dispatcher({
    registry: tools,
    desktop: options.desktopApp ?? false,
    owner: () => principals.owner,
    keptSource,
    pluginEffect: (id) => plugins.command(id).data.effect,
    billed,
    live,
    session: current,
    grants,
    spend,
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
    open: () => session,
    secrets: (account) => plugins.agentSecrets(account),
    ...(options.agentModels ? { models: options.agentModels } : {}),
    registry: tools,
    dispatcher,
    live,
    asks,
    preferences: (account) => preferences(account).agent,
    mode: (account) => preferences(account).agentMode,
    systemPrompt: SYSTEM_PROMPT,
    emit: (state) => emit('agent', state),
    newId: randomUUID,
    warn: (message) => logs.add('kernel', 'warn', message),
    error: (message) => logs.add('kernel', 'error', message),
  })
  tools.register(startTask)
  tools.register(finishTask)
  tools.register(checkQuestion)
  for (const tool of editTools({
    views,
    catalog: (account) => backends.info(account),
    newRecipe: (prompt, account) => newPictureRecipe(settings(account), backends.info(account), prompt),
    runOn: (model, backend, account) => backends.runOn(model, backend, account),
    pluginOf: (backend) => backends.pluginOf(backend),
    keptSource,
    billed,
    newId: randomUUID,
    steps: () => contributions.list('editSteps', { enabled: true }),
  }))
    tools.register(tool)
  const skills = skillsIn(SKILLS_DIR, (message) => logs.add('kernel', 'warn', message))
  const mcp = mcpHandler({
    version,
    registry: tools,
    dispatcher,
    client: (account) => views.active(account)?.client,
    spent: (actor) => current().ledger.spent(actor),
    assetPath: handed,
    activity: (account, limit) => current().activityFor(account, { limit }),
    skills,
    warn: (message) => logs.add('kernel', 'warn', message),
  })
  const principals = new Principals(join(dataDir, 'tokens.json'), options.token ?? randomBytes(32).toString('base64url'), (message) =>
    logs.add('kernel', 'warn', message),
  )
  const standings: AgentStandings = gateway
    ? {
        setMode: (account, agent, mode, keep) => gateway.ask('agentMode', { account, agent, mode, keep }),
        setStopped: async (account, agent, at) => void (await gateway.ask('agentStopped', { account, agent, at })),
      }
    : principals
  principals.onRevoke((id) => {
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
  const prepared = new PreparedDownloads(base)
  const thumbnailAt = thumbnails(thumbDir)
  registerReadTools(tools, {
    views,
    backends: (account) => backends.info(account),
    budget: (account) => preferences(account).budget,
    spend,
    thumbnailAt,
  })
  registerStoryTools(tools, { newId: randomUUID, now: Date.now, views, catalog: (account) => backends.info(account) })
  registerRunTools(tools, {
    spend,
  })
  const unfinished = new Unfinished(join(dataDir, 'unfinished'), (message) => logs.add('kernel', 'warn', message))
  const projects = new Projects({
    workspace,
    ...(!gateway && !options.worker ? { moveJournal: join(dataDir, 'local-project-moves') } : {}),
    persons,
    ...(gateway ? { gateway } : {}),
    open: () => session?.project.dir ?? null,
    async close() {
      // The plugins still run, so the engines hear its runs cancelled; what runs at a platform is kept for a next opening.
      const closing = session
      await closing?.close()
      // Only now, as one that could not close goes on, with what it could not write still to save.
      if (session === closing) session = null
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

  function current(): Session {
    if (!session) throw new KernelError('unavailable', '没有打开的项目')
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
    if (projects.isOpen(at)) return
    // The open project's lock is this kernel's already. Another's is taken before the project is read, so a second
    // kernel never writes it too, and let go when it does not open.
    const unlock = locked?.dir === at ? null : await lockProject(at, gateway ? 'home' : 'shared')
    let opened: Session
    let takeBack: (() => Promise<void>) | undefined
    try {
      const { name: called, start } = await openSession(parts, dir, name, (lost) => void (lostTasks = lost))
      const closing = session
      if (closing !== leaving?.givenUp) await refuseUnsaved(closing)
      // Before the one open closes, as a full disk may refuse it.
      takeBack = await projects.opened(dir, account)
      await projects.named({ [at]: called }, account)
      await closing?.close(false, leaving?.now)
      // While the new session starts, no project is open, rather than one that no longer saves what is done to it.
      if (session === closing) session = null
      opened = await start()
      if (closing) opened.films.follow(closing.films.job)
    } catch (error) {
      await takeBack?.().catch((left: unknown) => logs.failed('could not take a project that did not open off the list', left))
      await unlock?.()
      throw error
    }
    // A switch that finished meanwhile has its session closed rather than left running, and its lock let go.
    const other = session
    session = opened
    const { questions } = opened
    questions?.listen(({ answered, ended = [] }) => {
      if (session !== opened) return
      for (const over of ended) emit('questionOver', over)
      emit('questions', questions.pending())
      live.changed()
      if (answered) agent.answered(opened, answered)
    })
    const before = locked
    if (unlock) locked = { dir: at, unlock }
    // Projects made before a model's id followed its file, and files that finished downloading while another was open.
    opened.renameModels()
    opened.chargeAgain()
    opened.pluginsChanged()
    opened.fillRefs(backends.info(OWNER), library.list())
    void carried.ensure()
    void machines.settleOwed()
    await other?.close()
    // The lock of one whose disk went stays there with it.
    if (unlock) await before?.unlock().catch((error: unknown) => logs.failed('could not let go of the project before', error))
  }

  /** Where a model download goes on a kernel that runs on a server's worker: to the worker, for the person who asked. */
  const serverDownload = clientOf
    ? async (request: DownloadRequest, ctx: CallContext) => {
        const { principal } = ctx
        // The owner's, from their page or their browser extension, starts at once, made as the worker's admin by the
        // gateway; anyone else's waits for the owner unless they let it.
        if (serverAdmin && (principal?.scopes.includes('admin') || principal?.serverOwner))
          return { id: await serverAdmin.ownersDownload(request, ctx), requested: false }
        const server = machines.machine(SERVER_MACHINE)
        const client = await server.reach(AbortSignal.timeout(SERVER_REACH_MS))
        const id = await server.startDownload(client, request, namedAccount(principal))
        const asked = id !== null && (await client.call<RequestedDownload[]>('downloadsRequested', [])).some((r) => r.id === id)
        return { id, requested: asked }
      }
    : undefined
  const serverLibrary = clientOf
    ? async (item: string, backend: string, principal: Principal | undefined) => {
        // A backend of this kernel's own, a cloud provider's, has no library on the worker.
        if (!backend.endsWith(`@${SERVER_MACHINE}`)) throw new KernelError('forbidden', '只能请求下载服务器上引擎的模型')
        const server = machines.machine(SERVER_MACHINE)
        const client = await server.reach(AbortSignal.timeout(SERVER_REACH_MS))
        await server.requestLibraryItem(client, backend.slice(0, -`@${SERVER_MACHINE}`.length), item, namedAccount(principal))
      }
    : undefined
  const serverCancel = clientOf
    ? async (call: 'cancelDownload' | 'cancelSoonDownload' | 'undoCancelSoonDownload', id: string, principal: Principal | undefined) => {
        // Checked here as well as by the worker, which knows only this kernel's accounts: a project shared with several
        // people is one kernel, and one person's download is not another's to cancel.
        const account = accountOf(principal)
        const view = machines.server()?.view
        const theirs =
          view?.requests.some((r) => r.id === id && r.account.id === account) ||
          view?.downloads.some((d) => d.id === id && d.mine?.account === account)
        if (!theirs) throw new KernelError('not-found', '没有这个下载')
        await machines.machine(SERVER_MACHINE).downloadCall(call, id)
      }
    : undefined
  const parts: KernelParts = {
    version,
    base,
    dataDir,
    temp,
    diskFloor,
    emit,
    prefs,
    persons,
    workspace,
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
      await openProject(dir, name, accountOf(principal), leaving ?? (projects.isOpen(dir) ? undefined : await parts.leave(by)))
      emit('project', { by: (principal ?? principals.owner).name, ...(client === undefined ? {} : { client }) })
      return null
    },
    logs,
    components,
    ffmpeg: clientOf ? workerFfmpeg((signal) => machines.machine(SERVER_MACHINE).reach(signal), logs) : ownFfmpeg(components, logs),
    envs,
    gpuArbiter,
    gpuMonitor,
    backends,
    machines,
    adding,
    machineModels,
    serving,
    tunnels,
    downloads,
    library,
    materials,
    queue,
    shares,
    plugins,
    sites,
    updates,
    contributions,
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
    principals,
    remote,
    lanShare,
    grants,
    spend,
    tools,
    dispatcher,
    net,
    proxy: () => netAtWork().proxy,
    proxyChanged: (proxy) => options.proxyChanged?.(proxy),
    network,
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
  registerFilmTools(tools, {
    views,
    newId: randomUUID,
    now: Date.now,
    catalog: (account) => backends.info(account),
    newRecipe: (prompt, account) => newPictureRecipe(settings(account), backends.info(account), prompt),
    keptSource,
    routes: filmHandlers,
    render,
  })
  const siteHandlers = sitesRoutes(parts)
  // Over the sites routes' own lookups and `downloadModel`, so an agent downloads only what the kernel offered.
  for (const tool of siteTools({
    offerAt: async (url, ctx) => siteHandlers.siteOffer(url, { ...(ctx.principal && { principal: ctx.principal }) }),
    pageOf: (sha256) => updates.lookup({ sha256 }),
    offer: (id) => sites.offer(id),
    has: (sha256) => library.list().some((m) => m.sha256 === sha256),
    download: async (request, ctx) => siteHandlers.downloadModel(request, { ...(ctx.principal && { principal: ctx.principal }) }),
  }))
    tools.register(tool)
  const collaboration = collaborationRoutes(parts, clients, !gateway && !options.worker ? options.keychain : undefined)
  const colab = colabRoutes(parts, !gateway && !options.worker)
  const setAgentMode = modeSetter({
    ...{ standings, persons, ownActivity, preferences, inApp: options.desktopApp ?? false },
    open: () => session,
    hold: (key, own) => modeHeld(session, live, key, own),
    letLoose: (principal, name) => {
      const { account, device } = principal ?? {}
      // Whoever has the server's other devices at hand is told; a computer of one person has none.
      if (gateway && account !== undefined && device)
        return gateway.ask('agentLetLoose', { account, device: { id: device.id, name: device.name }, name })
    },
  })
  const handlers = {
    ...agentRoutes(agent, parts, setAgentMode, (principal, agents) => modesHere(session?.modes, principal, agents)),
    ...documentRoutes(parts, takeNotice),
    ...assetsRoutes(parts),
    ...projectRoutes(parts, setAgentMode, agent),
    ...runtimesRoutes(parts),
    ...bundleRoutes(parts, prepared),
    ...colab.handlers,
    ...filmHandlers,
    ...backendsRoutes(parts),
    ...pluginsRoutes(parts),
    ...modelsRoutes(parts),
    ...materialsRoutes(parts),
    ...downloadsRoutes(parts),
    ...componentsRoutes(parts),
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
  const refused = Object.fromEntries(
    Object.entries(clientOf ? SERVER_OWNED : {}).map(([name, why]) => [name, () => Promise.reject(new KernelError('unavailable', why))]),
  )
  const { calls, dispatch: answerHere } = bindCalls(CALLS, { ...handlers, ...refused })
  // An owner's calls on the server's machine are its worker's to answer, as is what their page starts from of it.
  const dispatch = serverAdmin
    ? async (name: string, args: unknown, ctx: CallContext): Promise<unknown> => {
        const forwarded = serverAdmin.forwarded(name, args, ctx)
        if (forwarded && name === 'firstRun') return serverAdmin.firstRun(answerHere(name, args, ctx) as Promise<FirstRunInfo>, ctx)
        if (forwarded)
          return forwarded.name === 'downloadsApprove'
            ? serverAdmin.approve(forwarded.args[0], ctx)
            : serverAdmin.call(forwarded.name, forwarded.args, ctx)
        const answer = await answerHere(name, args, ctx)
        if (name !== 'session') return answer
        const started = await serverAdmin.session(answer as SessionInfo, ctx)
        // The worker's plugins carry its own account's keys; a person sees theirs, as their stream shows them.
        return { ...started, plugins: personal('plugins', started.plugins, { principal: ctx.principal, client: ctx.client }) }
      }
    : answerHere
  // What the people using a worker see of it, which every client hears as it changes, and each asks for with its own
  // accounts' places in line.
  const servedViews =
    jobs && requested
      ? serverViews({
          dataDir,
          gpus: () => gpuMonitor.state().devices.map((d) => d.name),
          jobs,
          queue,
          requests: requested,
          library,
          engines: () => ({ backends: backends.info(OWNER).backends, envs: envs.list() }),
        })
      : null
  const serverNews = servedViews
    ? atMostEvery(
        SERVER_EVERY_MS,
        async () => emit('server', { online: true, view: await servedViews.view(() => false) }),
        (error) =>
          logs.add(
            'kernel',
            'warn',
            `could not tell the clients the server's state: ${error instanceof Error ? error.message : String(error)}`,
          ),
      )
    : null
  const answer =
    files && jobs && idle && usage && gpuRate && workerClients && requested && servedViews && carriedModels
      ? workerDispatch(
          bindCalls(
            workerCalls,
            workerRoutes({
              version,
              dataDir,
              gpu,
              components,
              files,
              jobs,
              backends,
              checks: join(requests.root, 'check'),
              library,
              queue,
              idle,
              clients: workerClients,
              requests: requested,
              usage,
              rate: gpuRate,
              views: servedViews,
              persons: personsNow,
              floor: diskFloor,
              told: shown,
              importers: {
                list: () => {
                  const own = new Set(personsNow().map((p) => p.id))
                  return contributions
                    .list('importers', { enabled: true })
                    .filter((i) => !own.has(i.plugin))
                    .map(({ plugin, id, data: { name, mime, order } }) => ({
                      plugin,
                      id,
                      name,
                      mime,
                      ...(order === undefined ? {} : { order }),
                    }))
                },
                read: (plugin, importer, file, name, mime) => formats.readCopy(plugin, importer, file, name, mime),
              },
              carried: carriedModels,
              restartEngine: () => plugins.restartSilent(),
              state: () => ({
                backend: listedByWorker(backends.info(OWNER), library.list(), shown),
                models: { ...library.state(), updates: updates.current() },
                downloads: downloads(),
                components: components.list(),
                envs: envs.list(),
                gpu: gpuMonitor.state(),
                plugins: plugins.info(),
                idle: idle.state(),
                unanswered: jobs.held(),
              }),
            }),
          ).dispatch,
          dispatch,
          { clients: workerClients, queue, requests: requested, files, views: servedViews, carried: carriedModels },
        )
      : dispatch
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
      options.mcpLaunch,
    ),
  )

  const hint: Invoke = (entry, args, ctx) => pageAction(entry, args, ctx, views)
  const routes = actionRoutes({ answerPage, admin: admin.dispatch, gateway, serverAdmin, machines, hint })
  const uploads = { image: importImage(parts), media: importMedia(parts) }
  registerGeneral(tools, (entry, args, ctx) => {
    ctx.signal.throwIfAborted()
    if (ctx.session !== current()) throw new KernelError('conflict', '项目已切换')
    checkReach(entry, ctx)
    if (entry.source === 'page' || entry.source === 'shell') return hint(entry, args, ctx)
    if (entry.source === 'upload') {
      // A path can take time to read. Never deliver it to the project opened in the meantime.
      const same = () => {
        ctx.signal.throwIfAborted()
        if (ctx.session !== current()) throw new KernelError('conflict', '项目已切换')
      }
      return importAction(entry, args, ctx, {
        image: (bytes) => {
          same()
          return uploads.image(bytes)
        },
        media: (stream) => {
          same()
          return uploads.media(stream)
        },
      })
    }
    return routes(entry, args, ctx)
  })

  const kernel: Kernel = {
    version,
    base,
    on(channel, listener, principal, request) {
      const relayed = serverAdmin?.on(channel, listener, principal, request)
      if (relayed) return relayed
      const set = listeners.get(channel) ?? new Set()
      listeners.set(channel, set)
      set.add(listener)
      return () => set.delete(listener)
    },
    ...calls,
    files,
    jobs,
    workerClients,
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
      if (clientOf && refusal(principal, 'edit') === null) void carried.ensure(namedAccount(principal))
      return clients.connect(client, principal)
    },
    // While another project opens, none is, and nothing is there to undo.
    historyOf: (principal) => session?.history(actorOf(principal), accountOf(principal)) ?? {},
    // A worker's clients are each listed only the models people brought that are of an account the client may name.
    personal: (channel, payload, hearer) =>
      channel === 'backend' && carriedModels && workerClients
        ? (carriedTo(payload as BackendInfo, carriedModels, viewerOf(workerClients, hearer.principal)) as typeof payload)
        : personal(channel, payload, hearer),
    loadPerson: (account) => persons.load(account),
    ask: (request, signal) => asks.ask(request, signal),
    assetPath: (id) => session?.project.assetPath(id) ?? null,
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
    // A worker's clients other than the owner's computer hold tokens of their own (`workerClients.ts`).
    authenticate: (token) => principals.verify(token) ?? workerClients?.verify(token) ?? null,
    redeem: (code, name) => principals.redeem(code, name),
    onRevoke: (listener) => principals.onRevoke(listener),
    onAccountRevoked(listener) {
      revokedAccounts.add(listener)
      return () => revokedAccounts.delete(listener)
    },
    mcp: (request, principal) => mcp.fetch(request, principal),
    skillFile: (path) => skills.file(path),
    log: (level, message) => logs.add('kernel', level, message),
    logged: () => logs.close(),
    saved: () => session?.flush() ?? Promise.resolve(),
    admin: (name, args) => admin.dispatch(name, args, {}),
    async close(next = () => undefined) {
      /** Waits for `work`. One that fails holds up none after it, which let go of locks and files of their own. */
      const part = async (name: string, work: unknown) => {
        next(name)
        try {
          await work
        } catch (error) {
          logs.add('kernel', 'error', `could not stop ${name}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      // Before the plugins stop, so the jobs they were running are found interrupted at the next start, not failed.
      const recorded = jobs?.close()
      idle?.close()
      serverNews?.stop()
      serverAdmin?.stop()
      clearInterval(sweeping)
      await part('the collaboration', collaboration.close())
      await part('remote access', remote.close())
      await part('the share links', lanShare.close())
      clearInterval(checking)
      catalog.close()
      gpuMonitor.close()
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
      await part('the journals of the jobs', recorded)
      // The jobs they ran have ended by now.
      await part('the GPU time of the jobs', usage?.saved())
      await part('the machines', disconnected)
      await part('the downloads', queue.close())
      await part('the check for updates', updates.close())
      await part('the model library', library.close())
      await part('the library of materials', materialsClosed)
      await part('the Python environments', envs.close())
      await part('the plugins’ calls', requests.close())
      await part('the record of settings', ownActivity.saved())
      await part('the tokens', principals.close())
      await part('the log', logs.close())
    },
  }

  // A person's own state changed, on a server perhaps at another kernel, or was first read here.
  persons.on((account) => {
    if (gateway) {
      backends.reread(account)
      renameDefaultModel()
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
  gateway?.on((message) => {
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

  await mkdir(dataDir, { recursive: true })
  await mkdir(temp, { recursive: true, mode: 0o700 })
  // What a kernel that was killed left in `temp`, and nothing else: the person may have had a folder of that name. The
  // upright copies of photos hold all that those say, such as where they were taken, and are made again when they are
  // needed. An FFmpeg that kernel left running may still hold a file, on Windows from being deleted, which is no reason
  // not to start.
  const left = (await readdir(temp)).filter((name) => name.startsWith('picreation-')).map((name) => join(temp, name))
  for (const path of [...left, uprightDir])
    await rm(path, { recursive: true, force: true }).catch((error: unknown) =>
      logs.add('kernel', 'warn', `could not remove ${path}: ${String(error)}`),
    )
  await principals.load()
  for (const { id, name, stoppedAt, lastStop } of principals.list()) {
    if (stoppedAt !== undefined) live.heardStopped({ actor: `external:${id}`, name }, stoppedAt)
    else live.wasStopped(`external:${id}`, lastStop)
  }
  await prefs.load()
  await shares.load()
  if (!gateway && !options.worker) await projects.recoverRelocations()
  await carried.load()
  await prefs.update({ installs: recordInstall(prefs.value.installs ?? [], { version, format: FORMAT, at: Date.now() }) })
  const notices = [await plugins.loadSecrets()]
  const { projects: chosen, lastProject: last, recentProjects: recent = [], projectNames = {} } = persons.get(OWNER)
  backends.remember({
    get: (account) => persons.get(account).runsOn ?? {},
    save: (account, runsOn) => persons.patch(account, { runsOn }),
    ...(options.principalHeader ? { pathFree: true } : {}),
  })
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
  // A worker has no project to open, and runs on no machine but its own.
  if (!options.worker) {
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

  applyNet(parts)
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
  if (!clientOf) await library.load()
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

  // The GPU and the runtimes a kernel on a server runs with are its worker's.
  if (!clientOf) {
    gpuMonitor.start()
    void components.detect().then(() => components.check())
  }
  const checking = clientOf ? undefined : setInterval(() => void components.check(), COMPONENT_CHECK_MS).unref()
  if (options.pluginCatalog) catalog.start()
  found
    .then(() => plugins.start())
    .catch((error: unknown) =>
      logs.add('kernel', 'error', `could not load the plugins: ${error instanceof Error ? error.message : String(error)}`),
    )
    .finally(() => launched.resolve())
  await idle?.load()
  await usage?.load()
  await gpuRate?.load()
  await requested?.load()
  await carriedModels?.load()
  // Its queued jobs wait for their backends to start.
  await jobs?.open()
  const sweep = () =>
    Promise.all([jobs?.sweep(), files && sweepTakeovers(dataDir)]).catch((error: unknown) =>
      logs.add('kernel', 'warn', `could not remove a worker's old files: ${error instanceof Error ? error.message : String(error)}`),
    )
  if (jobs) void sweep()
  const sweeping = jobs ? setInterval(() => void sweep(), SWEEP_MS).unref() : undefined
  return kernel
}
