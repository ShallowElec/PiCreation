/** Messages between the kernel and a plugin's process. */
import type {
  BackendCatalog,
  CheckResult,
  ClassifierRule,
  ComponentId,
  Cost,
  Credentials,
  DownloadInfo,
  DownloadRequest,
  GenerateRequest,
  JobState,
  LibraryState,
  LogLevel,
  Made,
  ModelCard,
  ModelEntry,
  ModelKind,
  Progress,
} from '@picreation/plugin-api'
import type { LibraryMethod } from '../shared/api.ts'

export interface HostedPlugin {
  id: string
  entry: string
  /** The plugin's own folder for caches; the kernel creates it. */
  dataDir: string
  settings: Record<string, unknown>
  credentials: Credentials
  /** The backend ids its manifest declares; it may register only these. */
  backends: string[]
}

/** kernel → host. */
export type KernelMessage =
  /** Activate the process's plugin. */
  | { type: 'activate'; plugin: HostedPlugin }
  /** Call the plugin's `deactivate` and exit. */
  | { type: 'deactivate' }
  /** The user changed a plugin's settings. */
  | { type: 'settings'; id: string; settings: Record<string, unknown> }
  /** The user saved or removed one of a plugin's credentials; these are all of them now. */
  | { type: 'credentials'; id: string; credentials: Credentials }
  /**
   * Ask a backend something; the answer comes back as a `result` with the same `call`. A `generate` with `state` picks
   * up a job submitted before a restart, by the backend's `resume`.
   */
  | { type: 'call'; call: number; backend: string; method: 'check'; request: GenerateRequest; credentials: Credentials }
  | {
      type: 'call'
      call: number
      backend: string
      method: 'generate'
      request: GenerateRequest
      credentials: Credentials
      state?: JobState
    }
  | { type: 'call'; call: number; backend: string; method: 'balance'; credentials: Credentials }
  /** Ask a backend's library to do something; answered by a `result` with the same `call`. */
  | { type: 'library-call'; call: number; backend: string; method: LibraryMethod; args: unknown[] }
  | { type: 'cancel'; call: number }
  /** The answer to the host's `need` with the same `request`. */
  | { type: 'needed'; request: number; ok: true; path: string }
  | { type: 'needed'; request: number; ok: false; error: string }
  /** The answer to the host's `register` or `enqueue` with the same `request`; for `enqueue`, the download's id. */
  | { type: 'answered'; request: number; ok: true; value?: string }
  | { type: 'answered'; request: number; ok: false; error: string }
  /** The model library, where its downloads go and what it lists; sent before `activate` and after every change. */
  | { type: 'models'; dir: string; models: ModelEntry[] }
  /** The download queue; sent before `activate`, and a few times a second at most while something downloads. */
  | { type: 'downloads'; downloads: DownloadInfo[] }
  /** The proxy every request goes through, empty for none; sent before `activate` and when the user changes it. */
  | { type: 'proxy'; proxy: string }

/** host → kernel. `activating` comes before the plugin's other messages. */
export type HostMessage =
  | { type: 'activating'; id: string }
  | { type: 'log'; id: string; message: string; level: LogLevel }
  | { type: 'activated'; id: string }
  | { type: 'failed'; id: string; reason: string }
  /** A backend was registered, or what it offers changed. */
  | { type: 'catalog'; backend: string; catalog: BackendCatalog }
  /** A backend with a library registered, or its library changed; at most a few times a second during downloads. */
  | { type: 'library'; backend: string; state: LibraryState }
  | { type: 'progress'; call: number; progress: Progress }
  /** A `generate` call's job was handed to a provider; `state` finds it again. */
  | { type: 'submitted'; call: number; state: JobState }
  /** A plugin needs a runtime; the kernel finds or downloads it, however long that takes, and answers with `needed`. */
  | { type: 'need'; request: number; id: ComponentId }
  /** A plugin tells the model library of a file or folder; answered by `answered`. */
  | {
      type: 'register'
      request: number
      id: string
      entry: { path: string; kind?: ModelKind; architecture?: string; card?: Partial<ModelCard> }
    }
  | { type: 'classify'; id: string; rule: ClassifierRule }
  /** A plugin queues a download, under the id given unless the file is downloading already; answered by `answered`. */
  | { type: 'enqueue'; request: number; id: string; download: string; wanted: DownloadRequest }
  | { type: 'cancel-download'; id: string; download: string }
  | { type: 'result'; call: number; ok: true; value: CheckResult | Made | Cost | null }
  | { type: 'result'; call: number; ok: false; error: string }
