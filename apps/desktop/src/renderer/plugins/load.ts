/**
 * Plugins' page modules, imported once for each version of a plugin. A plugin's address carries its version (`?v=`),
 * so a new version is imported afresh. The browser keeps every module it has imported, or failed to, by its address,
 * so loading one again takes an address of its own.
 */

/** What a plugin's page module exports: its components, by name. */
export type PluginPageModule = Record<string, unknown>

const loaded = new Map<string, { entry: string; reloads: number; module: Promise<PluginPageModule> }>()

function load(plugin: string, entry: string, reloads: number): Promise<PluginPageModule> {
  const address = reloads ? `${entry}${entry.includes('?') ? '&' : '?'}reload=${reloads}` : entry
  const module = import(/* @vite-ignore */ address) as Promise<PluginPageModule>
  loaded.set(plugin, { entry, reloads, module })
  return module
}

/**
 * Plugin `plugin`'s page module from `entry`, its `PluginInfo.ui.entry`, or null when it has none: the plugin is off,
 * has no page module or is gone. The module is forgotten then, so the plugin turned on again imports it afresh.
 */
export function loadPluginModule(plugin: string, entry: string | undefined): Promise<PluginPageModule> | null {
  if (!entry) {
    loaded.delete(plugin)
    return null
  }
  const known = loaded.get(plugin)
  return known?.entry === entry ? known.module : load(plugin, entry, 0)
}

/** Imports plugin `plugin`'s page module once more, for a page module that failed. */
export function reloadPluginModule(plugin: string): void {
  const known = loaded.get(plugin)
  if (known) void load(plugin, known.entry, known.reloads + 1)
}
