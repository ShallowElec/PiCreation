/** What the kernel offers a page: the calls it answers and the events it pushes, as in-process types and over HTTP. */
import type { Broadcast, Invocation, ProjectDocument } from '@picreation/core'
import type {
  BackendCatalog,
  Capability,
  ComponentId,
  ContributionData,
  Cost,
  EngineVariant,
  GenerateRequest,
  Json,
  Kind,
  Library,
  LibraryItem,
  LibraryState,
  LogLevel,
  ModelChoice,
  ProcessState,
  RequestDescription,
} from '@picreation/plugin-api'
import type { AgentMode, ModeSet } from './agentMode'
import type { AgentState } from './agent'
import type { TalkNews } from './talk'
import type { PendingAsk } from './ask'
import type { Presence, PrincipalInfo, Scope } from './auth'
import { accessCalls } from './calls/access'
import { agentCalls } from './calls/agent'
import { askCalls } from './calls/ask'
import { assetsCalls } from './calls/assets'
import { backendsCalls } from './calls/backends'
import { bundleCalls } from './calls/bundle'
import { colabCalls } from './calls/colab'
import { filmCalls } from './calls/film'
import { workprintCalls } from './calls/workprint'
import { productionCalls } from './calls/production'
import { studioBatchCalls } from './calls/studioBatch'
import { componentsCalls } from './calls/components'
import { deliveryCalls } from './calls/delivery'
import { documentCalls } from './calls/document'
import { downloadsCalls } from './calls/downloads'
import { filesCalls } from './calls/files'
import { firstRunCalls } from './calls/firstRun'
import { logsCalls } from './calls/logs'
import { materialsCalls } from './calls/materials'
import { modelsCalls } from './calls/models'
import { pluginsCalls } from './calls/plugins'
import { projectCalls } from './calls/project'
import { runtimesCalls } from './calls/runtimes'
import { collaborationCalls } from './calls/collaboration'
import { machinesCalls, type MachineInstallStep, type MachineServeStep, type MachinesState } from './calls/machines'
import type { IdleState, ServerView } from './calls/worker'
import { sitesCalls } from './calls/sites'
import { viewCalls } from './calls/view'
import { activityCalls } from './calls/activity'
import type { ActivityNews } from './activity'
import type { ExportProgress, ShareInfo } from './delivery'
import type { FilmJob } from './filmExport'
import type { ProjectRole } from './gateway'
import type { Input, Provenance, Recipe } from './image'
import type { AgentAtWork } from './live'
import type { MaterialsState } from './materials'
import type { DownloadsState, ModelSearch, ModelsState } from './models'
import type { AgentQuestion, QuestionOver } from './question'
import type { CallTable, ClientCalls } from './rpc'
import type { RunSample } from './performance'
import type { EngineWait, Offer, ShownRun } from './places'
import type { FailedStep, Kept, Step } from './steps'
import type { ThumbWidth } from './thumbs'
import type { ViewCommand } from './view'

/** What a task does in words for the user, as the kernel's reasons say it, so a page that explains one agrees. */
export { capabilityVerb } from '@picreation/provider-kit/verbs'

/** A setting a plugin declares, with the value the user gave it. */
export interface PluginSetting {
  plugin: string
  key: string
  type: 'file' | 'folders' | 'choice'
  title: string
  description?: string
  /** For a `choice`: the values it takes, with their words. */
  options?: { value: string; title: string }[]
  value: unknown
}

/**
 * A credential a plugin asks for. A `secret` never comes back to a page once saved, only that it is; a `text`, such as
 * a region, does.
 */
export interface CredentialInfo {
  plugin: string
  key: string
  type: 'secret' | 'text' | 'choice'
  title: string
  /** A `choice`'s options; one left alone is its first. */
  options?: { value: string; title: string }[]
  description?: string
  optional?: boolean
  /** The provider's page where a person gets the key. */
  getKeyUrl?: string
  /** How a person with no account gets the key, step by step, each on the page `url` names. */
  steps?: { text: string; url?: string }[]
  saved: boolean
  /** A saved `text` or `choice`. */
  value?: string
}

/** What the page may ask of a backend's library. */
export type LibraryMethod = Exclude<keyof Library, 'state' | 'onChange'>

/**
 * A model with the backend that runs it, and what it can do spelled out; `sha256` and `family` come from the model
 * library when the backend names the file and the library knows it, else `family` is what the backend says.
 */
export interface BackendModel extends ModelChoice {
  backend: string
  /** The repository the file came from, where its source identifies one. */
  repo?: string
  /** A worker sent its own sampling defaults and prompt languages, not a previous version's merged recommendations. */
  rawSampling?: true
  /** A local studio model's install entry, which retains its original id when the model is identified by file hash. */
  offer?: string
  capabilities: Capability[]
  /** A verified worker file's extension when its public name is exactly the stem. */
  fileSuffix?: string
  /**
   * On a worker, for a model people brought in a file of theirs, such as a dropped workflow: those of them the listing
   * may name (`workerCarried.ts`).
   */
  carriedBy?: string[]
  /** On a worker, a model people brought that does not run until its owner approves it, or that its owner declined. */
  approval?: 'waiting' | 'declined'
}

/** What a backend offers to go with its models. */
export type Offers = Pick<BackendCatalog, 'vaes' | 'loras' | 'samplers' | 'schedulers' | 'controls'>

/**
 * How an engine takes a newer build its backend lists: `notify` shows it to install by hand, `auto` installs it as
 * soon as it is listed, `pinned` keeps the build in use and does not show the newer one.
 */
export type UpdatePolicy = 'notify' | 'auto' | 'pinned'

/**
 * What the last look at a platform's saved key found: the platform took it (with the balance, where it tells one),
 * refused it (`reason` in words for the user), or it did not tell: it has no call that tells without spending, or the
 * call failed for another reason, such as no connection or an empty account (`reason` says which), `offline` when it
 * never reached the platform, as through a proxy that does not answer.
 */
export type KeyCheck =
  { state: 'valid'; balance?: Cost } | { state: 'invalid'; reason: string } | { state: 'unknown'; reason?: string; offline?: true }

/** A model for an engine task on the backend that runs it, each by its id. */
export interface TaskPlace {
  on: string
  model: string
}

/** A model recommended before installation can already say which prompts it reads. */
export type OfferedItem = LibraryItem & Pick<ModelChoice, 'promptLanguages'>

/** A backend the plugins declare, as the 引擎与平台 place shows it. */
export interface BackendSummary {
  id: string
  name: string
  plugin: string
  ready: boolean
  cloud?: boolean
  /** Why it cannot run now, in words for the user. */
  problem?: string
  /** Its catalog says it runs but has no model, which is all it lacks. */
  noModels?: true
  /**
   * What it is busy with while it cannot run yet and tells no problem, as its catalog says it, such as starting its
   * engine: it is starting, not failed.
   */
  busy?: string
  /** It has not reported yet. */
  starting?: true
  /** Only a confirmed local runtime can learn timings for this machine. */
  local?: true
  build?: string
  variants?: EngineVariant[]
  history?: RunSample[]
  /** The program that runs its models, and the address of the program's own page, when the backend tells. */
  engine?: { name: string; version: string; page?: string }
  /** It can put a picture's request into its engine's own editor (`engineEdit`). */
  edits?: true
  /** How many models it offers now; absent until it has reported. */
  modelCount?: number
  /** Model files a worker's engine sees but its library cannot yet match to one SHA-256. Never their names or paths. */
  unindexed?: number
  /** The engine builds and files it offers to fetch, as its update policy shows them. */
  library?: Omit<LibraryState, 'items'> & { items: OfferedItem[] }
  /**
   * For someone who may run the machine: the models it holds that people brought and that are not offered to them here
   * (`carriedBy`), which 模型库 › 引擎保存的模型 still lists for them to remove, though no model chooser does.
   */
  unoffered?: string[]
  /** Absent for `notify`. */
  update?: UpdatePolicy
  /** The title of the first credential its plugin needs that is not filled in. */
  missing?: string
  /** What the last check of its plugin's saved credentials found; absent once they changed since, or before any. */
  key?: KeyCheck
  /** A check of the credentials saved now is under way, such as the kernel's own ask about a key just saved. */
  checking?: true
  /** What it offers to go with its own models, which a recipe of one of them picks from (`offersFor`). */
  offers: Offers
  /** The remote machine it runs on, by id; absent for one on the kernel's machine. */
  machine?: string
  /** A remote machine's last catalog stays visible while its connection is down. */
  machineOffline?: true
  /**
   * For one on a remote machine, its name there, as the machine's own page titles it; `name` adds the machine, as lists
   * of every machine's backends, such as 运行于, need it.
   */
  ownName?: string
  /** It is on a machine paid for by the time, which runs only what the person sends there. */
  billed?: true
}

/**
 * Every backend, and the models of each that has reported, in the order the plugins declare them; none comes first. A
 * model several backends offer is listed once for each, the one it runs on first (`placeOf`).
 */
export interface BackendInfo {
  models: BackendModel[]
  /** The backend each model runs on, as the person chose it, by model id. */
  runsOn: Record<string, string>
  backends: BackendSummary[]
  /**
   * The plugins are still being found, or a backend has not reported yet: which models can run is not known, so none
   * offered is no sign that none can.
   */
  starting?: true
}

/** A queue lane as pages see it: `slots` is how many of its runs go at once. */
export interface RunLane {
  id: string
  slots: number
}

/** Making a picture from its recipe, or running its edit steps. */
export type RunKind = 'generate' | 'steps'

/** The project whose kept runs were damaged as it was opened, so that some of its tasks are lost. */
export interface LostTasks {
  /** Its name. */
  project: string
  /** One of a platform may be among them, which goes on charging for it. */
  mayBill: boolean
}

/**
 * A request that cost money, or may, and whose run is over: only the account that sent it sees it. `unknown`: whether the
 * platform got it is not known. `lost`: the platform has it, and no run waits for it. `cancelling` and `stopped`: the
 * person called it off, and the platform has yet to say that it is cancelled, or did not. `completed`: it was done all
 * the same, and is on its card; `made`: the same of an edit step, which uses it as it runs again. `expired`: it was done
 * and is paid for, and what it made cannot be had any more. `failed`: the platform says it made nothing.
 */
export interface OpenRequest {
  id: string
  /** What it was for: 生成, or its edit step's name. */
  title: string
  node?: string
  /** What it makes of its card; absent for one that is over, and for one beside the runs. */
  kind?: RunKind
  /** The edit step of its card it was for. */
  step?: string
  /** Who sent it, for the owner of a project they may not open any more, who sees to it in their place. */
  by?: string
  /** Its card or its edit step was deleted, so what it makes has no place until an undo brings that back. */
  homeless?: true
  platform?: string
  /** The platform's own page of what the account asked for. */
  page?: string
  at: number
  status: 'unknown' | 'lost' | 'cancelling' | 'stopped' | 'completed' | 'made' | 'expired' | 'failed'
  cost?: Cost
  /**
   * Its platform made it, and `cost` is spent, but what it made is not in the project yet: `reconnect` fetches it, or
   * `checkRequest` one that was called off.
   */
  unfetched?: true
  /** Its platform ended it with nothing made, and charged `cost` for it, or may have; `reconnect` looks at it once more. */
  empty?: 'charged' | 'unsure'
  /** The platform took it and does not know it any more, so whether it was done, and what it cost, cannot be learnt. */
  missing?: true
  /** `reconnect` can go on waiting for it: its card, or its edit step as it is now, takes what it makes. */
  reconnects?: true
  /** Its picture was changed since, and what it makes is of what the picture was made from as it was sent. */
  outdated?: true
  /** Its platform's plugin is not running, so nothing can ask the platform about it now. */
  away?: true
  /** `checkRequest` can ask the platform about it. */
  checkable?: true
  /** What is known of it is not on disk (`saveRequests`). */
  unsaved?: true
}

/** Where a request's end is known: only the person has yet to hear of it. */
export const SETTLED: ReadonlySet<OpenRequest['status']> = new Set(['completed', 'made', 'expired', 'failed'])

/**
 * Categories safe to keep with a failed run. A plugin's own diagnostic codes stay in its process logs. `expired`: the
 * platform made it, and charged for it, but no longer has the result, or gave it only with an answer that did not fit
 * on the disk.
 */
export const RUN_FAILURE_CODES = [
  'expired',
  'unfetched',
  'out_of_memory',
  'memory_taken',
  'incompatible_tier',
  'cuda',
  'no_gpu',
  'model',
  'lora',
  'encode',
  'io',
  'exited',
  'busy',
  'invalid_argument',
  'engine_error',
] as const
export type RunFailureCode = (typeof RUN_FAILURE_CODES)[number]

/** How far a generation came that made some of its pictures and not the others: `made` of the `of` it was to make. */
export interface PartlyMade {
  made: number
  of: number
}

/**
 * How many pictures running a card again, or letting its held run go on, makes that asks for `count`, after `run`: what
 * that did not come to, while the card asks for as many as it did.
 */
export const leftOf = (run: RunState | undefined, count: number): number =>
  run && run.state !== 'running' && run.partial?.of === count ? count - run.partial.made : count

/**
 * A picture's run: `kind` is what it does, making the picture or running its edit steps. A failed one is listed only
 * while it still holds: a generation while the picture is still made from what that run
 * was (`madeFrom`), a run of edit steps while the step it stopped on still reads the same picture with the same call
 * (`failedAt`). Once either changes, the failure says nothing of a run of it now, and an undo that brings it back lists
 * it again.
 */
export type RunState =
  /**
   * `cost` is about what a priced run will cost, the edit steps it goes on to included, and once it has made something,
   * what it has spent so far with what those steps are to cost. `lane` is
   * the place it waits its turn at, a remote machine or a cloud platform (`runs.ts`), with how many of its runs go at
   * once; absent for the kernel's machine, which runs one: a run waits only for those of its own lane. `held` says it
   * waits for a run ahead of it, maybe in another lane, to make a picture it reads, so when it starts is not its lane's
   * to say; the runs behind it in its lane wait with it. `paused` says it was queued when the app or kernel stopped, or is the
   * rest of a run that was under way then, which had made `partial`. It starts only once the person lets it go
   * (`continueRuns`): it has no place in its lane and holds up no run. `unpriced` says that its `cost`
   * leaves out something, or that it has none, as nobody knows the price. `asks` is what of that it was held to no price
   * for as it was started, as one of an agent's, for the press that lets it go to carry.
   */
  | {
      node: string
      state: 'queued'
      kind: RunKind
      cost?: Cost
      lane?: RunLane
      held?: true
      paused?: true
      unpriced?: true
      asks?: ShownRun
      partial?: PartlyMade
    }
  /**
   * `phase` is what the backend is doing, in words, e.g. 加载模型. `step` is, for a run of edit steps, the one under way,
   * by its id and by its place, counting from 0, of the `count` the run goes through, with `base` when the run made the
   * picture before them, which is its first pass. `overdue` says it has taken longer than its model usually does, so it
   * tells no time left. `preview` counts the previews so far; the newest is at `previewUrl(node, preview)` until the run
   * ends. `vram` is the GPU's memory in use, for a run on this machine; `machine` the remote machine a run is on, by id,
   * which pages tell from its state while the connection is lost. `lane` is as for a queued run. `asking` says it waits
   * for the person to answer a question, such as what it costs, and holds up no run meanwhile. `waits` says the step it
   * is on has not begun, as it waits for an engine to start, and what the person may press to go on at once for money.
   * `stopping` says it was called off and has yet to end, so it tells no cost; with `unanswered`, what it runs on has not
   * answered that in time, and the person may restart it (`restartEngine`).
   */
  | {
      node: string
      state: 'running'
      kind: RunKind
      progress: number
      phase?: string
      step?: { id: string; index: number; count: number; base?: true }
      etaSeconds?: number
      overdue?: true
      preview?: number
      cost?: Cost
      unpriced?: true
      vram?: { usedBytes: number; totalBytes: number }
      machine?: string
      lane?: RunLane
      stopping?: true
      unanswered?: true
      asking?: true
      waits?: EngineWait
    }
  /**
   * `kind` is what the run that failed did, so a generation's failure is never put on an edit step. `fixes` are what
   * the kernel can do about the failure, each `applyFix(node, index)` away, then the run goes again: of the pictures it
   * was to make those `left` (`leftOf`), or `all` where the fix changes the recipe, as what was made was of another; one
   * with a `machine` is the person's to do on that machine's card, and one with a `url` at that address in their browser,
   * which the page opens instead. `step` is the edit step a run of steps stopped on; none when it stopped before reaching one,
   * such as on a picture with nothing to edit; `until` the one it was asked to go up to, as running it again does, or
   * without it all of them. `retry` is what the button that runs it again does where that is not the
   * same once more, as it costs more than was shown (`offerWords`), and `instead` what may be pressed beside it, as the
   * run waited for an engine that did not start (`EngineWait`).
   * `lane` is where it was, as for a queued run; absent too for one refused before it was queued.
   * `interrupted` says the run ended without its answer, as one the app was closed on, or left out edit steps, as the
   * card was changed under it, rather than that it failed: pages show it apart from a failure, with `message` in the
   * status form, and offer to make the picture again rather than to retry. `request` is the open request (`OpenRequest`)
   * it ended on, by id, whose job may be waited for again instead.
   * `partial` says what a generation made before it ended: run again, the card makes the rest (`leftOf`).
   * `detail` is what the engine itself said (plugin-api's `RunError.said`) or the system, which pages keep behind 「详情」.
   */
  | {
      node: string
      state: 'failed'
      kind: RunKind
      message: string
      code?: RunFailureCode
      detail?: string
      fixes?: { label: string; runs?: 'left' | 'all'; machine?: string; url?: string }[]
      step?: FailedStep
      until?: string
      retry?: Offer
      instead?: Offer
      lane?: RunLane
      interrupted?: true
      request?: string
      partial?: PartlyMade
    }

/**
 * What a picture would run as now, to read and copy: the request its backend would be sent for its first picture, with
 * every path in it reduced to a file name and no credential in it; who would run it; the files of the backend it uses,
 * with their hashes when the library knows them; its inputs and its edit steps that are on; and the backend's own form
 * of the request, when it has one.
 */
export interface PipelineInfo {
  request: GenerateRequest
  /** Why it would not run now; the request shows what it would send all the same. */
  blocker?: string
  /** Who would run it; left out when no ready backend offers the model. */
  backend?: Provenance['backend'] & { name: string; engine?: Provenance['engine'] }
  /** `autov2` is the short hash A1111 and Civitai show. */
  models: (Provenance['models'][number] & { autov2?: string })[]
  inputs: Input[]
  steps: Step[]
  description?: RequestDescription
}

/** Defaults for a new picture. */
export type Settings = Pick<Recipe, 'model' | 'tier' | 'width' | 'height' | 'count'>

/**
 * The animations that can be turned off on their own: the camera gliding to a place, the canvas coasting after a
 * pan, a detail card flying out of the stack, a picture developing out of star noise, cards unfolding from the corner of the window,
 * the canvas sliding aside for a place beside it (the model library, settings and the like), and the faint starlight
 * things shed as they move.
 */
export type AnimationId = 'glide' | 'coast' | 'flight' | 'develop' | 'unfold' | 'place' | 'sparkle'

/** How the app behaves, as the user likes it. */
export interface Preferences {
  /** What a mouse wheel does on the canvas; a trackpad always pans with two fingers and zooms with a pinch. */
  wheel: 'zoom' | 'pan'
  /** The star field always behind the canvas; off, it shows only on an empty canvas and while the camera flies far. */
  sky: boolean
  /**
   * The small map of the whole canvas in the bottom-right corner, open or folded to a button; `auto` opens it once the
   * content no longer fits the window at half size.
   */
  minimap: 'auto' | 'shown' | 'hidden'
  /** How fast everything moves; `off` puts things in place at once, `system` is off when the system asks for less motion. */
  motion: 'system' | 'off' | 'slow' | 'normal' | 'fast'
  /** The focus view fans a picture's older results back behind it in 3D; without it, they stand in a row above it. */
  depthView: boolean
  /** Animations the user turned off one by one; anything not listed moves as `motion` says. */
  still: AnimationId[]
  /** Which builds to update to: releases, or the build made from main every night. */
  updateChannel: 'stable' | 'nightly'
  /** Whether to look for updates by itself, at start and every few hours. */
  autoUpdate: boolean
  /** What each project may spend before a run that would go past it asks first; null asks never. */
  budget: Cost | null
  /** How the built-in agent works. */
  agent: AgentPreferences
  /** How far the built-in agent goes by itself, where a project has no mode of its own for it. */
  agentMode: ModeSet
  /** 小派 says a line unasked while its conversation is closed: that it is done, or the few things worth bringing up. */
  agentSpeaks: boolean
  /** The mode an external agent begins with, one connected from then on. */
  newAgentMode: Exclude<AgentMode, 'bypass'>
  /**
   * The chords the user gave commands in place of their own, by the command's global id; a command not here keeps its
   * keys, and one with none here has no key.
   */
  keys: Record<string, string[]>
  /** The person has read that a plugin not built in has the app's rights, which the 插件 place says until then. */
  pluginsNoticed: boolean
  /** The person has moved round a canvas, or set what the wheel does, which the canvas says how to do until then. */
  navNoticed: boolean
  /** Runs pictures on remote machines too (`machinesList` and the rest); off until they are billed as they run. */
  remoteMachines: boolean
  /** The 模型库 shows its models as cards or as a list, as last chosen there. */
  modelsView: 'grid' | 'list'
  /** The order the 模型库 lists its models in, as last chosen there. */
  modelsSort: ModelSearch['sort']
  /** The 模型库's section shown last, by id, which its icon opens at again, after a restart too. */
  modelsTab: string
  /** What the canvas's add panel added last, newest first, by its rows' keys; its 最近 lists them. */
  recentAdds: string[]
  /**
   * What the person had a small tool (`SMALL_TOOLS`) run on last for its price, by its engine task: their yes to that
   * model there at what it listed then, and to no other or dearer (`asksNoMore`); none once they took it back. One an
   * older app kept has no prices, and is asked for again.
   */
  taskModels: Record<string, Kept>
  /** The inspector's 高级 section is open, as the person last left it: the sampler's settings and the VAE. */
  advanced: boolean
  /** The folder an export card saved to last, which its 保存到上次的文件夹 saves to again; empty until one has. */
  exportFolder: string
  /** Exports show 「AI 生成」 on what a model made, as their AI 标识 was last left. */
  aiMark: boolean
  /**
   * The projects folder before the person last changed it, whose projects 设置 offers to bring along until it holds none
   * or the person dismisses it; empty when there is none.
   */
  formerProjects: string
}

export interface AgentPreferences {
  /** The login provider to use; null takes the first one logged in. */
  provider: string | null
  /** A model of that provider; null takes the newest its rule finds. */
  model: string | null
  effort: 'low' | 'medium' | 'high'
  /** What a turn's model calls may cost before it is stopped; models are priced in USD. A plan approved for the turn caps the rest. */
  turnCap: { amount: number; currency: 'USD' }
}

/** A plugin found on this machine, and where it stands. */
export interface PluginInfo {
  id: string
  name: string
  version: string
  /** Its licence, an SPDX expression, when its manifest gives one. */
  license?: string
  /** What it does, who made it, its own page and where its source is, as its manifest gives them. */
  description?: string
  author?: string
  homepage?: string
  repository?: string
  /** Its folder, to open for the user. */
  dir: string
  /** Comes with the app; it can be turned off but not removed. */
  builtIn: boolean
  enabled: boolean
  /**
   * `off` is turned off by the user; `crashed` waits to restart after its process exited, and `struck` is left off
   * after crashing too often, until the user turns it on again; `idle` has nothing to run (no host code);
   * `blocked` is a version the plugin catalog blocks, which runs nothing and cannot be turned on, `reason` saying why.
   * `detail` is what the system said of a failed start, for 「详情」.
   */
  state: 'starting' | 'active' | 'failed' | 'crashed' | 'struck' | 'off' | 'idle' | 'blocked'
  reason?: string
  detail?: string
  /** While `crashed`: in how many milliseconds, counted from when it crashed, its process starts again. */
  restartIn?: number
  /**
   * An agent wrote it from the platform's docs at `docs`, and its last requests failed one after another (REPAIR_AFTER
   * in providerHealth.ts): what the platform said, oldest first. An agent's turn can repair it, never by itself.
   */
  repair?: { docs: string; errors: string[] }
  settings: PluginSetting[]
  credentials: CredentialInfo[]
  /** The programs the kernel keeps running for it (`context.process`). */
  processes: PluginProcess[]
  /**
   * Its page module while the page may load it, with the address to import it from, `<base>plugins/<id>@<version>/ui/<file>`
   * (`base` as the kernel is served under).
   * The kernel serves the same files whatever follows the `@`, so a page that must import the module afresh adds to it.
   */
  ui?: { entry: string }
}

/**
 * Why a plugin left off after crashing too often (`struck`) runs nothing, and how to try again: its row on the plugins
 * page and its backends in 引擎与平台 say it.
 */
export const STRUCK_REASON = '插件进程多次崩溃，已停止运行。在「插件」中停用后再启用即可重试。'
/** Why the backends of a plugin that did not start (`failed`) run nothing. */
export const FAILED_REASON = '插件启动失败'

/** A program kept running for a plugin, as settings show it. */
export interface PluginProcess {
  name: string
  state: ProcessState
  pid?: number
  port?: number
  /** Why it last went down, while it is not running. */
  lastError?: string
}

export interface Plugins {
  plugins: PluginInfo[]
  /** Folders that look like plugins but cannot be used, or declarations of theirs that were left out, and why. */
  problems: { dir: string; reason: string; detail?: string }[]
  /** The kernel was started with `--allow-unlisted-plugins`, so `installPlugin` takes a folder or an archive. */
  allowsUnlisted: boolean
}

/** A plugin the plugin catalog offers, against the copy on this machine. */
export interface CatalogPlugin {
  id: string
  name: string
  version: string
  license?: string
  /** What it does, as its manifest says. */
  description?: string
  /** Of its archive, in bytes. */
  size: number
  /** The version on this machine, built in or installed. */
  installed?: string
  /** The catalog's version is newer than the one installed, and not blocked; never for a `--plugins` copy. */
  update: boolean
  /** Why the catalog's version is blocked. */
  blocked?: string
}

export interface PluginCatalogInfo {
  plugins: CatalogPlugin[]
  /** When the catalog in use was made; absent while none was read. */
  generated?: string
}

/** What a plugin emitted for its pages with `context.events.emit(topic, payload)`. */
export interface PluginEvent {
  plugin: string
  topic: string
  payload: Json
}

/** One thing the app or a plugin declares under `contributes`, as the kernel indexed it. */
export type Contribution<K extends Kind = Kind> = K extends Kind
  ? {
      /** The plugin's id; the app's own is `picreation.app`. */
      plugin: string
      /** Public attribution for model sheets, also for members who cannot see the plugin's settings. */
      pluginName?: string
      version: string
      /** The plugin is not turned off; its declarations are listed either way. */
      enabled: boolean
      builtIn: boolean
      kind: K
      /** Unique per plugin and kind. */
      id: string
      data: ContributionData[K]
    }
  : never

/** Every declaration of the app and the plugins found: declarations only, never a credential's value. */
export interface ContributionsState {
  entries: Contribution[]
}

/**
 * A runtime the app or a plugin provides to plugins. `bundled` came with the app, `system` was found on the machine (and
 * neither is ever removed by the app), `installed` was downloaded by the app or its plugin, `update` is downloaded with a
 * newer version out (`latest`), `missing` is none of these and is downloaded when a plugin needs it or the user asks.
 */
export interface ComponentInfo {
  id: ComponentId
  /** Who provides it: the app (`picreation.app`) or a plugin, by id. */
  owner: string
  /** Of one of NVIDIA's libraries, its own name, such as cuDNN; `cuda` tells the builds of one name apart. */
  name: string
  /** For one of NVIDIA's libraries, the CUDA major it is built for. */
  cuda?: number
  /** What it is for, in words for the user. */
  purpose: string
  /** Under what licence the app's own copy of it comes, in words for the user. */
  licence?: string
  /** `unavailable`: it cannot run on this machine (see `problem`), e.g. a CUDA library without a new enough driver. */
  state: 'bundled' | 'system' | 'installed' | 'missing' | 'downloading' | 'update' | 'failed' | 'unavailable'
  /** What the system said of `problem`, for 「详情」. */
  detail?: string
  /** Where to fix what keeps it `unavailable`, such as NVIDIA's driver page. */
  link?: string
  /** The program, or for a library the folder that holds it. */
  path?: string
  version?: string
  /** For FFmpeg: the encoders the build in use has, by FFmpeg's names (libsvtav1, libvpx-vp9, libx264…); absent when its list did not come. */
  encoders?: string[]
  latest?: string
  /** Bytes to download, when known. */
  size?: number
  /** Bytes the app's own download takes on disk, which removing it frees; absent for one a plugin provides. */
  disk?: number
  progress?: { fraction: number; bytesPerSecond?: number; etaSeconds?: number }
  /** Why the last download failed, why it is `unavailable`, or, while `missing`, why the last look for it failed. */
  problem?: string
}

/** A Python environment a plugin declares (`pythonEnvs`), which the kernel builds from the plugin's lock. */
export interface EnvInfo {
  plugin: string
  id: string
  /** The backend's id in the manifest, absent for an environment shared by the plugin. */
  backend?: string
  name: string
  note?: string
  /** About how many bytes installing it downloads, when its plugin tells; without `python`, which it may bring too. */
  bytes?: number
  /** The major and minor version of the Python it is built from, e.g. '3.12'. */
  python?: string
  /**
   * `ready`: the plugin gets its Python. `outdated`: made from an older lock than the plugin has now and not rolled back
   * to by the user, or the Python it was made from is gone.
   */
  state: 'absent' | 'installing' | 'ready' | 'outdated' | 'failed'
  progress?: { fraction: number; phase: string }
  /** Why the last install failed. */
  problem?: string
  /** What uv or the system said of it, for 「详情」. */
  detail?: string
  /** A previous ready environment is kept, so rollback can go back to it. */
  previous: boolean
}

/**
 * Who holds the GPU's memory, as the kernel last looked (`gpu/monitor.ts`): each of our local runtimes by its plugin,
 * and the other programs on the machine by their process names.
 */
export interface GpuState {
  devices: { index: number; name: string; totalBytes: number; usedBytes?: number }[]
  /** Our runtimes: the plugins that used the GPU and were not asked to free it since, or whose programs hold memory on it. */
  holders: { plugin: string; name: string; bytes: number; busy: boolean }[]
  /** Programs that are not ours; `bytes` is undefined where the driver does not say, as under Windows WDDM. */
  others: { pid: number; name: string; bytes?: number }[]
  /** `high` once a device's memory is more than 90 % used. */
  pressure: 'ok' | 'high'
}

/** Facts about the app and where it keeps things, for the settings. */
export interface AppInfo {
  name: string
  version: string
  /** Where new projects are made. */
  projects: string
}

/** One of a person's own projects, with the ids its recipes name models, LoRAs and VAEs by, as the 模型库 lists them. */
export interface ProjectModels {
  name: string
  refs: string[]
}

/** Where a project went when it was moved into another folder. */
export interface MovedProject {
  from: string
  to: string
}

/** A project in the library: one in the projects folder, or one opened from elsewhere. */
export interface ProjectSummary {
  /** Stands for the folder in addresses, so a thumbnail is never fetched by path: `library/<key>/thumbs/<width>/<asset>`. */
  key: string
  dir: string
  name: string
  /** When its project.json was last written, in ms since the epoch. */
  modified: number
  /** When its folder was made, in ms since the epoch; absent once that is gone. */
  created?: number
  /** Its place among the projects opened last, 0 being the one opened most recently; absent when not among them. */
  opened?: number
  pictures: number
  /** How many of `pictures` are videos, which the library counts apart. */
  videos: number
  /** What its assets/ folder holds, in bytes. */
  bytes: number
  /** The format of its project.json, and the app version that wrote it. */
  format: number
  app?: string
  open: boolean
  /** Not a folder of the projects folder: the folder is the user's own, so the project is only ever removed from the list. */
  elsewhere?: true
  /** On a server, the name of the person who shared it with this one; only they rename, trash or share it. */
  owner?: string
  /** On a server, with `owner`: whether the person may change the project shared with them, or only look at it. */
  role?: ProjectRole
  /** On a server, the person's own, which they shared with others. */
  shared?: true
  /** A project opened before whose folder is gone; it has nothing else to show. */
  missing?: boolean
  /**
   * Why its project cannot be read by this app, such as a newer format or a folder it may not open; it then shows no
   * pictures.
   */
  problem?: string
  /** The picture its card shows: the one its film opens with, else its newest; absent when it has none. */
  cover?: string
  /** The first words of its script, for a card with no picture to show. */
  words?: string
  /** Shots in its storyboards, those of all its episodes together. */
  shots?: number
  /** Seconds its episodes run, each by its first cut, when there are pictures to play. */
  duration?: number
  /** How many episodes the project has, omitted for a standalone episode. */
  episodes?: number
}

/** A model, LoRA or VAE a project's recipes name, as a project bundle records it for the machine it is opened on. */
export interface NeededModel {
  /** The id the recipes name it by. */
  ref: string
  name: string
  sha256?: string
  /** The short hash A1111 and Civitai show (`autoV2`). */
  autov2?: string
  /** The model library's ids of the same model in other formats, any of which answers for it (`RecipeRef`). */
  alternates?: string[]
  kind?: string
  /** Where it was downloaded from or found, as the model library recorded it. */
  sources: string[]
  /** Whether this machine has it: its library holds a file of that hash, or, with no hash known, a backend offers it. */
  present: boolean
}

/** A project imported from a bundle, and what it needs that this machine lacks. */
export interface ImportReport {
  dir: string
  name: string
  pictures: number
  models: NeededModel[]
  plugins: { id: string; version: string; installed: boolean }[]
  /** On a server, the address of the project's page, which the page goes to. */
  navigate?: string
  /**
   * The sample board the app came with, which opens to be looked at: what its pictures lack is told on a card once the
   * person runs it, not as the project opens.
   */
  sample?: true
}

/** An app version run on this machine, the project format it wrote, and when it last started, in ms since the epoch. */
export interface Install {
  version: string
  format: number
  at: number
}

/** One line of the app's log. */
export interface LogEntry {
  /** Counts up for the kernel's life, so a page can tell the lines it has from new ones. */
  seq: number
  /** When, in ms since the epoch. */
  time: number
  /** A plugin's id, or `kernel`. */
  source: string
  level: LogLevel
  message: string
}

/** The newest log lines, and how many errors among all lines the user has not seen yet. */
export interface LogState {
  entries: LogEntry[]
  unseen: number
  /** The file the log is also written to, on the kernel's machine; absent when it cannot be written. */
  file?: string
}

/** Log lines since the last batch, and the unseen count after them; a batch without lines says the count changed. */
export interface LogBatch {
  entries: LogEntry[]
  unseen: number
}

export interface History {
  undo?: string
  /** The revision the step `undo` names last wrote at, which tells it from another step of the same name. */
  undoRev?: number
  /** The cuts, by their records' ids, that the step `undo` names changed, or whose comments it did; absent for none. */
  undoCuts?: string[]
  /** The cuts under which taking it back changes something an answer about them would be lost by: how long a shot lasts, or the film around them. */
  undoOver?: string[]
  redo?: string
  /** The revision at which the step `redo` names was last taken back, as `undoRev` tells it apart. */
  redoRev?: number
  redoCuts?: string[]
  redoOver?: string[]
}

/**
 * Everything a page starts from. What a channel carries is empty for a principal that may not hear that channel, as are
 * `project.dir` without `edit` and `app.projects` without `own`: paths on the kernel's machine.
 */
export interface Session {
  /** Revisions are meaningful only for this opening of a project, even after a restart at the same path. */
  documentId: string
  /** `owner` names, on a server, the person who shared the project with this one, who alone renames and publishes it. */
  project: { name: string; dir: string; owner?: string }
  document: ProjectDocument
  rev: number
  history: History
  /** Whether the project's file has the changes, as on `save`, so a page that opens after a failed save shows it. */
  saved: SaveState
  backend: BackendInfo
  runs: RunState[]
  openRequests?: OpenRequest[]
  /**
   * What the project spent outside runs, on calls to language models and tools' own requests, as on `llmSpent`: on a
   * server, what the person the session is for spent so. No picture records it.
   */
  llmSpent: Cost[]
  /** What the project has spent, as on `spent`. */
  spent: Cost[]
  /** As on `agents`. */
  agents?: AgentAtWork[]
  /** As on `filmJob`; null when there was none since the project opened, nor one that its opening interrupted. */
  filmJob: FilmJob | null
  settings: Settings
  preferences: Preferences
  app: AppInfo
  plugins: Plugins
  contributions: ContributionsState
  components: ComponentInfo[]
  envs: EnvInfo[]
  /** As on `gpu`. */
  gpu: GpuState
  models: ModelsState
  downloads: DownloadsState
  /** The questions waiting for an answer, as on `asks`. */
  asks: PendingAsk[]
  /** What agents wait for the person to decide, as on `questions`. */
  questions: AgentQuestion[]
  /** How many errors in the log the user has not seen. */
  unseenLogs: number
  /** Whose token the page holds, and what it may do. */
  principal: PrincipalInfo
  /** The server the kernel runs on for its gateway, and whether the person is its owner; none on a single-user kernel. */
  server?: { name: string; role: 'owner' | 'member' }
  /** Something to tell the user once, when the page loads. */
  notice?: string
  /** Told once likewise, of the project last opened with some of its tasks lost. */
  lostTasks?: LostTasks
  /** The server's worker, as `server` is on the channel; only a kernel that runs on one has it (`KernelOptions.clientOf`). */
  serverState?: ServerInfo
}

/**
 * The server's worker as its people see it: whether the kernel reaches it now, and what it last said of itself (none
 * before it was first reached).
 */
export interface ServerInfo {
  online: boolean
  view: ServerView | null
  /** What its owner charges the people using it for an hour of its GPU (`ServerState.rate`); null while it is free. */
  rate?: Cost | null
  /** The server shuts its machine down at `at`, ms since the epoch: it reached the cost cap its owner set. */
  closing?: { at: number; reason: 'cap' }
}

/** What the `project` channel says when another project opened. */
export interface ProjectSwitch {
  by: string
  client?: string
}

/**
 * What a call that opens a project answers on a server, where each project has a page of its own: the address the
 * page goes to. A single-user kernel opens the project in place, answers null, and its pages hear `project`.
 */
export interface Navigation {
  navigate: string
}

/** What the `person` channel says: the person's own preferences and defaults for new pictures, after they changed. */
export interface PersonNews {
  /** Whose they are; only that person's streams hear them. */
  account: string
  settings: Settings
  preferences: Preferences
}

/** A change to the document, with the labels of the steps the hearer's undo and redo would take next. */
export interface Update {
  broadcast: Broadcast
  history: History
}

/** Those steps where the document, at revision `rev`, did not change: 小派 began a turn, whose steps are nobody's to undo till then, or ended it. */
export interface HistoryNews {
  rev: number
  history: History
}

/**
 * Whether the open project's changes are in its file: being written, written, or the last write failed, with why. Sent
 * as it changes, so a burst of changes is one `saving` and one outcome.
 */
export type SaveState = { state: 'saving' | 'saved' } | { state: 'failed'; reason: string }

/** A page is always the person at the keyboard; the kernel fills in the actor. */
export type Request = Omit<Invocation, 'actor' | 'turn' | 'account'> & {
  /** Deferred writes belong to the project where the person started editing, even across a project switch. */
  documentId?: string
  /** The person's one stay in a field, or a mark with the run it starts by itself, whose writes undo as one step. */
  visit?: string
}

/**
 * A folder or file on the kernel's machine, by its absolute path, which a page cannot build itself; a member's page on a
 * server gets it from their own folder (`ownFolder.ts`).
 */
export interface Place {
  name: string
  path: string
}

/** One thing in a folder. `size` is in bytes, for files. */
export interface FolderEntry extends Place {
  kind: 'file' | 'folder'
  size?: number
}

export interface Folder {
  /** The folder, as an absolute path (from their own folder for a member on a server). */
  path: string
  /** The folders from the top of its drive down to it, itself last. */
  trail: Place[]
  /** Folders first, then files, each by name. */
  entries: FolderEntry[]
}

/** A stored picture as it shows, and the recipe it carries from the tool that made it, if any. */
export interface PictureInfo {
  width: number
  height: number
  /** Built on the recipe a new picture would start from; null when the file carries none PiCreation reads. */
  recipe: Recipe | null
  /** The importer that read the recipe, by the name its plugin gives it. */
  importer?: string
  /** The name the file gives the picture. */
  name?: string
  /** What the file sets that the recipe does not take, as the import notice names it (`FoundRecipe.unread`). */
  unread?: string[]
}

/**
 * The recipe an importer read in a file, by the name its plugin gives that importer, with the name the file gives it,
 * and what the file sets that the recipe does not take: what the importer reads into no setting, by the tool's names,
 * and a sampler or scheduler the model's backend does not offer.
 */
export interface FoundRecipe {
  importer: string
  recipe: Recipe
  name?: string
  unread?: string[]
}

/**
 * What the kernel answers, one table per domain in `calls/`, each call with the schemas of its arguments. Paths are on
 * the kernel's machine, which is not always the one the page runs on.
 */
export const CALLS = {
  ...agentCalls,
  ...documentCalls,
  ...assetsCalls,
  ...projectCalls,
  ...runtimesCalls,
  ...bundleCalls,
  ...colabCalls,
  ...filmCalls,
  ...workprintCalls,
  ...productionCalls,
  ...studioBatchCalls,
  ...backendsCalls,
  ...pluginsCalls,
  ...modelsCalls,
  ...materialsCalls,
  ...downloadsCalls,
  ...componentsCalls,
  ...filesCalls,
  ...firstRunCalls,
  ...deliveryCalls,
  ...logsCalls,
  ...askCalls,
  ...accessCalls,
  ...machinesCalls,
  ...collaborationCalls,
  ...sitesCalls,
  ...viewCalls,
  ...activityCalls,
} satisfies CallTable

export type Calls = ClientCalls<typeof CALLS> & {
  /** Stores a picture's bytes in the project and returns its asset id. Served as `POST /assets`, not as a call. */
  importImage(bytes: Uint8Array): Promise<string>
}

/**
 * Whose news a channel carries. `machine` and `project` channels go to every stream that may hear them, as each page
 * sees the same machine and project. A `person` channel is made for each stream from its principal (`personal.ts`): one
 * person's keys, logins, spending and questions are never another's to see.
 */
export type ChannelKind = 'machine' | 'project' | 'person'

/**
 * A channel of each kind, with the scope a stream needs to hear it, as its calls need: what is on it is what those
 * calls answer. The payload type is never read; it only lets the channel names be listed from the same table.
 */
const channel =
  <K extends ChannelKind>(kind: K) =>
  <T>(scope: Scope) =>
    ({ scope, kind }) as { scope: Scope; kind: K; payload: T }
const machine = channel('machine')
const project = channel('project')
const person = channel('person')

/** What the kernel pushes, by channel. A new channel is one line here. */
export const EVENTS = {
  /** The built-in agent's providers, turns under way and receipts, after any of them changed. */
  agent: person<AgentState>('edit'),
  /** A turn of the hearer's conversation with 小派, as it goes on, or that the conversation was cleared. */
  talk: person<TalkNews>('edit'),
  update: project<Update>('view'),
  history: project<HistoryNews>('view'),
  save: project<SaveState>('view'),
  runs: project<RunState[]>('view'),
  openRequests: person<OpenRequest[]>('view'),
  /**
   * What the open project's calls to language models and tools have cost, per currency, after another was recorded: on
   * a server, what the hearer spent so.
   */
  llmSpent: person<Cost[]>('view'),
  /**
   * What the open project has spent, per currency, as the budget weighs it, after the ledger recorded another cost: on
   * a server, what the hearer spent there.
   */
  spent: person<Cost[]>('view'),
  /** The agents at work in the project, those that wait for an answer first, ten times a second at most. */
  agents: person<AgentAtWork[]>('view'),
  /** An entry of 活动 that is new or changed, of the open project or of the hearer's own settings. */
  activity: person<ActivityNews>('view'),
  /** Problems the kernel hit on its own, such as a failed save, in words for the user. */
  error: machine<string>('view'),
  backend: person<BackendInfo>('view'),
  /** The plugins; whoever may not run the machine hears only those they key themselves, with their own keys (`personal.ts`). */
  plugins: person<Plugins>('own'),
  /** Everything the app and the plugins declare, after the plugins were (re)loaded. */
  contributions: machine<ContributionsState>('view'),
  /** The app's runtimes; it needs `admin`, as their calls do, and names where each is on the kernel's machine. */
  components: machine<ComponentInfo[]>('admin'),
  /** The plugins' Python environments, after one was declared or moved on, and by the percent while one installs. */
  envs: machine<EnvInfo[]>('view'),
  /**
   * Who holds the GPU's memory, when a figure moved by more than 64 MiB or the holders changed. It needs `admin`, as
   * `gpuFree` does: it names the other programs running on the kernel's machine.
   */
  gpu: machine<GpuState>('admin'),
  /**
   * Another project was opened; the session is a new one. `by` names who opened it, and `client` is the page they did it
   * from, if it was one, which needs no telling.
   */
  project: project<ProjectSwitch>('view'),
  /** The project is gone from under its pages, such as trashed by its owner on a server; says who did what. */
  closed: project<string>('view'),
  /** Who has a page open on the project, after someone came or left; each page hears it once its stream is open. */
  clients: project<Presence[]>('view'),
  /** How far an export to a folder is. */
  export: project<ExportProgress>('own'),
  /** What the project does with FFmpeg for its film, as it starts, by the percent, and as it ends. */
  filmJob: project<FilmJob>('view'),
  /** A private, short-lived link for the page, never part of an agent's tool result. */
  handoff: project<{ account: string; name: string; download: string }>('own'),
  /** The open project's shares, after one was made, revoked, viewed or liked. */
  shares: project<ShareInfo[]>('own'),
  /** New log lines, a few times a second at most. */
  log: machine<LogBatch>('admin'),
  models: machine<ModelsState>('view'),
  /** How 素材库 stands, once a second at most while its files are read. */
  materials: person<MaterialsState>('own'),
  /** The queue, a few times a second at most while something downloads. */
  downloads: machine<DownloadsState>('admin'),
  /** The remote machines, as `machinesList` answers, after any of them changed; none while `remoteMachines` is off. */
  machines: machine<MachinesState>('admin'),
  /**
   * Google Colab was added or removed, or a task there took, gives back or gave back its GPU. A page that shows it asks
   * again (`colabStatus`), as that answers only the owner's own pages on this computer.
   */
  colab: machine<null>('admin'),
  /** Each step of installing the worker on a machine being added, as it begins, ends or fails (`machineInstall`). */
  machineInstall: machine<MachineInstallStep>('admin'),
  /** Each step of opening a machine to several people or updating its server, as it begins, ends or fails. */
  machineServe: machine<MachineServeStep>('admin'),
  /** A worker's idle time, for its client, after each change; a kernel that is no worker never sends it. */
  idle: machine<IdleState>('admin'),
  /**
   * The server's worker a kernel runs on, after it changed, which everyone at a page may see; what of it is a person's
   * own (places in line, requests, a download's speed and source) goes to that person alone, as several people may
   * share the project's kernel (`personal.ts`). A worker tells its clients the same at most once a second, with no
   * account's places in line, as every client hears it alike.
   */
  server: person<ServerInfo>('view'),
  /**
   * The plugins a kernel on a server's worker runs were changed by the server's owner: a worker tells its clients, which
   * ask again what to run (`personPlugins`), and such a kernel tells its pages when it would now run others, which it
   * does once it starts again.
   */
  pluginsChanged: machine<null>('view'),
  /** The questions waiting for an answer, after one is asked or ends; each page shows those for it. */
  asks: person<PendingAsk[]>('edit'),
  /** What the hearer's agents wait for them to decide in the open project, after any of it changed. */
  questions: person<AgentQuestion[]>('edit'),
  /** One of those is over, told before `questions` leaves it out, for a page that has it open to say how. */
  questionOver: person<QuestionOver>('edit'),
  /** A person's own preferences and defaults, after a page of theirs elsewhere changed them, as on a server's other kernels. */
  person: person<PersonNews>('own'),
  /**
   * The plugins' events for their pages, at most 20 a second per plugin. It needs `edit`, as `pluginCall` does: what a
   * plugin emits is up to its code.
   */
  plugin: project<PluginEvent>('edit'),
  /** What the kernel asks one page to show, such as an agent pointing at pictures; each page acts on those for it. */
  view: project<ViewCommand>('edit'),
}

export type Events = { [C in keyof typeof EVENTS]: (typeof EVENTS)[C]['payload'] }

export type Channel = keyof Events

export interface Api extends Calls {
  /** Listens to one channel; returns a function that stops listening. */
  on<C extends Channel>(channel: C, listener: (payload: Events[C]) => void): () => void
}

/** The calls served as `POST /rpc/<name>` with a JSON array of arguments; pictures are uploaded with `POST /assets`. */
export const RPC_CALLS = Object.keys(CALLS) as (keyof typeof CALLS)[]

export const CHANNELS = Object.keys(EVENTS) as Channel[]

/** The version of the HTTP protocol; a client refuses a kernel that speaks another one. Raise it on any incompatible change. */
export const PROTOCOL = 3

/** What `GET /hello` answers, without a token. */
export interface Hello {
  app: 'PiCreation'
  version: string
  protocol: number
}

/*
 * The addresses below are relative to the page's base (`document.baseURI`), which is the kernel's `base`: `/` on a
 * desktop, `/p/<project>/` on a server. A page uses them as they are, in `src`, `href` and `fetch`, which resolve them
 * against the base; the kernel prefixes its base to the one it hands out.
 */
/** A picture, video or sound, served by the kernel with ranges for seeking; ids are hashes of the bytes, so the URL never changes what it shows. */
export const assetUrl = (asset: string): string => `assets/${asset}`
/**
 * A WebP of an asset `width` pixels wide at most, for pictures shown small; made on first use and kept. A browser keeps
 * what an address showed for good, so `v` goes up when they are made otherwise: from 2 on, photos stand upright.
 */
export const thumbUrl = (asset: string, width: ThumbWidth = 256): string => `thumbs/${width}/${asset}?v=2`
/** `thumbUrl` of a picture in another project of the last `listProjects`, which names that project by its `key`. */
export const libraryThumbUrl = (key: string, asset: string, width: ThumbWidth): string => `library/${key}/${thumbUrl(asset, width)}`
/** The file `hash` of 素材库 (`MaterialTile.hash`), served as `assetUrl` serves an asset. */
export const materialUrl = (hash: string): string => `materials/${hash}/file`
/** A WebP of a picture of 素材库, as `thumbUrl` of an asset. */
export const materialThumbUrl = (hash: string, width: ThumbWidth): string => `materials/${hash}/thumbs/${width}`
/** An icon file of plugin `plugin` that its manifest or a site of it names, by its path in the plugin folder. */
export const pluginIconUrl = (plugin: string, path: string): string =>
  `plugins/${encodeURIComponent(plugin)}/icons/${path.split('/').map(encodeURIComponent).join('/')}`
/** The newest preview of a running picture; the count makes each new one a new address, so no cache serves the last. */
export const previewUrl = (node: string, count: number): string => `previews/${encodeURIComponent(node)}?v=${count}`
