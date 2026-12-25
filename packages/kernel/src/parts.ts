/** The services available to project routes. Each route takes only the ones its calls use. */
import type { Actor } from '@picreation/core'
import type { DownloadRequest } from '@picreation/plugin-api'
import type { Ask } from './ask'
import type { Principals } from './auth'
import type { Backends } from './backend'
import type { Carried } from './carried'
import type { Components } from './components'
import type { Contributions } from './contributions'
import type { Downloads } from './downloads'
import type { EditSteps } from './editSteps'
import type { FindFfmpeg } from './film/ffmpeg'
import type { GatewayLink } from './gatewayLink'
import type { GpuArbiter } from './gpu/arbiter'
import type { GpuMonitor } from './gpu/monitor'
import type { ImageFormats } from './imageFormats'
import type { KeptSources } from './keptSources'
import type { OwnActivity } from './ownActivity'
import type { Live } from './live'
import type { Logs } from './logs'
import type { MachineDrafts } from './machines/adding'
import type { Machines } from './machines/machines'
import type { MachineModels } from './machines/models'
import type { MachineServing } from './machines/serving'
import type { ServerTunnels } from './machines/tunnels'
import type { Materials } from './materials/materials'
import type { Grants } from './permissions'
import type { ModelLibrary } from './modelLibrary'
import type { Net } from './net/service'
import type { NodeTypes } from './nodeTypes'
import type { PluginManager } from './pluginManager'
import type { PersonStore } from './person'
import type { Personal } from './personal'
import type { PrefsStore } from './prefs'
import type { Remote } from './remote'
import type { Projects } from './projects'
import type { PythonEnvs } from './pythonEnvs'
import type { Session } from './session'
import type { Shares } from './shares'
import type { SiteRegistry } from './sites/registry'
import type { SpendGate } from './spend'
import type { SiteUpdates } from './sites/updates'
import type { Dispatcher } from './tools/dispatcher'
import type { ToolRegistry } from './tools/registry'
import type { Channel, Events, Navigation, Preferences, Settings } from './shared/api'
import type { Principal } from './shared/auth'
import type { Account } from './shared/calls/worker'
import type { CallContext } from './shared/rpc'
import type { Recipe } from './shared/image'
import type { DownloadsState, NetSettings } from './shared/models'
import type { Views } from './views'
import type { Unfinished } from './unfinished'
import type { Workspace } from './workspace'

/** What a person answered before the project that is open closes for another. */
export interface Leaving {
  /** The session whose changes, which cannot be saved, are given up. */
  givenUp: Session | null
  /** It closes without waiting for what a platform is still answering. */
  now: boolean
}

/** Only the machine doing the work manages its Python environments and GPU. */
export interface LocalCompute {
  /** The Python environments the plugins declare. */
  envs: PythonEnvs
  /** Turns on the GPU the local runtimes share. */
  gpuArbiter: GpuArbiter
  /** Who holds the GPU's memory. */
  gpuMonitor: GpuMonitor
}

export interface KernelParts extends Partial<LocalCompute> {
  version: string
  /** The path the kernel is served under, which the addresses it hands out start with. */
  base: string
  dataDir: string
  /**
   * The folder in `dataDir` for files too large for the system's, which may be in memory. The kernel removes what is named
   * `picreation-…` in it as it starts.
   */
  temp: string
  /** `KernelOptions.diskFloor`; 0 for none. */
  diskFloor: number
  emit<C extends Channel>(channel: C, payload: Events[C]): void
  /** Which agents are at work in the open project. */
  live: Live
  prefs: PrefsStore
  /** Each person's own part of the preferences file (`person.ts`). */
  persons: PersonStore
  workspace: Workspace
  /** Every project, for the library, and the trash. */
  projects: Projects
  /** What was changed of each person's settings. */
  ownActivity: OwnActivity
  /** What is being written into folders of the person's. */
  unfinished: Unfinished
  /** The open project's session; throws KernelError('unavailable') when none is open. */
  current(): Session
  /**
   * Opens the project in `dir` in place of the open one, and tells the pages to load it and who of `by`'s call opened
   * it. On a server, has the gateway register it instead, and answers the address of its page (`Navigation`). Asks `by`
   * first what is to be asked before the open one closes, unless that was done (`leaving`).
   */
  openProject(dir: string, name: string, by: CallContext, leaving?: Leaving): Promise<Navigation | null>
  /** Asks that alone, for a caller that makes the project to open: refused, it is to leave none behind. */
  leave(by: CallContext): Promise<Leaving>
  logs: Logs
  components: Components
  /** Finds the FFmpeg the project's film is worked with. */
  ffmpeg: FindFfmpeg

  backends: Backends
  /** The remote machines pictures run on too, while the preference `remoteMachines` is on. */
  machines: Machines
  /** Machines being added over SSH, before they are machines. */
  adding: MachineDrafts
  /** Getting models of the library onto the machines. */
  machineModels: MachineModels
  /** Opening machines to several people, and updating the servers on them. */
  serving: MachineServing
  /** The tunnels to servers the desktop app reaches over SSH. */
  tunnels: ServerTunnels
  library: ModelLibrary
  /** 素材库 of the person at this computer; not open on a server or a worker. */
  materials: Materials
  queue: Downloads
  /** The downloads as pages see them: this machine's queue, then each remote machine's. */
  downloads(): DownloadsState
  shares: Shares
  plugins: PluginManager
  /** The model sites of the plugins turned on, and the offers made from them. */
  sites: SiteRegistry
  /** Which model a file is, by its hash, and which downloaded models have a newer version on their site. */
  updates: SiteUpdates
  contributions: Contributions
  /** Checks and runs the edit steps plugins contribute, and answers the redraws and engine calls their runs make. */
  steps: EditSteps
  /** Writes recipes into picture files through the plugins' exporters, and reads them through their importers. */
  formats: ImageFormats
  /** The models the open project carries the file of, read again where they run, and those removed from a library. */
  carried: Carried
  /** Each person's copies of the files they brought models in by. */
  keptSources: KeptSources
  /**
   * The source of model `model` from `account`'s copy of its file, put into the open project, for a recipe set to it;
   * undefined when they keep none (`KeptSources.into`).
   */
  keptSource(model: string, account: string): Promise<Recipe['source']>
  /**
   * The person, with their name, at a page there whose steps are `actor`'s, as a paste or an undo of theirs is; undefined
   * when no page of theirs is.
   */
  personAt(actor: Actor): Account | undefined
  /** What each node type holds; every session checks its writes against it. */
  nodeTypes: NodeTypes
  /** Who holds a token, and what it may do. */
  principals: Principals
  /** Whether the kernel also serves a network, and the listener that does. */
  remote: Remote
  /** Whether share links open from the local network, and the listener that serves them alone. */
  lanShare: Remote
  /** Questions to the person at a page. */
  asks: Ask
  /** What each page looks at, and the commands that make a page show something. */
  views: Views
  /** Single-use approvals for commands that actors other than the person may not run on their own. */
  grants: Grants
  /** The budget gate every run starts through. */
  spend: SpendGate
  /** The tools agents act on the project with, built-in and over MCP alike. */
  tools: ToolRegistry
  /** Where every tool call passes, held to what its caller may do. */
  dispatcher: Dispatcher
  /** The network settings saved. */
  net(): NetSettings
  /** The proxy requests go through: the one saved, else on a worker its machine's. */
  proxy(): string
  /** Passes a new proxy on to `KernelOptions.proxyChanged`. */
  proxyChanged(proxy: string): void
  /** The Net service every download goes through. */
  network: Net
  /** The defaults for new pictures of the person `account`. */
  settings(account: string): Settings
  /** What the person `account`'s page shows as their preferences: theirs, and the machine's (`machinePreferences`). */
  preferences(account: string): Preferences
  machinePreferences(): Pick<Preferences, 'remoteMachines' | 'pluginsNoticed'>
  /** A `person` channel's news as one stream or call hears it. */
  personal: Personal
  /**
   * A server's kernel (`principalHeader`), where several people spend in one project: every run names the account it is
   * for, which its spend is put down to.
   */
  accountNeeded: boolean
  /** The server's gateway that started the kernel (`KernelOptions.gateway`); none for a single-user kernel. */
  gateway: GatewayLink | undefined
  /** The name of that server (`KernelOptions.serverName`). */
  serverName: string | undefined
  /**
   * On a kernel that runs on a server's worker (`KernelOptions.clientOf`), where a model download goes: to the worker,
   * as the principal's of `ctx`, the call it comes in. Answers its id, null when the worker holds the file, and whether
   * it waits for the owner's approval. None elsewhere, where downloads go to this machine's own queue.
   */
  serverDownload: ((request: DownloadRequest, ctx: CallContext) => Promise<{ id: string | null; requested: boolean }>) | undefined
  /**
   * On such a kernel, a download of item `item` of `backend`'s library, `<id>@server` for one of the worker's, by a
   * person without `admin`: theirs, which waits for the owner's approval as `serverDownload`'s does. None elsewhere.
   */
  serverLibrary: ((item: string, backend: string, principal: Principal | undefined) => Promise<void>) | undefined
  /**
   * On such a kernel, cancelling download `id` by a person without `admin`: one of their own on the worker, waiting for
   * the owner, declined, or under way. None elsewhere.
   */
  serverCancel:
    | ((
        call: 'cancelDownload' | 'cancelSoonDownload' | 'undoCancelSoonDownload',
        id: string,
        principal: Principal | undefined,
      ) => Promise<void>)
    | undefined
}
