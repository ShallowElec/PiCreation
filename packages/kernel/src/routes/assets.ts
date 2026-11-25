import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { embeddedRecipe } from '../embedded'
import { fetchPicture } from '../fetchPicture'
import type { KernelParts } from '../parts'
import type { assetsCalls } from '../shared/calls/assets'
import { ASSET_ID, defaultRecipe } from '../shared/image'
import { KernelError, type Handlers } from '../shared/rpc'

export function assetsRoutes({ current, backends, settings }: KernelParts): Handlers<typeof assetsCalls> {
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
        const bytes = await readFile(join(from, 'assets', id)).catch(() => null)
        if (bytes) await s.project.putAsset(bytes)
        else missing.push(id)
      }
      return missing
    },
  }
}

/** Stores a picture's bytes in the open project. Not a call: the bytes arrive as the body of `POST /assets`. */
export function importImage({ current }: KernelParts): (bytes: Uint8Array) => Promise<string> {
  return async (bytes) => {
    if (!(bytes instanceof Uint8Array)) throw new KernelError('invalid', 'expected the picture as bytes')
    return current().project.putAsset(bytes)
  }
}
