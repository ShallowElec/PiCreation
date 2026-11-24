/** Messages between the kernel and the plugin host process. */
import type { BackendCatalog, CheckResult, ComponentId, GenerateRequest, LibraryState, LogLevel, Progress } from '@picreation/plugin-api'
import type { LibraryMethod } from '../shared/api.ts'

export interface HostedPlugin {
  id: string
  entry: string
  /** The plugin's own folder for caches; the kernel creates it. */
  dataDir: string
  settings: Record<string, unknown>
  /** The backend ids its manifest declares; it may register only these. */
  backends: string[]
}

/** kernel → host. */
export type KernelMessage =
  /** Activate these plugins, in order. */
  | { type: 'activate'; plugins: HostedPlugin[] }
  /** The user changed a plugin's settings. */
  | { type: 'settings'; id: string; settings: Record<string, unknown> }
  /** Ask a backend something; the answer comes back as a `result` with the same `call`. */
  | { type: 'call'; call: number; backend: string; method: 'check' | 'generate'; request: GenerateRequest }
  /** Ask a backend's library to do something; answered by a `result` with the same `call`. */
  | { type: 'library-call'; call: number; backend: string; method: LibraryMethod; args: unknown[] }
  | { type: 'cancel'; call: number }
  /** The answer to the host's `need` with the same `request`. */
  | { type: 'needed'; request: number; ok: true; path: string }
  | { type: 'needed'; request: number; ok: false; error: string }

/** host → kernel. `activating` comes before a plugin's other messages, so the kernel knows which plugin a crash happened in. */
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
  /** A plugin needs a runtime; the kernel finds or downloads it, however long that takes, and answers with `needed`. */
  | { type: 'need'; request: number; id: ComponentId }
  | { type: 'result'; call: number; ok: true; value: CheckResult | { seed: number } | null }
  | { type: 'result'; call: number; ok: false; error: string }
