/**
 * Messages between the kernel and a plugin's process. They are generic, so a new call needs no new message: the kernel
 * calls a method of a target the plugin registered (`invoke`), the plugin calls a method of the kernel's facade (`api`,
 * see pluginApi.ts), and the kernel pushes what it keeps for plugins as `event` topics. The plugin's credentials, which
 * a save waits on, go as `set` of the process's own target `credentials`, answered once the plugin has taken them up.
 */
import type { Credentials, DownloadInfo, LogLevel, ModelEntry, ProcessState } from '@picreation/plugin-api'

export interface HostedPlugin {
  id: string
  entry: string
  /** The plugin's own folder for caches; the kernel creates it. */
  dataDir: string
  settings: Record<string, unknown>
  credentials: Credentials
  /** The backends its manifest declares, by id and the name people know them by; it may register only these. */
  backends: { id: string; name: string }[]
  /** The edit step ids its manifest declares; it may register only these. */
  editSteps: string[]
  /** The exporter ids its manifest declares; it may register only these. */
  exporters: string[]
  /** The importer ids its manifest declares; it may register only these. */
  importers: string[]
  /** The command ids its manifest declares; it may register a handler for these only. */
  commands: string[]
  /** The agent tool names its manifest declares; it may register a handler for these only. */
  agentTools: string[]
  /** The component ids its manifest declares and the index kept, none of the app's; it may provide only these. */
  components: string[]
}

/**
 * What `run` of a target `editStep:<id>` gets after the call: the run's id, which the plugin's `edit.redraw` and
 * `edit.engine` calls carry so the kernel knows the run they belong to, and the empty folder the run writes into.
 */
export interface StepRunScope {
  run: string
  dir: string
}

/** What the kernel keeps that every plugin process has a copy of, by event topic; `init` carries all of it. */
export interface SharedState {
  /** The model library: where its downloads go and what it lists. */
  models: { dir: string; models: ModelEntry[] }
  /** The names of the model families the plugins turned on contribute, by id. */
  families: Record<string, string>
  /** The download queue; pushed a few times a second at most while something downloads. */
  downloads: DownloadInfo[]
  /** The proxy every request goes through, empty for none. */
  proxy: string
}

/**
 * The `event` topics: the shared state after every change, the plugin's settings when the user changes them, what its
 * programs (`context.process`) write and where they stand, how far its downloads (`context.net`) got, by the handle
 * the process gave each, and which of its Python environments (`context.python`) changed.
 */
export interface Topics extends SharedState {
  settings: Record<string, unknown>
  'process.line': { handle: string; stream: 'stdout' | 'stderr'; line: string }
  /** `ended` says why, when the program just ended. */
  'process.state': { handle: string; state: ProcessState; ended?: string }
  /** How far one of its `net.download`s got, by the handle it gave the download; a few times a second at most. */
  'net.progress': { handle: string; bytes: number; total?: number }
  /** The Python one of its environments gives, by the environment's id, is another than before, or none now. */
  'python.changed': { id: string }
}

export type TopicEvent = { [T in keyof Topics]: { type: 'event'; topic: T; payload: Topics[T] } }[keyof Topics]

/**
 * What an `invoke` reports while it runs: `submitted` carries the state of a job handed to a provider; `sending` says that a
 * paid request is about to leave, with its expected cost, and `ended` that it makes nothing (`JobContext`).
 */
export type ProgressKind = 'progress' | 'submitted' | 'sending' | 'ended'

/** kernel → host. */
export type KernelMessage =
  /** Activates the process's plugin, with the shared state as it is now. */
  | { type: 'init'; plugin: HostedPlugin; shared: SharedState }
  /**
   * Calls `method` of a target the plugin registered, `<kind>:<id>` such as `backend:moss` or `editStep:inpaint`;
   * answered by a `result` with the same `call`, after any number of `progress`.
   */
  | { type: 'invoke'; call: number; target: string; method: string; args: unknown[] }
  /** Aborts the signal of the `invoke` with the same `call`; `unwatched` when its job is to run on (`JobContext.signal`). */
  | { type: 'cancel'; call: number; unwatched?: boolean }
  /**
   * The answer to the `api` or `progress` with the same `request`; `code` says why the facade refused it, or which way a
   * program failed to start, and `said` is what the engine an edit step ran on said, for the step's failure to carry on.
   */
  | { type: 'reply'; request: number; ok: true; value?: unknown }
  | { type: 'reply'; request: number; ok: false; error: string; code?: string; said?: string }
  | TopicEvent
  /** Call the plugin's `deactivate` and exit. */
  | { type: 'deactivate' }
  /** To be answered with `alive` at once, by which the kernel tells a plugin that takes long from one that hears nothing. */
  | { type: 'ask' }

/** host → kernel. `activating` comes before the plugin's other messages. */
export type HostMessage =
  | { type: 'status'; state: 'activating' }
  /** `unregistered`: the declared backends the plugin had not registered by the end of its activation. */
  | { type: 'status'; state: 'activated'; unregistered: string[] }
  | { type: 'status'; state: 'failed'; reason: string; detail?: string }
  | { type: 'log'; level: LogLevel; message: string }
  | { type: 'alive' }
  /** With a `request`, the plugin goes on only once a `reply` with the same one says the kernel took note. */
  | { type: 'progress'; call: number; kind: ProgressKind; value: unknown; request?: number }
  | { type: 'result'; call: number; ok: true; value: unknown }
  /**
   * `missing`: the plugin registered no such target, so the call never reached its code. `code`, `fixes` and `said` are those
   * of the plugin's error (plugin-api's RunError), as it threw them: the kernel checks them before it uses them. An error
   * that is none of the contract's, such as the system's, has the words for it as `error` and its own as `said`, `noted`
   * in the log already.
   */
  | {
      type: 'result'
      call: number
      ok: false
      error: string
      missing?: true
      code?: string
      fixes?: unknown[]
      said?: string
      noted?: true
      /** See provider-kit's `Outcome`, which its errors carry. */
      cost?: unknown
      empty?: unknown
    }
  /**
   * Calls `method` of the kernel's facade; answered by a `reply` with the same `request`. Without a `request` it is a
   * notification, which gets no answer; the kernel logs it under the plugin if it fails. `call` is the `invoke` the
   * plugin's code was answering when it made the call, so what one handler edits is one step of the document's history.
   */
  | { type: 'api'; request?: number; call?: number; method: string; args: unknown[] }
  /** Something for the plugin's pages under `topic`, which the kernel checks, throttles and puts on the `plugin` channel. */
  | { type: 'emit'; topic: string; payload: unknown }
