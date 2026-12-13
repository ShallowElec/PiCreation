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

export function assetsRoutes({
  current,
  backends,
  settings,
  shares,
  formats,
  library,
  projects,
}: KernelParts): Handlers<typeof assetsCalls> {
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
    async adoptAssets(assets, ctx) {
      const s = current()
      const missing: string[] = []
      /** The person's projects they may read, found once a picture is not in this one. */
      let from: Promise<string[]> | undefined
      const readable = async () => {
        const folders = await projects.folders(accountOf(ctx.principal))
        const allowed = await Promise.all(
          folders.map((dir) =>
            jailed(ctx.principal, dir, true).catch((error: unknown) => {
              // A project the person may not read, such as the kernel's own where no gateway lists theirs, is not looked in.
              if (error instanceof KernelError && error.code === 'refused') return null
              throw error
            }),
          ),
        )
        return allowed.filter((dir) => dir !== null)
      }
      for (const id of assets) {
        // Ids come from the page, so only well-formed asset names are read, and only from projects' assets folders.
        // Asset ids are their bytes' hashes, so a file of that id in any project is the picture.
        if (!ASSET_ID.test(id) || (await Project.findAsset(s.project.dir, id)) !== null) continue
        let bytes: Buffer | null = null
        for (const dir of await (from ??= readable())) {
          const file = await Project.findAsset(dir, id)
          bytes = file === null ? null : await readFile(file).catch(() => null)
          if (bytes) break
        }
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
