/** Public entry point shared by the CLI and in-process clients. HTTP is attached separately by serve. */
import type { LoginProvider, LogLevel } from '@picreation/plugin-api'
import type { AgentModels } from '@picreation/agent'
import type { FileStore } from './fileStore'
import type { Materials } from './materials/materials'
import type { Personal } from './personal'
import type { GatewayLink, WorkerLink } from './gatewayLink'
import type { Listener } from './remote'
import type { Download } from './routes/delivery'
import type { McpLaunch, TlsFiles } from './shared/admin'
import type { Principal } from './shared/auth'
import type { Keychain, SecretStore } from './secrets'
import type { Access } from './shares'
import type { AskAnswer, AskRequest } from './shared/ask'
import type { Api, Channel, Events, History } from './shared/api'
import type { CallContext } from './shared/rpc'
import type { ThumbWidth } from './shared/thumbs'
import type { WorkerClients } from './workerClients'
import type { WorkerJobs } from './workerJobs'
import { createLocalKernel, type ProjectOptions } from './projectKernel'
import { createServerKernel } from './serverKernel'
import { createWorker } from './workerKernel'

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
  /** A creation trial's separate OAuth login. Null lets the user choose in a temporary profile. */
  evaluationOAuth?: string | null
  /** The desktop app started this kernel. Only its main process may enable 全部放行, not a page (`modeSetter.ts`). */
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
  /** A project has no worker HTTP endpoints. */
  readonly files: null
  readonly jobs: null
  readonly workerClients: null
  /** Answers a call that came over HTTP, by name, with its arguments as they arrived; the calls above go through it too. */
  dispatch(name: string, args: unknown, ctx: CallContext): Promise<unknown>
  /** The file of one of the open project's assets; null for anything that is not an asset id. */
  assetPath(id: string): string | null
  /** Only completed preview media in the current project's disposable cache. */
  filmPreview(id: string): Promise<string | null>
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
/** The worker exposes only its machine, job and file protocols, not a project's Api. */
export interface WorkerKernel extends Pick<
  Kernel,
  'base' | 'version' | 'on' | 'personal' | 'dispatch' | 'log' | 'logged' | 'close' | 'authenticate' | 'onRevoke'
> {
  readonly files: FileStore
  readonly jobs: WorkerJobs
  readonly workerClients: WorkerClients
}

type WorkerOptions = Extract<KernelOptions, { worker: true }>

/** Opens a project or the worker's job journal. Plugin processes start without holding up the listener. */
export function createKernel(options: WorkerOptions): Promise<WorkerKernel>
export function createKernel(options: ProjectOptions): Promise<Kernel>
export function createKernel(options: KernelOptions): Promise<Kernel | WorkerKernel>
export function createKernel(options: KernelOptions): Promise<Kernel | WorkerKernel> {
  if (options.worker) return createWorker(options)
  return options.clientOf ? createServerKernel(options, options.clientOf) : createLocalKernel(options)
}
