/** What the kernel offers a page: the calls it answers and the events it pushes, as in-process types and over HTTP. */
import type { Broadcast, Invocation, Outcome, ProjectDocument } from '@picreation/core'
import type {
  BackendCatalog,
  Capability,
  CheckResult,
  ComponentId,
  Cost,
  Library,
  LibraryState,
  LogLevel,
  ModelCard,
  ModelChoice,
} from '@picreation/plugin-api'
import type { ExportOptions, ExportProgress, ExportResult, PicturePick, SheetOptions, ShareInfo } from './delivery'
import type { Recipe } from './image'
import type { DownloadsState, ModelDownload, ModelsState, NetSettings } from './models'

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
  type: 'secret' | 'text'
  title: string
  description?: string
  optional?: boolean
  saved: boolean
  /** A saved `text`. */
  value?: string
}

/** What the page may ask of the active backend's library. */
export type LibraryMethod = Exclude<keyof Library, 'state' | 'onChange'>
export const LIBRARY_METHODS: readonly LibraryMethod[] = ['download', 'cancel', 'remove', 'use', 'refresh']

/** A model with the backend that runs it, and what it can do spelled out. */
export interface BackendModel extends ModelChoice {
  backend: string
  capabilities: Capability[]
}

/**
 * The backend that makes pictures now and what it offers, with the models of every other backend that is ready after
 * its own, since a run goes to the backend whose model it uses; and the backends the user could pick.
 */
export interface BackendInfo extends Omit<BackendCatalog, 'models'> {
  id: string
  name: string
  models: BackendModel[]
  /** `missing` is the title of the first credential the backend's plugin needs that is not filled in. */
  backends: { id: string; name: string; plugin: string; ready: boolean; cloud?: boolean; missing?: string }[]
  /** The settings of the plugin the backend comes from. */
  settings: PluginSetting[]
  /** The credentials that plugin asks for. */
  credentials: CredentialInfo[]
  /** The engines and models it offers to download, when it has any. */
  library?: LibraryState
}

export type RunState =
  | { node: string; state: 'queued' }
  /**
   * `phase` is what the backend is doing, in words, e.g. 加载模型. `preview` counts the previews so far; the newest is
   * at `previewUrl(node, preview)` until the run ends.
   */
  | { node: string; state: 'running'; progress: number; phase?: string; etaSeconds?: number; preview?: number }
  | { node: string; state: 'failed'; message: string }

/** Defaults for a new picture. */
export type Settings = Pick<Recipe, 'model' | 'tier' | 'width' | 'height' | 'count'>

/**
 * The animations that can be turned off on their own: the camera gliding to a place, the canvas coasting after a
 * pan, a detail card flying out of the stack, a picture developing out of star noise, settings unfolding from the star,
 * and the faint starlight things shed as they move.
 */
export type AnimationId = 'glide' | 'coast' | 'flight' | 'develop' | 'unfold' | 'sparkle'

/** How the app behaves, as the user likes it. */
export interface Preferences {
  /** What a mouse wheel does on the canvas; a trackpad always pans with two fingers and zooms with a pinch. */
  wheel: 'zoom' | 'pan'
  /** The star field behind the canvas. */
  sky: boolean
  /** The small map of the whole canvas in the bottom-right corner. */
  minimap: boolean
  /** How fast everything moves; `off` puts things in place at once, `system` is off when the system asks for less motion. */
  motion: 'system' | 'off' | 'slow' | 'normal' | 'fast'
  /** Opening a picture tilts the camera into its stack of detail cards; without it, the details unfold under the recipe bar. */
  depthView: boolean
  /** Animations the user turned off one by one; anything not listed moves as `motion` says. */
  still: AnimationId[]
  /** Which builds to update to: releases, or the build made from main every night. */
  updateChannel: 'stable' | 'nightly'
  /** Whether to look for updates by itself, at start and every few hours. */
  autoUpdate: boolean
  /** What each project may spend before a run that would go past it asks first; null asks never. */
  budget: Cost | null
}

/** A plugin found on this machine, and where it stands. */
export interface PluginInfo {
  id: string
  name: string
  version: string
  /** Its folder, to open for the user. */
  dir: string
  /** Comes with the app; it can be turned off but not removed. */
  builtIn: boolean
  enabled: boolean
  /**
   * `off` is turned off by the user, `struck` left off after crashing the plugin host; `idle` has nothing to run (no
   * host code).
   */
  state: 'starting' | 'active' | 'failed' | 'struck' | 'off' | 'idle'
  reason?: string
  settings: PluginSetting[]
  credentials: CredentialInfo[]
}

export interface Plugins {
  plugins: PluginInfo[]
  /** Folders that look like plugins but cannot be used, and why. */
  problems: { dir: string; reason: string }[]
}

/**
 * A runtime the app provides to plugins. `system` was found on the machine (and is never removed by the app),
 * `installed` was downloaded by the app, `update` is downloaded with a newer version out (`latest`), `missing` is
 * neither and is downloaded when a plugin needs it or the user asks.
 */
export interface ComponentInfo {
  id: ComponentId
  name: string
  /** What it is for, in words for the user. */
  purpose: string
  /** `unavailable`: it cannot run on this machine (see `problem`), e.g. a CUDA library without a new enough driver. */
  state: 'system' | 'installed' | 'missing' | 'downloading' | 'update' | 'failed' | 'unavailable'
  /** Where to fix what keeps it `unavailable`, such as NVIDIA's driver page. */
  link?: string
  /** The program, or for a library the folder that holds it. */
  path?: string
  version?: string
  latest?: string
  /** Bytes to download, when known. */
  size?: number
  progress?: { fraction: number; bytesPerSecond?: number; etaSeconds?: number }
  /** Why the last download failed, or why it is `unavailable`. */
  problem?: string
}

/** Facts about the app and where it keeps things, for the settings card. */
export interface AppInfo {
  name: string
  version: string
  /** Where new projects are made. */
  projects: string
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

/** The newest log lines, and how many warnings and errors among all lines the user has not seen yet. */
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
  redo?: string
}

export interface Session {
  project: { name: string; dir: string }
  document: ProjectDocument
  rev: number
  history: History
  backend: BackendInfo
  runs: RunState[]
  settings: Settings
  preferences: Preferences
  app: AppInfo
  plugins: Plugins
  components: ComponentInfo[]
  models: ModelsState
  downloads: DownloadsState
  /** How many warnings and errors in the log the user has not seen. */
  unseenLogs: number
  /** Something to tell the user once, when the page loads. */
  notice?: string
}

/** A change to the document, with the labels of the steps undo and redo would take next. */
export interface Update {
  broadcast: Broadcast
  history: History
}

/** A page is always the person at the keyboard; the kernel fills in the actor. */
export type Request = Omit<Invocation, 'actor' | 'turn'>

/** A folder or file on the kernel's machine, by its absolute path, which a page cannot build itself. */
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
  /** The folder, as an absolute path. */
  path: string
  /** The folders from the top of its drive down to it, itself last. */
  trail: Place[]
  /** Folders first, then files, each by name. */
  entries: FolderEntry[]
}

/** The tool whose recipe a picture file carried. */
export type RecipeSource = 'PiCreation' | 'A1111' | 'ComfyUI'

/** A stored picture as it shows, and the recipe it carries from the tool that made it, if any. */
export interface PictureInfo {
  width: number
  height: number
  /** Built on the recipe a new picture would start from; null when the file carries none PiCreation reads. */
  recipe: Recipe | null
  source?: RecipeSource
  /** The name the file gives the picture. */
  name?: string
}

/** What the kernel answers. Paths are on the kernel's machine, which is not always the one the page runs on. */
export interface Calls {
  session(): Promise<Session>
  execute(request: Request): Promise<Outcome>
  undo(baseRev?: number): Promise<Outcome>
  redo(baseRev?: number): Promise<Outcome>
  run(nodes: string[]): Promise<void>
  cancel(node: string): Promise<void>
  /** Runs a picture's edit steps that are out of date, in order, as one run of that picture; `cancel` stops it. */
  runSteps(node: string): Promise<void>
  /** Stores a picture's bytes in the project and returns its asset id. */
  importImage(bytes: Uint8Array): Promise<string>
  /**
   * Fetches the picture at an http or https address on the kernel's machine and stores it like `importImage`; refuses
   * anything that is not a picture, larger than 50 MB or slower than 30 s. GIF, AVIF, HEIF and TIFF become PNG.
   */
  importUrl(url: string): Promise<string>
  /** The size of a stored picture and the recipe its file carries. */
  pictureInfo(asset: string): Promise<PictureInfo>
  /** Copies pictures from another project's folder into this one; returns the ids it could not find there. */
  adoptAssets(fromProject: string, assets: string[]): Promise<string[]>
  saveSettings(settings: Settings): Promise<void>
  savePreferences(preferences: Preferences): Promise<void>
  /** Makes new projects in `dir` from now on; returns it. */
  moveProjects(dir: string): Promise<string>
  /** Opens a new project; pages hear `project` and load it. */
  newProject(): Promise<void>
  /** Opens the project in `dir`, making one there when it has none; pages hear `project` and load it. */
  openProject(dir: string): Promise<void>
  renameProject(name: string): Promise<void>
  /**
   * Whether the node's picture would run as it is now, or with `recipe` instead of its own, and about how long it would
   * take and what it would cost.
   */
  check(node: string, recipe?: Recipe): Promise<CheckResult>
  useBackend(id: string): Promise<void>
  savePluginSetting(plugin: string, key: string, value: unknown): Promise<void>
  /** Saves one of a plugin's credentials outside the project and the preferences; '' removes it. */
  saveCredential(plugin: string, key: string, value: string): Promise<void>
  /** What is left on the active backend's account; null when it does not tell. */
  balance(): Promise<Cost | null>
  /** Acts on the active backend's library, e.g. `libraryCall('download', [id])`; see the plugin-api's Library. */
  libraryCall(method: LibraryMethod, args: unknown[]): Promise<void>
  /** Uses model files or folders where they are, never copying them. */
  importModels(paths: string[]): Promise<void>
  /** Stops using an imported folder or file; nothing is deleted. */
  forgetModels(path: string): Promise<void>
  /** Deletes a model the app downloaded; imported ones are refused. */
  removeModel(id: string): Promise<void>
  /** Adds to a model's card; an empty value clears that field. */
  setModelCard(id: string, card: Partial<ModelCard>): Promise<void>
  /** Looks through the model folders again for what was added or removed; with `tools`, for other tools' folders too. */
  rescanModels(tools?: boolean): Promise<void>
  /**
   * Queues a model file into the library's folder, `file` being relative to it; the library takes in the source and
   * card once it is there. Refuses a file that is not a model file.
   */
  downloadModel(request: ModelDownload): Promise<void>
  pauseDownload(id: string): Promise<void>
  /** Queues a paused or failed download again. */
  resumeDownload(id: string): Promise<void>
  /** Stops a download and deletes what it had. */
  cancelDownload(id: string): Promise<void>
  /** Drops finished, failed and cancelled downloads from the list. */
  clearDownloads(): Promise<void>
  saveNetSettings(settings: NetSettings): Promise<void>
  /** Turns a plugin on or off; the plugins load again. */
  enablePlugin(id: string, on: boolean): Promise<void>
  /** Installs the plugin folder or archive at `source`; returns its name. */
  installPlugin(source: string): Promise<string>
  removePlugin(id: string): Promise<void>
  /** Downloads a runtime, or its update; resolves when it is done. */
  componentInstall(id: ComponentId): Promise<void>
  /** Deletes what the app downloaded of a runtime. */
  componentRemove(id: ComponentId): Promise<void>
  /** Looks on the machine again and asks for newer versions. */
  componentCheck(): Promise<void>
  /** What is in a folder, for picking paths without a native dialog. */
  listFolder(path: string): Promise<Folder>
  /** Where to start browsing: the home folder, the projects folder, the drives. */
  folderRoots(): Promise<Place[]>
  /** Writes pictures as files into `folder`, never over a file there; `job` names the export in its `export` events. */
  exportPictures(options: ExportOptions, folder: string, job: string): Promise<ExportResult>
  /** Saves a contact sheet into `folder`. */
  saveSheet(options: SheetOptions, folder: string): Promise<ExportResult>
  /**
   * Readies a download: an export as one zip, or a contact sheet. Returns its address on this kernel, which serves it,
   * made as it is sent, for 10 minutes.
   */
  prepareDownload(kind: 'zip' | 'sheet', options: ExportOptions | SheetOptions): Promise<string>
  /** Makes a read-only share link of the pictures, as they show now. */
  createShare(pictures: PicturePick[], title: string): Promise<ShareInfo>
  /** The open project's shares, newest first. */
  listShares(): Promise<ShareInfo[]>
  /** Ends a share; its link stops working. */
  revokeShare(id: string): Promise<void>
  /** The newest lines of the app's log, at most 1000. */
  logs(): Promise<LogState>
  /** Says the user has seen the log's warnings and errors; pages hear the count drop on `log`. */
  markLogsSeen(): Promise<void>
}

/** What the kernel pushes, by channel. */
export interface Events {
  update: Update
  runs: RunState[]
  /** Problems the kernel hit on its own, such as a failed save, in words for the user. */
  error: string
  backend: BackendInfo
  plugins: Plugins
  components: ComponentInfo[]
  /** Another project was opened; the session is a new one. */
  project: null
  /** How far an export to a folder is. */
  export: ExportProgress
  /** The open project's shares, after one was made, revoked, viewed or liked. */
  shares: ShareInfo[]
  /** New log lines, a few times a second at most. */
  log: LogBatch
  models: ModelsState
  /** The queue, a few times a second at most while something downloads. */
  downloads: DownloadsState
}

export type Channel = keyof Events

export interface Api extends Calls {
  /** Listens to one channel; returns a function that stops listening. */
  on<C extends Channel>(channel: C, listener: (payload: Events[C]) => void): () => void
}

/** The calls served as `POST /rpc/<name>` with a JSON array of arguments; pictures are uploaded with `POST /assets`. */
export const RPC_CALLS = [
  'session',
  'execute',
  'undo',
  'redo',
  'run',
  'cancel',
  'runSteps',
  'importUrl',
  'pictureInfo',
  'adoptAssets',
  'saveSettings',
  'savePreferences',
  'moveProjects',
  'newProject',
  'openProject',
  'renameProject',
  'check',
  'useBackend',
  'savePluginSetting',
  'saveCredential',
  'balance',
  'libraryCall',
  'importModels',
  'forgetModels',
  'removeModel',
  'setModelCard',
  'rescanModels',
  'downloadModel',
  'pauseDownload',
  'resumeDownload',
  'cancelDownload',
  'clearDownloads',
  'saveNetSettings',
  'enablePlugin',
  'installPlugin',
  'removePlugin',
  'componentInstall',
  'componentRemove',
  'componentCheck',
  'listFolder',
  'folderRoots',
  'exportPictures',
  'saveSheet',
  'prepareDownload',
  'createShare',
  'listShares',
  'revokeShare',
  'logs',
  'markLogsSeen',
] as const satisfies readonly Exclude<keyof Calls, 'importImage'>[]

export const CHANNELS = [
  'update',
  'runs',
  'error',
  'backend',
  'plugins',
  'components',
  'project',
  'export',
  'shares',
  'log',
  'models',
  'downloads',
] as const satisfies readonly Channel[]

/** The version of the HTTP protocol; a client refuses a kernel that speaks another one. Raise it on any incompatible change. */
export const PROTOCOL = 1

/** What `GET /hello` answers, without a token. */
export interface Hello {
  app: 'PiCreation'
  version: string
  protocol: number
}

/** A picture, video or sound, served by the kernel with ranges for seeking; ids are hashes of the bytes, so the URL never changes what it shows. */
export const assetUrl = (asset: string): string => `/assets/${asset}`
/** A small JPEG of an asset, for pictures shown small; made on first use and kept. */
export const thumbUrl = (asset: string): string => `/thumbs/${asset}`
/** The newest preview of a running picture; the count makes each new one a new address, so no cache serves the last. */
export const previewUrl = (node: string, count: number): string => `/previews/${encodeURIComponent(node)}?v=${count}`
