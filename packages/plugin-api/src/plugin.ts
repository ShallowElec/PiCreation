/** What the plugin host gives a plugin's `activate(context)`. */
export interface PluginContext {
  /** The plugin's manifest id. */
  readonly id: string
  /** Writes a line to the app's log, prefixed with the plugin's id. */
  log(message: string): void
}
