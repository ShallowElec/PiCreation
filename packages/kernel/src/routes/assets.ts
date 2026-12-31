import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import type { AssetFile } from '../assetUsage'
import { accountOf, namedAccount, refusal } from '../auth'
import { embeddedRecipe, textRecipe } from '../embedded'
import { fetchPicture } from '../fetchPicture'
import { jailed } from '../jail'
import { loadSharp } from '../loadSharp'
import type { KernelParts } from '../parts'
import { Project, PROJECT_FILE, parseProjectFile, sourceId } from '../project'
import type { RawProject } from '../formats'
import { readFilm } from '../shared/film'
import { cutSources, type FilmSource } from '../shared/timeline'
import type { assetsCalls } from '../shared/calls/assets'
import { cardTitle, defaultRecipe, readImage, type Recipe } from '../shared/image'
import { mediaOf } from '../shared/media'
import { assetType, MESH_ID, PICTURE_ID } from '../shared/mediaId'
import { isFull, messageOf } from '../shared/reason'
import { applyRefs } from '../shared/refs'
import { KernelError, type CallContext, type Handlers } from '../shared/rpc'
import { asBroughtIn } from '../upright'

const total = (files: AssetFile[]) => ({ count: files.length, bytes: files.reduce((sum, f) => sum + f.bytes, 0) })

export function assetsRoutes({
  current,
  backends,
  settings,
  shares,
  formats,
  carried,
  keptSources,
  library,
  projects,
  logs,
}: Pick<
  KernelParts,
  'current' | 'backends' | 'settings' | 'shares' | 'formats' | 'carried' | 'keptSources' | 'library' | 'projects' | 'logs'
>): Handlers<typeof assetsCalls> {
  /**
   * What the backends list to the person of `ctx`, read when asked: an importer on a server's worker has the server's
   * backend list the model it read by the time it answers.
   */
  const listed = (ctx: CallContext) => ({
    get info() {
      return backends.info(accountOf(ctx.principal))
    },
    current: (id: string) => backends.current('model', id),
  })

  /**
   * Brought in again, a model removed before is the person's again, wherever a project carries it; and they keep a copy
   * of its file, which a card of theirs set to the model later carries (`KeptSources`).
   */
  async function brought(source: NonNullable<Recipe['source']>, file: string | null, ctx: CallContext): Promise<void> {
    await carried.restore(source.model)
    // The card is made all the same: without the copy, only a card set to the model later goes without its file.
    if (file)
      await keptSources
        .keep(accountOf(ctx.principal), source, file)
        .catch((error: unknown) => logs.add('kernel', 'warn', `could not keep a copy of ${source.asset}: ${messageOf(error)}`))
  }

  /** The open project and the files of it nothing uses. */
  async function unused() {
    const s = current()
    return { project: s.project, files: await s.unusedFiles(shares.list(s.project.dir)) }
  }

  return {
    importUrl: async (url) => current().project.putAsset(await asBroughtIn(await fetchPicture(url))),
    async pictureInfo(asset, ctx) {
      if (!PICTURE_ID.test(asset)) throw new KernelError('not-found', '找不到图片')
      const { project } = current()
      const path = ctx.agent ? project.peekAsset(asset) : project.assetPath(asset)
      if (!path) throw new KernelError('not-found', `no asset ${asset}`)
      const meta = await (await loadSharp())(path).metadata()
      // Turned as EXIF says, which is how the page shows it.
      const { width, height } = meta.autoOrient
      const backend = backends.info(accountOf(ctx.principal))
      const fit = (v: number) => Math.min(4096, Math.max(64, v))
      const base = { ...defaultRecipe(settings(accountOf(ctx.principal)), backend), width: fit(width), height: fit(height) }
      const type = assetType(asset)
      // An importer on a server's worker keeps what it reads there, which a person who may only view must not cause.
      const options = ctx.agent
        ? { keepsNothing: true }
        : refusal(ctx.principal, 'edit') === null
          ? { account: namedAccount(ctx.principal) }
          : {}
      const found = await embeddedRecipe(formats, path, type, asset, base, listed(ctx), options)
      if (!found) return { width, height, recipe: null }
      if (!ctx.agent && found.recipe.source) await brought(found.recipe.source, path, ctx)
      return { width, height, ...found, recipe: applyRefs(found.recipe, backends.info(accountOf(ctx.principal)), library.list()) }
    },
    async jsonRecipe(name, text, ctx) {
      const base = defaultRecipe(settings(accountOf(ctx.principal)), backends.info(accountOf(ctx.principal)))
      const found = await textRecipe(
        formats,
        text,
        name,
        'application/json',
        sourceId(text),
        base,
        listed(ctx),
        namedAccount(ctx.principal),
      )
      if (!found) return null
      // Kept only once a recipe names it, so a file no importer took leaves nothing behind.
      if (found.recipe.source) {
        const { project } = current()
        await brought(found.recipe.source, project.assetPath(await project.putSource(text)), ctx)
      }
      return { ...found, recipe: applyRefs(found.recipe, backends.info(accountOf(ctx.principal)), library.list()) }
    },
    async projectMedia(key, ctx) {
      const source = (await projects.list(accountOf(ctx.principal))).find((p) => p.key === key && !p.owner && !p.missing && !p.problem)
      if (!source) throw new KernelError('not-found', '找不到项目')
      const path = await jailed(ctx.principal, join(source.dir, PROJECT_FILE), true)
      const doc = source.open ? current().bus.document : parseProjectFile(JSON.parse(await readFile(path, 'utf8')) as RawProject).document
      const items = new Map<string, FilmSource>()
      const add = ({ nodeId: _, ...value }: FilmSource) => {
        if (!items.has(value.asset)) items.set(value.asset, value)
      }
      const { film } = readFilm(doc.nodes)
      for (const m of film.materials) add(m.source)
      for (const e of film.episodes) for (const f of e.exports) add(f.video)
      for (const node of Object.values(doc.nodes)) {
        const p = readImage(node)
        if (!p) continue
        const name = cardTitle(doc, p)
        for (const [i, result] of p.results.entries()) {
          add(mediaOf(name, result))
          if (!result.extras) continue
          for (const [n, file] of result.extras.entries()) add(mediaOf(`${name} · 结果 ${i + 1} · 附件 ${n + 1}`, file))
        }
      }
      // A cut can be the last owner of a file after its card or library entry is removed.
      for (const episode of film.episodes) for (const cut of episode.cuts) for (const source of cutSources(cut)) add(source)
      return [...items.values()]
    },
    async adoptAssets(assets, ctx) {
      const s = current()
      const here = await Project.assetsIn(s.project.dir)
      const warn = (message: string) => logs.add('kernel', 'warn', message)
      /** Whether `file` is asset `id`, copied into the open project; one a link leads outside the person's folders is not. */
      const adopt = async (file: string, id: string) => {
        try {
          const at = await jailed(ctx.principal, file, true)
          if (MESH_ID.test(id)) {
            await s.project.putMesh(at, id)
            return true
          }
          // A workflow's JSON has no first bytes that tell its type, as a picture's do, so it is checked as one instead.
          const put = id.endsWith('.json') ? s.project.putSource(await readFile(at, 'utf8')) : s.project.putFile(at)
          return (await put) === id
        } catch (error) {
          // No copy fits on a full disk, and the file is there all the same.
          if (isFull(error)) throw error
          // Another project may hold a good copy; the id is missing only when none does.
          if (MESH_ID.test(id)) warn('could not verify a model for a pasted picture')
          else warn(`could not take ${file} for a pasted picture: ${messageOf(error)}`)
          return false
        }
      }
      // Check a local model too: a file under the right name may have been replaced since the preview was made.
      let left: string[] = []
      for (const id of new Set(assets)) {
        const file = here.get(id)
        if (file === undefined || (MESH_ID.test(id) && !(await adopt(file, id)))) left.push(id)
      }
      if (!left.length) return []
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
export function importImage({ current }: Pick<KernelParts, 'current'>): (bytes: Uint8Array) => Promise<string> {
  return async (bytes) => {
    if (!(bytes instanceof Uint8Array)) throw new KernelError('invalid', 'expected the picture as bytes')
    return current().project.putAsset(await asBroughtIn(bytes))
  }
}

/** Large uploads belong to the session that accepted their first byte, even if another project opens. */
export function importMedia({ current, temp }: Pick<KernelParts, 'current' | 'temp'>) {
  return async (body: AsyncIterable<Uint8Array>): Promise<string> => {
    const session = current()
    const dir = await mkdtemp(join(temp, 'picreation-media-'))
    try {
      const file = join(dir, 'upload')
      await writeFile(file, body, { mode: 0o600 })
      if (session !== current()) throw new KernelError('conflict', '项目已切换')
      const asset = await session.project.putFile(file).catch((error: unknown) => {
        if (error instanceof Error && error.message === '引擎返回的文件格式无法打开') throw new KernelError('invalid', '不支持的媒体格式')
        throw error
      })
      if (session !== current()) throw new KernelError('conflict', '项目已切换')
      return asset
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
}
