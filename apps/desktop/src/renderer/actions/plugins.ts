/**
 * Getting a plugin that a card stands in for: whether the plugin catalog offers it, installing it from there, and the
 * user's consent before it runs.
 */
import type { PluginCatalogInfo, PluginInfo } from '@picreation/kernel/shared/api'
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

/** Plugin `id` as the page's copy lists it, once it does: the kernel answers an install before its broadcast may arrive. */
function listed(store: Store, id: string): Promise<PluginInfo> {
  return new Promise((resolve) => {
    const look = () => {
      const found = store.state.plugins.plugins.find((p) => p.id === id)
      if (!found) return
      stop()
      resolve(found)
    }
    const stop = store.subscribe(look)
    look()
  })
}

/** Asks the user, in the shell's native dialog, to let installed plugin `plugin` run; a browser has no such dialog. */
export async function allowPlugin(plugin: Pick<PluginInfo, 'id' | 'name'>): Promise<void> {
  try {
    if (await shell?.security.consentPlugin(plugin.id)) toast(`已允许「${plugin.name}」运行`)
  } catch (error) {
    failed(error)
  }
}

/**
 * Installs plugin `id` from the catalog, shown as installing in `store` meanwhile, so every card of it says so. A new
 * plugin runs only once the user allows it: the desktop app asks at once; a browser's page may not, so the plugin's card
 * says how instead.
 */
export async function installFromCatalog(store: Store, id: string): Promise<void> {
  if (store.state.installing.has(id)) return
  store.set({ installing: new Set([...store.state.installing, id]) })
  let plugin: PluginInfo
  try {
    toast(`已安装「${await api.installFromCatalog(id)}」`)
    // Installing until the page lists it, so that no card of it offers to install it again meanwhile.
    plugin = await listed(store, id)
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

export const plugins = {
  /** Installs plugin `id` from the catalog; it runs once the user allows it in the system's own dialog. */
  install: (id: string) =>
    api
      .installFromCatalog(id)
      .then((name) => toast(`已安装「${name}」，允许后启用`))
      .catch(failed),
  enable: (id: string) => api.enablePlugin(id, true).catch(failed),
}
