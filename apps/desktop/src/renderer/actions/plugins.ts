/**
 * Getting a plugin from the plugin catalog, for a card that stands in for it or for settings: whether the catalog offers
 * it, installing or updating it from there, and the user's consent before it runs; and having the agent repair a
 * provider plugin an agent wrote.
 */
import type { CatalogPlugin, PluginCatalogInfo, PluginInfo } from '@picreation/kernel/shared/api'
import { repairPrompt, type Failing } from '../agent/repair'
import { api } from '../bridge'
import { shell } from '../shell'
import type { Store } from '../store'
import { toast } from '../toast'
import { failed, reason } from './commands'

/** Whether the catalog can provide a missing plugin, and why not when it cannot. */
export type CatalogOffer = { installable: true } | { installable: false; why: string }

/**
 * What `catalog` offers for plugin `id`. An installed or blocked version is not offered: the kernel would refuse to
 * install it. Installed shows while the page's list of plugins has yet to catch up with the kernel's.
 */
function offerOf(catalog: PluginCatalogInfo, id: string): CatalogOffer {
  const entry = catalog.plugins.find((p) => p.id === id)
  if (entry?.installed) return { installable: false, why: `已经装有「${entry.name}」` }
  if (entry?.blocked) return { installable: false, why: `插件目录已封禁「${entry.name}」：${entry.blocked}` }
  if (entry) return { installable: true }
  // No catalog read yet, offline from the first start on, says nothing about what it lists.
  return { installable: false, why: catalog.generated ? `目录里没有「${id}」` : '还没有读到插件目录' }
}

/** The catalog on its way, shared by the cards that ask at once, such as several nodes of one missing plugin. */
let asking: Promise<PluginCatalogInfo> | null = null

/** What the catalog offers for plugin `id`, as the kernel has it now; a failure to ask is the reason given. */
export async function catalogOffer(id: string): Promise<CatalogOffer> {
  asking ??= api.pluginCatalog().finally(() => (asking = null))
  try {
    return offerOf(await asking, id)
  } catch (error) {
    return { installable: false, why: reason(error) }
  }
}

/**
 * Plugin `id` as the page's copy lists it, at `version` when given, once it does: the kernel answers an install before
 * its broadcast may arrive.
 */
function listed(store: Store, id: string, version?: string): Promise<PluginInfo> {
  return new Promise((resolve) => {
    const look = () => {
      const found = store.state.plugins.plugins.find((p) => p.id === id && (version === undefined || p.version === version))
      if (!found) return
      stop()
      resolve(found)
    }
    const stop = store.subscribe(look)
    look()
  })
}

/**
 * Asks the user, in the shell's native dialog, to let installed plugin `plugin` run, or the new version waiting for it
 * replace it; a browser has no such dialog.
 */
export async function allowPlugin(plugin: Pick<PluginInfo, 'id' | 'name' | 'update'>): Promise<void> {
  try {
    if (await shell?.security.consentPlugin(plugin.id))
      toast(plugin.update ? `已把「${plugin.name}」更新到 ${plugin.update}` : `已允许「${plugin.name}」运行`)
  } catch (error) {
    failed(error)
  }
}

/** Starts the agent's turn that repairs `plugin`, and opens the agent's line, where the turn shows as it runs. */
export async function repairPlugin(store: Store, plugin: Failing): Promise<void> {
  const text = repairPrompt(plugin)
  try {
    const { turn } = await api.agentPrompt(text)
    store.set({ agentPrompts: [{ turn, text }, ...store.state.agentPrompts], openAgent: true })
  } catch (error) {
    failed(error)
  }
}

/**
 * Gets plugin `id` from the catalog with `get`, which answers its name, shown as installing in `store` meanwhile, so
 * every card and row of it says so, until the page lists it at `version`. A plugin that then waits for consent runs only
 * once the user allows it: the desktop app asks at once; a browser's page may not, so the plugin's row says how instead.
 */
async function fromCatalog(store: Store, id: string, get: () => Promise<string>, done: (name: string) => string, version?: string) {
  if (store.state.installing.has(id)) return
  store.set({ installing: new Set([...store.state.installing, id]) })
  let plugin: PluginInfo
  try {
    toast(done(await get()))
    // Installing until the page lists it, so that no card of it offers to install it again meanwhile.
    plugin = await listed(store, id, version)
  } catch (error) {
    failed(error)
    return
  } finally {
    const installing = new Set(store.state.installing)
    installing.delete(id)
    store.set({ installing })
  }
  if (plugin.state === 'needs-consent') await allowPlugin(plugin)
}

/** Installs plugin `id` from the catalog; see `fromCatalog`. */
export function installFromCatalog(store: Store, id: string): Promise<void> {
  return fromCatalog(
    store,
    id,
    () => api.installFromCatalog(id),
    (name) => `已安装「${name}」`,
  )
}

/** Updates plugin `entry.id` to the catalog's version; it asks for consent again only when that version asks for more. */
export function updateFromCatalog(store: Store, entry: Pick<CatalogPlugin, 'id' | 'version'>): Promise<void> {
  const { id, version } = entry
  return fromCatalog(
    store,
    id,
    () => api.updatePlugin(id),
    (name) => `已将「${name}」更新到 v${version}`,
    version,
  )
}
