import { readFile } from 'node:fs/promises'
import sharp from 'sharp'
import { referencedAssets, unusedFiles, type AssetFile } from '../assetUsage'
import { embeddedRecipe } from '../embedded'
import { fetchPicture } from '../fetchPicture'
import type { KernelParts } from '../parts'
import { Project } from '../project'
import type { assetsCalls } from '../shared/calls/assets'
import { ASSET_ID, defaultRecipe } from '../shared/image'
import { KernelError, type Handlers } from '../shared/rpc'

const total = (files: AssetFile[]) => ({ count: files.length, bytes: files.reduce((sum, f) => sum + f.bytes, 0) })

export function assetsRoutes({ current, backends, settings, shares }: KernelParts): Handlers<typeof assetsCalls> {
  /** The open project and the files of it nothing uses. */
  async function unused() {
    const s = current()
    const files = await s.project.assetFiles()
    // Read after the files, so a file stored while they were listed is seen with what uses it.
    const used = referencedAssets([s.bus.document, shares.list(s.project.dir), s.keptRuns()])
    return { project: s.project, files: unusedFiles(files, used, Date.now()) }
  }

  return {
    importUrl: async (url) => current().project.putAsset(await fetchPicture(url)),
    async pictureInfo(asset) {
      const path = current().project.assetPath(asset)
      if (!path) throw new KernelError('not-found', `no asset ${asset}`)
      const meta = await sharp(path).metadata()
      // Turned as EXIF says, which is how the page shows it.
      const { width, height } = meta.autoOrient
      const backend = backends.info()
      const fit = (v: number) => Math.min(4096, Math.max(64, v))
      const base = { ...defaultRecipe(settings(), backend), width: fit(width), height: fit(height) }
      const found = embeddedRecipe(meta, base, backend)
      return found ? { width, height, ...found } : { width, height, recipe: null }
    },
    async adoptAssets(from, assets) {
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
