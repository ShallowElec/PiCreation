import type { Backend } from './backend'
import type { AgentToolHandler } from './contributions/agentTools'
import type { Exporter } from './contributions/exporters'
import type { Importer } from './contributions/importers'
import type { EditStepRunner } from './editSteps'
import type { ProcessService } from './process'
import type { Json, ProviderHooks } from './provider'
import type { PluginServices } from './services'

/** How much a log line matters: `warn` and `error` are marked in the app until the user has seen them. */
export type LogLevel = 'info' | 'warn' | 'error'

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
   */
  readonly credentials: {
    get(key: string): string | undefined
    /** Calls `listener` after the user saves or removes any of them; returns how to stop. */
    onChange(listener: () => void): () => void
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
    /**
     * Runs a command on the open project's document, such as `node.create`, and resolves with its result. The history
     * names the plugin for the change; like any actor other than the person, it needs the person's approval to delete
     * or to spend, and it is refused when no project is open.
     */
    execute(command: string, args: unknown): Promise<unknown>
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
  /** Programs the kernel runs for the plugin (see process.ts); each call is refused without the `process` capability. */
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
}
