import type { Backend, Cost } from './backend'
import type { AgentToolHandler } from './contributions/agentTools'
import type { Exporter } from './contributions/exporters'
import type { Importer } from './contributions/importers'
import type { EditStepRunner } from './editSteps'
import type { ProcessService } from './process'
import type { Json, ProviderHooks } from './provider'
import type { PluginServices } from './services'
import type { SiteHook } from './sites'

/**
 * How much a log line matters: `warn` and `error` are marked in the app until the user has seen them, and `debug` is
 * for the log's file only, which the app's log panel leaves out.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/** A record of the document: a picture, a frame, a note, or a line between two of them. */
export interface DocumentNode {
  id: string
  type: string
  position: { x: number; y: number }
  params: Record<string, unknown>
  /** The version of its type's params that `params` follow; absent is 1. */
  version?: number
}

export interface DocumentEdge {
  id: string
  from: { node: string; port: string }
  to: { node: string; port: string }
}

/** The open project's document as `context.document.read` gives it, and the revision it is at. */
export interface DocumentSnapshot {
  document: { nodes: Readonly<Record<string, DocumentNode>>; edges: Readonly<Record<string, DocumentEdge>> }
  rev: number
}

/** What a plugin's host entry exports. */
export interface PluginModule {
  /** Runs when the plugin starts, in a process of its own. */
  activate(context: PluginContext): void | Promise<void>
  /**
   * Runs before the plugin's process exits when the plugin is turned off, updated or removed, or the app quits; after
   * 5 s the process exits anyway. A process that crashes does not get it.
   */
  deactivate?(): void | Promise<void>
}

/** What the plugin's process gives its `activate(context)`. */
export interface PluginContext extends PluginServices {
  /** The plugin's manifest id. */
  readonly id: string
  /** Writes a line to the app's log under the plugin's name; `level` is `info` when left out. */
  log(message: string, level?: LogLevel): void
  /** A folder that is the plugin's own, for caches and the like; it exists and survives restarts. */
  readonly dataDir: string
  /** The values of the settings the manifest declares, as the user set them. */
  readonly settings: {
    get(key: string): unknown
    /** Calls `listener` after the user changes any of them; returns how to stop. */
    onChange(listener: () => void): () => void
  }
  /**
   * The credentials the manifest declares, as the user saved them; one not saved is absent. Runs get them with every
   * call; these are for what a backend needs outside a run, such as the address of the server whose models it lists.
   * On a server several people use, the keys of a plugin whose backends all run at a cloud provider, or of one that
   * offers only model sites or agent providers, are each person's own and come only with the calls made for them: here
   * such a plugin gets none of them, so it cannot use a person's key outside their calls. Any other plugin's, such as a
   * local engine's address, are the machine's, which an admin sets and every call and this get.
   */
  readonly credentials: {
    get(key: string): string | undefined
    /**
     * Calls `listener` after the user saves or removes any of them; returns how to stop. The save is answered once what
     * `listener` returns has settled, so one that checks a new address, such as an engine's, returns that check.
     */
    onChange(listener: () => void | Promise<void>): () => void
  }
  readonly backends: {
    /** Offers a backend the manifest declares. */
    register(backend: Backend): void
  }
  readonly commands: {
    /**
     * Handles a command the manifest declares, which a key or a menu entry runs; `args` is what the caller passed, or
     * undefined. What the handler resolves with goes back to the caller.
     */
    register(id: string, handler: (args: unknown) => unknown): void
  }
  readonly document: {
    /** The open project's document and its revision; needs `project` `read` or `write`, and is refused when no project is open. */
    read(): Promise<DocumentSnapshot>
    /**
     * Runs a command on the open project's document, such as `node.create`, and resolves with its result. The history
     * names the plugin for the change; like any actor other than the person, it needs the person's approval to delete
     * or to spend, a `run` command needs `spend` besides, and it is refused when no project is open. What a handler runs
     * while the kernel waits for it (a command, a page's call) undoes as one step. With `baseRev`, the `rev` of a
     * `read`, it is refused with the code `stale` when a record it changes was written since.
     */
    execute(command: string, args: unknown, options?: { baseRev?: number }): Promise<unknown>
  }
  /**
   * Answers the page's `pluginCall(plugin, method, args)` for `method`: `fn` gets the page's arguments, and what it
   * returns or resolves with, which must be JSON, goes back to the page (undefined as null). Throws when `method` is
   * already handled; returns how to stop handling it.
   */
  handle(method: string, fn: (...args: Json[]) => Json | void | Promise<Json | void>): () => void
  readonly events: {
    /**
     * Tells the plugin's pages that listen to `topic`. The payload must be JSON of at most 256 KB, or the kernel drops
     * it and logs why. Pages hear at most 20 of the plugin's events a second; a topic waiting its turn keeps only its
     * newest payload.
     */
    emit(topic: string, payload: Json): void
  }
  readonly spend: {
    /**
     * Spends money outside the app's own engine calls, such as a call to the plugin's own platform. `title` says what
     * it is for the person, in Chinese, in one line of at most 40 characters (「生成配音」). The app weighs `estimate`
     * against the budget and what the spender may spend, asks the person when it must, and calls `fn` only once it may;
     * otherwise it rejects with why, in words for the person, and `fn` never runs. `fn` passes `report` what the
     * platform charged when the platform says; otherwise the estimate is recorded as spent. The spender is whoever
     * the plugin's code is answering: the agent whose tool call it runs (only a tool of effect `run` may spend), the
     * person who ran its command of effect `run`, or whoever started the run of its edit step. At any other time it is
     * the plugin, whose every priced spend the person is asked about. A spend made while answering a call of the app's
     * ends with that call: answered, cancelled or out of time first, it rejects and `fn` never runs.
     */
    run<T>(spend: { title: string; estimate: Cost }, fn: (report: (cost: Cost) => void) => Promise<T>): Promise<T>
  }
  /** Programs the kernel runs for the plugin (see process.ts). */
  readonly process: ProcessService
  readonly providers: {
    /**
     * The backend a provider definition describes (the format is `@picreation/provider-kit`'s `definition.ts`), with
     * `hooks` for what it cannot say; throws when the definition is not valid. Register it like any other.
     */
    define(definition: unknown, hooks?: ProviderHooks): Backend
  }
  readonly editSteps: {
    /** Runs the edit step the manifest declares under `contributes.editSteps` with this id; throws for any other id. */
    register(id: string, runner: EditStepRunner): void
  }
  readonly exporters: {
    /** Writes recipes for the exporter the manifest declares under `contributes.exporters` with this id; throws for any other id. */
    register(id: string, exporter: Exporter): void
  }
  readonly importers: {
    /** Reads recipes for the importer the manifest declares under `contributes.importers` with this id; throws for any other id. */
    register(id: string, importer: Importer): void
  }
  readonly agentTools: {
    /** Runs the agent tool the manifest declares under `contributes.agentTools` with this name; throws for any other name. */
    register(name: string, handler: AgentToolHandler): void
  }
  readonly sites: {
    /**
     * Makes the offers of site `site`, one of the plugin's own site files whose rule says `hook: true`; the kernel asks
     * no other site's hook. Throws when the site already has one.
     */
    hook(site: string, hook: SiteHook): void
  }
}
