import { readFile } from 'node:fs/promises'
import type { AssetFile } from '../assetUsage'
import { accountOf } from '../auth'
import { embeddedRecipe } from '../embedded'
import { fetchPicture } from '../fetchPicture'
import { jailed } from '../jail'
import { loadSharp } from '../loadSharp'
import type { KernelParts } from '../parts'
import { Project } from '../project'
import type { assetsCalls } from '../shared/calls/assets'
import { ASSET_ID, defaultRecipe, offersFor } from '../shared/image'
import { applyRefs } from '../shared/refs'
import { KernelError, type Handlers } from '../shared/rpc'

/** The file type of a stored picture, by its extension. */
const PICTURE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }

const total = (files: AssetFile[]) => ({ count: files.length, bytes: files.reduce((sum, f) => sum + f.bytes, 0) })

export function assetsRoutes({ current, backends, settings, shares, formats, library }: KernelParts): Handlers<typeof assetsCalls> {
  /** The open project and the files of it nothing uses. */
  async function unused() {
    const s = current()
    return { project: s.project, files: await s.unusedFiles(shares.list(s.project.dir)) }
  }

  return {
    importUrl: async (url) => current().project.putAsset(await fetchPicture(url)),
    async pictureInfo(asset, ctx) {
      const path = current().project.assetPath(asset)
      if (!path) throw new KernelError('not-found', `no asset ${asset}`)
      const meta = await (await loadSharp())(path).metadata()
      // Turned as EXIF says, which is how the page shows it.
      const { width, height } = meta.autoOrient
      const backend = backends.info(accountOf(ctx.principal))
      const fit = (v: number) => Math.min(4096, Math.max(64, v))
      const base = { ...defaultRecipe(settings(accountOf(ctx.principal)), backend), width: fit(width), height: fit(height) }
      const type = PICTURE_TYPES[asset.split('.').pop() ?? ''] ?? ''
      const found = await embeddedRecipe(formats, path, type, base, offersFor(backend, base.model))
      if (!found) return { width, height, recipe: null }
      return { width, height, ...found, recipe: applyRefs(found.recipe, backend, library.list()) }
    },
    async adoptAssets(given, assets, ctx) {
      const from = await jailed(ctx.principal, given, true)
      const s = current()
      const missing: string[] = []
      for (const id of assets) {
        // Ids come from the page, so only well-formed asset names are read, and only from that project's assets folder.
        if (!ASSET_ID.test(id)) continue
        const file = await Project.findAsset(from, id)
        const bytes = file === null ? null : await readFile(file).catch(() => null)
        if (bytes) await s.project.putAsset(bytes)
        else missing.push(id)
      }
      return missing
    },
    unusedFiles: async () => total((await unused()).files),
    async cleanUnused() {
      const { project, files } = await unused()
      if (!files.length) return { batch: null, count: 0, bytes: 0 }
      return { batch: await project.trashFiles(files.map((f) => f.name)), ...total(files) }
    },
    restoreUnused: (batch) => current().project.restoreTrash(batch),
  }
}

/** Stores a picture's bytes in the open project. Not a call: the bytes arrive as the body of `POST /assets`. */
export function importImage({ current }: KernelParts): (bytes: Uint8Array) => Promise<string> {
  return async (bytes) => {
    if (!(bytes instanceof Uint8Array)) throw new KernelError('invalid', 'expected the picture as bytes')
    return current().project.putAsset(bytes)
  }
}
