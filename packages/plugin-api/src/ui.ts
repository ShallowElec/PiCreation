/**
 * What a plugin's page module (the manifest's `ui`) gets. The module runs in the app's page, not in the plugin's
 * process: it imports `react`, `react/jsx-runtime`, `react-dom`, `react-dom/client` and `@picreation/starry` by those
 * names and gets the app's own copies, and exports components by name, which the app mounts into its places.
 */
import type { Json } from './provider'

/** The kernel as one plugin's page components reach it; every call is on behalf of that plugin. */
export interface PluginUiApi {
  /** Calls what the plugin's process handles as `method` (`context.handle`) and resolves with what it returns. */
  call(method: string, ...args: Json[]): Promise<Json>
  /**
   * Listens to the events the plugin's process emits under `topic` (`context.events.emit`); returns how to stop.
   * Events are not kept: a listener hears those that arrive while it listens.
   */
  on(topic: string, listener: (payload: Json) => void): () => void
  /**
   * Runs a document command, such as `node.create`, as the plugin (`plugin:<id>`, which needs `project.access: write`)
   * and resolves with its result; it rejects with why when the command is refused or fails, which the page also tells
   * the person.
   */
  execute(command: string, args?: Json): Promise<unknown>
}

/** The props a plugin's page component gets: what its place passes, plus the plugin's `api`. */
export type PluginComponentProps<P extends object = object> = P & { api: PluginUiApi }
