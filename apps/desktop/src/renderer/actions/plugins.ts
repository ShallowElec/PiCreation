/**
 * Getting a plugin from the plugin catalog, for a card that stands in for it or for settings: whether the catalog offers
 * it, and installing or updating it from there; turning a plugin on or off; and having the agent repair a provider
 * plugin an agent wrote.
 */
import type { CatalogPlugin, PluginCatalogInfo, PluginInfo } from '@picreation/kernel/shared/api'
import { placeOf, readImage } from '@picreation/kernel/shared/image'
import { stepsOf } from '@picreation/kernel/shared/steps'
import { repairPrompt, type Failing } from '../agent/repair'
import { api } from '../bridge'
import { holds, type State, type Store } from '../store'
import { toast } from '../toast'
import { wordsOf } from '../../shared/failure'
import { allSaved, failed } from './commands'

/** How long the notice of a plugin turned on or off offers 撤销. */
const UNDO_MS = 8000

/** Whether installing a catalog plugin must first show the one-time third-party-plugin warning. */
export const needsPluginRiskNotice = (store: Store): boolean =>
  store.state.preferences !== undefined &&
  (!('principal' in store.state) || holds(store.state, 'admin')) &&
  !store.state.preferences.pluginsNoticed

/**
 * What stops working while plugin `p` is off, as its notice says it: the open project's pictures that run on its engines
 * or platforms, or those themselves when none does; nothing for a plugin that runs nothing.
 */
function lostWith(state: State, p: Pick<PluginInfo, 'id'>): string {
  const own = state.backend.backends.filter((b) => b.plugin === p.id)
  const ids = new Set(own.map((b) => b.id))
  const cards = Object.values(state.doc.nodes).filter((n) => {
    const model = readImage(n)?.recipe?.model
    const place = model && placeOf(state.backend, model)
    return place !== undefined && ids.has(place)
  }).length
  const edited = Object.values(state.doc.nodes).filter((n) =>
    stepsOf(readImage(n) ?? { steps: [] }).some((step) => step.kind.startsWith(`${p.id}:`)),
  ).length
  if (cards || edited) {
    const affected = [cards && `${cards} 张卡片暂不能生成`, edited && `${edited} 张卡片的编辑步骤将缺少`].filter(Boolean).join('，')
    return `：${affected}`
  }
  if (!own.length) return ''
  return own.every((b) => b.cloud) ? '：它的平台暂不可用' : '：它的引擎暂不可用'
}

/** Turns plugin `p` on or off, saying what that changes, with 撤销 to turn it back. */
export function enablePlugin(store: Store, p: Pick<PluginInfo, 'id' | 'name'>, on: boolean): void {
  const lost = on ? '' : lostWith(store.state, p)
  void api.enablePlugin(p.id, on).then(
    () =>
      toast(`${on ? '已启用' : '已停用'}「${p.name}」${lost}`, UNDO_MS, {
        label: '撤销',
        run: () => void api.enablePlugin(p.id, !on).catch(failed),
      }),
    failed,
  )
}

/** Whether the catalog can provide a missing plugin, and why not when it cannot. */
export type CatalogOffer = { installable: true } | { installable: false; why: string; detail?: string }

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
    const { message: why, ...said } = wordsOf(error)
    return { installable: false, why, ...said }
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

/** Starts the agent's turn that repairs `plugin`, and opens the agent's line, where the turn shows as it runs. */
export async function repairPlugin(store: Store, plugin: Failing): Promise<void> {
  const text = repairPrompt(plugin)
  try {
    if (!(await allSaved('发送'))) return
    const { turn } = await api.agentPrompt(text)
    store.set({ agentPrompts: [{ turn, text }, ...store.state.agentPrompts], openAgent: true })
  } catch (error) {
    failed(error)
  }
}

/**
 * Gets plugin `id` from the catalog with `get`, which answers its name, shown as installing in `store` meanwhile, so
 * every card and row of it says so, until the page lists it at `version`.
 */
async function fromCatalog(store: Store, id: string, get: () => Promise<string>, done: (name: string) => string, version?: string) {
  if (store.state.installing.has(id)) return
  store.set({ installing: new Set([...store.state.installing, id]) })
  try {
    toast(done(await get()))
    // Installing until the page lists it, so that no card of it offers to install it again meanwhile.
    await listed(store, id, version)
  } catch (error) {
    failed(error)
  } finally {
    const installing = new Set(store.state.installing)
    installing.delete(id)
    store.set({ installing })
  }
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

/** Updates plugin `entry.id` to the catalog's version. */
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
