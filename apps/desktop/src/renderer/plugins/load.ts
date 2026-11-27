/**
 * Plugins' page modules. The browser keeps every module it has imported, or failed to, by its address, and so are the
 * modules a page module imports from beside it. So each import here takes an address no import has used: the kernel's
 * names the plugin's version in its path (`/plugins/<id>@<version>/ui/`), and a count that only grows is added to that
 * part, which the files the module imports by relative paths inherit. A plugin's module is imported once and kept
 * while its entry stays the same; a new version, a reload, and turning the plugin off and on again import it afresh.
 */
import type { PluginInfo } from '@picreation/kernel/shared/api'

/** What a plugin's page module exports: its components, by name. */
export type PluginPageModule = Record<string, unknown>

const loaded = new Map<string, { entry: string; module: Promise<PluginPageModule> }>()
let imports = 0

function load(plugin: string, entry: string): Promise<PluginPageModule> {
  // The first `/ui/` ends the `<id>@<version>` part, since an id has no slash.
  const address = entry.replace('/ui/', `~${++imports}/ui/`)
  const module = import(/* @vite-ignore */ address) as Promise<PluginPageModule>
  loaded.set(plugin, { entry, module })
  return module
}

/**
 * Plugin `plugin`'s page module from `entry`, its `PluginInfo.ui.entry`, or null when it has none: the plugin is off,
 * has no page module or is gone.
 */
export function loadPluginModule(plugin: string, entry: string | undefined): Promise<PluginPageModule> | null {
  if (!entry) return null
  const known = loaded.get(plugin)
  return known?.entry === entry ? known.module : load(plugin, entry)
}

/** Imports plugin `plugin`'s page module once more, for a page module that failed. */
export function reloadPluginModule(plugin: string): void {
  const known = loaded.get(plugin)
  if (known) void load(plugin, known.entry)
}

/**
 * Forgets the modules of the plugins `plugins` no longer gives the same entry, so one turned off and on again is
 * imported afresh. It runs on each change of the plugins, since the places that draw a plugin's components are gone
 * while it is off and never see it so.
 */
export function keepPluginModules(plugins: readonly PluginInfo[]): void {
  for (const [plugin, { entry }] of loaded) if (plugins.find((p) => p.id === plugin)?.ui?.entry !== entry) loaded.delete(plugin)
}
