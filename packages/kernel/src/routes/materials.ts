import { jailed } from '../jail'
import type { KernelParts } from '../parts'
import type { materialsCalls } from '../shared/calls/materials'
import type { Handlers } from '../shared/rpc'

/** The calls on 素材库, which its class answers; the paths in them are held to what the caller may read. */
export function materialsRoutes({ materials }: Pick<KernelParts, 'materials'>): Handlers<typeof materialsCalls> {
  return {
    // Refresh expires trashed files and starts indexing; an agent looking at the library reads its current state.
    openMaterials: (ctx) => (ctx.agent ? materials.state() : materials.refresh()),
    queryMaterials: (query) => materials.search(query),
    materialLook: (upload) => materials.look(upload),
    readMaterials: (ids) => materials.details(ids),
    async addMaterials(entries, collection, ctx) {
      // Every path before any file, so that a call with one it may not read keeps none of the others.
      const allowed = entries.map(async (entry) => ('path' in entry ? { ...entry, path: await jailed(ctx.principal, entry.path) } : entry))
      return materials.add(await Promise.all(allowed), collection)
    },
    changeMaterials: (ids, change) => materials.change(ids, change),
    deleteMaterials: (ids) => materials.delete(ids),
    restoreMaterials: (ids) => materials.restore(ids),
    emptyMaterials: (ids) => materials.empty(ids),
    linkMaterials: async (path, ctx) => materials.folders.link(await jailed(ctx.principal, path)),
    relocateMaterials: async (id, path, ctx) => materials.folders.relocate(id, await jailed(ctx.principal, path)),
    unlinkMaterials: (id) => materials.folders.unlink(id),
    countSavedSearches: () => materials.countSaved(),
    saveCollection: (change) => materials.saveCollection(change),
    deleteCollection: (id) => materials.deleteCollection(id),
    restoreCollection: (id) => materials.restoreCollection(id),
    materialProblems: () => materials.problems(),
    retryMaterials: (ids) => materials.retry(ids),
  }
}
