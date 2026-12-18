import { resolve } from 'node:path'
import type { AssetFile } from '../assetUsage'
import { accountOf } from '../auth'
import { embeddedRecipe, textRecipe } from '../embedded'
import { fetchPicture } from '../fetchPicture'
import { jailed } from '../jail'
import { loadSharp } from '../loadSharp'
import type { KernelParts } from '../parts'
import { Project } from '../project'
import type { assetsCalls } from '../shared/calls/assets'
import { defaultRecipe } from '../shared/image'
import { applyRefs } from '../shared/refs'
import { KernelError, type Handlers } from '../shared/rpc'

/** The file type of a stored picture, by its extension. */
const PICTURE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const total = (files: AssetFile[]) => ({ count: files.length, bytes: files.reduce((sum, f) => sum + f.bytes, 0) })

export function assetsRoutes({
  current,
  backends,
  settings,
  shares,
  formats,
  library,
  projects,
  logs,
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
      const found = await embeddedRecipe(formats, path, type, base, { info: backend, current: (id) => backends.current('model', id) })
      if (!found) return { width, height, recipe: null }
      return { width, height, ...found, recipe: applyRefs(found.recipe, backend, library.list()) }
    },
    async jsonRecipe(name, text, ctx) {
      const backend = backends.info(accountOf(ctx.principal))
      const base = defaultRecipe(settings(accountOf(ctx.principal)), backend)
      const here = { info: backend, current: (id: string) => backends.current('model', id) }
      const found = await textRecipe(formats, text, name, 'application/json', base, here)
      return found && { ...found, recipe: applyRefs(found.recipe, backend, library.list()) }
    },
    async adoptAssets(assets, ctx) {
      const s = current()
      const here = await Project.assetsIn(s.project.dir)
      let left = [...new Set(assets)].filter((id) => !here.has(id))
      if (!left.length) return []
      const warn = (message: string) => logs.add('kernel', 'warn', message)
      /** Whether `file` is asset `id`, copied into the open project; one a link leads outside the person's folders is not. */
      const adopt = async (file: string, id: string) => {
        try {
          return (await s.project.putFile(await jailed(ctx.principal, file, true))) === id
        } catch (error) {
          // Another project may hold a good copy; the id is missing only when none does.
          warn(`could not take ${file} for a pasted picture: ${messageOf(error)}`)
          return false
        }
      }
      for (const dir of await projects.folders(accountOf(ctx.principal))) {
        if (!left.length) break
        if (dir === resolve(s.project.dir)) continue
        // A project the person may not read, such as the kernel's own where no gateway lists theirs, is not looked in,
        // and one that cannot be read does not fail the paste.
        const index = await jailed(ctx.principal, dir, true)
          .then((at) => Project.assetsIn(at))
          .catch((error: unknown) => {
            if (!(error instanceof KernelError && error.code === 'refused'))
              warn(`could not look into ${dir} for pasted pictures: ${messageOf(error)}`)
            return null
          })
        if (!index) continue
        const still: string[] = []
        for (const id of left) {
          const file = index.get(id)
          if (file === undefined || !(await adopt(file, id))) still.push(id)
        }
        left = still
      }
      return left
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
