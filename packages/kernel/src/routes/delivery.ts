import { randomUUID } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { accountOf, OWNER } from '../auth'
import {
  contactSheet,
  exportFile,
  exportToFolder,
  exportZip,
  freeName,
  freeNames,
  resolvePictures,
  settingsMetas,
  type Making,
  type Picture,
} from '../delivery'
import { jailed, ownersOnly } from '../jail'
import { composeLayers, prepareLayers } from '../layers'
import type { KernelParts } from '../parts'
import type { deliveryCalls } from '../shared/calls/delivery'
import { cleanName, day, extensionOf, type PicturePick } from '../shared/delivery'
import { readFilm } from '../shared/film'
import type { GenerationRecord, Recipe } from '../shared/image'
import { RECIPE_EXTENSION, recipeFile } from '../shared/recipe'
import { modelTitle } from '../shared/models'
import { KernelError, type Handlers } from '../shared/rpc'

export interface Download {
  name: string
  type: string
  /** A private export is not transferable to another project member. */
  account?: string
  /** A project-local download can expire before the link does, on switching projects. */
  available?(): boolean
  /** Makes the file and writes it piece by piece; `write` resolves when it can take the next piece. */
  send(write: (chunk: Uint8Array) => Promise<void>): Promise<void>
}

/** How long, in ms, an address from `prepareDownload` works. */
const DOWNLOAD_MS = 10 * 60 * 1000

/** The downloads `prepareDownload` readied, which the kernel serves outside the calls, at `<base>export/<id>/…`. */
export class PreparedDownloads {
  readonly #ready = new Map<string, { expires: number } & Download>()
  readonly #base: string

  /** `base` is the path the kernel is served under. */
  constructor(base: string) {
    this.#base = base
  }

  /** Keeps `download` for a while and returns the address it is served at. */
  add(download: Download, dispose?: () => void): string {
    const now = Date.now()
    for (const [id, d] of this.#ready) if (d.expires < now) this.#ready.delete(id)
    const id = randomUUID()
    this.#ready.set(id, { ...download, expires: now + DOWNLOAD_MS })
    if (dispose)
      setTimeout(() => {
        this.#ready.delete(id)
        dispose()
      }, DOWNLOAD_MS).unref()
    return `${this.#base}export/${id}/${encodeURIComponent(download.name)}`
  }

  /** The download `id`; null once it expired. */
  get(id: string): Download | null {
    const d = this.#ready.get(id)
    return d && d.expires >= Date.now() && d.available?.() !== false ? d : null
  }
}

export function deliveryRoutes(
  parts: Pick<KernelParts, 'current' | 'backends' | 'library' | 'shares' | 'emit' | 'formats' | 'steps' | 'logs' | 'temp' | 'unfinished'>,
  prepared: PreparedDownloads,
): Handlers<typeof deliveryCalls> {
  const { current, backends, library, shares, emit, formats, steps, logs, temp } = parts
  const making: Making = {
    embed: formats.embed.bind(formats),
    temp,
    unlabelled: (why) => logs.add('kernel', 'warn', `exported a file without its AI label: ${why}`),
  }
  // Which models there are is the same for everyone; whose choices order them does not matter here.
  const modelName = (recipe: Recipe) => modelTitle(backends.info(OWNER).models, library.list(), recipe)
  const fields = (kind: string) => steps.contribution(kind)

  /**
   * The pictures picked, resolved in the open project. With `describedFor`, the account exporting them with their
   * recipe, each also gets what its backend ran for it.
   */
  async function picturesOf(picks: PicturePick[], describedFor?: string): Promise<Picture[]> {
    const s = current()
    const assetPath = (a: string) => s.project.assetPath(a)
    // A picture whose backend fails to describe what it ran still exports, with its recipe as before; the log says why.
    const describe = async (made: GenerationRecord, node: string) => {
      if (!made.provenance) return null
      const job = { node, recipe: made.recipe, inputs: made.inputs, ...(describedFor ? { account: describedFor } : {}) }
      return backends.described(job, made.seed, made.provenance.backend.id, assetPath).catch((error: unknown) => {
        logs.add(
          'kernel',
          'warn',
          `exported a picture without what its backend ran: ${error instanceof Error ? error.message : String(error)}`,
        )
        return null
      })
    }
    const found = await resolvePictures(
      s.bus.document,
      picks,
      assetPath,
      modelName,
      fields,
      (asset) => s.labelOf([asset]),
      describedFor === undefined ? undefined : describe,
    )
    if (found.length === 0) throw new KernelError('refused', '所选图片都还没有结果')
    return found
  }

  /** The file of the film export `id` made, and what goes with it. */
  function filmOf(id: string) {
    const { bus, project } = current()
    const record = readFilm(bus.document.nodes)
      .film.episodes.flatMap((episode) => episode.exports)
      .find((one) => one.id === id)
    const path = record && project.assetPath(record.video.asset)
    if (!path) throw new KernelError('not-found', '导出记录已删除')
    return { path, name: record.name, extension: extname(record.video.asset).slice(1), subtitles: record.subtitles }
  }

  return {
    composeLayers: (edit) => composeLayers(current(), edit),
    prepareLayers: async (edit, format) => prepared.add(await prepareLayers(current(), edit, format)),
    async exportPictures(options, given, job, ctx) {
      const folder = await jailed(ctx.principal, given)
      const pictures = await picturesOf(options.pictures, options.metadata ? accountOf(ctx.principal) : undefined)
      const total = pictures.length
      return exportToFolder(pictures, options, folder, (done) => emit('export', { job, done, total }), making)
    },
    async saveSheet(options, given, ctx) {
      const dir = await jailed(ctx.principal, given)
      const sheet = await contactSheet(await picturesOf(options.pictures), options)
      const extension = extensionOf[options.format]
      const name = `${await freeName(dir, `${options.title.trim() || current().project.name} ${day(new Date())}`, extension)}.${extension}`
      await writeFile(join(dir, name), sheet, { flag: 'wx' })
      return { files: 1, bytes: sheet.length, folder: dir }
    },
    async saveRecipes(ids, given, ctx) {
      const dir = await jailed(ctx.principal, given)
      const { bus, project } = current()
      const file = recipeFile(bus.document, ids, backends.info(accountOf(ctx.principal)).models, fields)
      if (!file) throw new KernelError('refused', '所选图片均为导入，没有生成参数')
      const text = JSON.stringify(file, null, 2)
      const [only] = file.pictures
      const extension = RECIPE_EXTENSION.slice(1)
      const name = `${await freeName(dir, file.pictures.length === 1 && only ? only.name : project.name, extension)}.${extension}`
      await writeFile(join(dir, name), text, { flag: 'wx' })
      return { files: 1, bytes: Buffer.byteLength(text), folder: dir }
    },
    async prepareDownload(kind, options, ctx) {
      const stamp = day(new Date())
      let download: Download
      // Each kind has its own options: an export's have `naming`, a sheet's `columns`.
      const describedFor = 'naming' in options && options.metadata ? accountOf(ctx.principal) : undefined
      if (kind === 'file' && 'naming' in options) {
        const [picture, ...others] = await picturesOf(options.pictures, describedFor)
        if (!picture || others.length) throw new KernelError('invalid', 'a file download is of one picture')
        const file = exportFile(picture, options, making)
        download = { name: file.name, type: file.type, send: async (write) => write(await file.bytes()) }
      } else if (kind === 'zip' && 'naming' in options) {
        const pictures = await picturesOf(options.pictures, describedFor)
        download = {
          name: `${current().project.name} ${stamp}.zip`,
          type: 'application/zip',
          send: (write) => exportZip(pictures, options, write, making),
        }
      } else if (kind === 'sheet' && 'columns' in options) {
        const pictures = await picturesOf(options.pictures)
        const extension = extensionOf[options.format]
        download = {
          name: `${options.title.trim() || current().project.name} ${stamp}.${extension}`,
          type: options.format === 'jpeg' ? 'image/jpeg' : `image/${options.format}`,
          send: async (write) => write(await contactSheet(pictures, options)),
        }
      } else throw new KernelError('invalid', `the options are not those of a ${kind} download`)
      return prepared.add(download)
    },
    async saveFilm(id, given, ctx) {
      const dir = await jailed(ctx.principal, given)
      const { path, name, extension, subtitles } = filmOf(id)
      await mkdir(dir, { recursive: true })
      return parts.unfinished.in(dir, async (temporary) => {
        await mkdir(temporary)
        const video = join(temporary, extension)
        await copyFile(path, video, constants.COPYFILE_EXCL)
        let bytes = (await stat(video)).size
        const extensions = [extension]
        if (subtitles) {
          await writeFile(join(temporary, 'srt'), subtitles, { flag: 'wx' })
          bytes += Buffer.byteLength(subtitles)
          extensions.push('srt')
        }

        // Players pair captions by name. Claim the whole set before moving either file, so another window
        // taking a name only costs another choice of name, not another copy of the film.
        const nextName = await freeNames(dir, name, ...extensions)
        for (;;) {
          const base = nextName()
          const claimed: string[] = []
          try {
            for (const ext of extensions) {
              const file = join(dir, `${base}.${ext}`)
              await writeFile(file, '', { flag: 'wx' })
              claimed.push(file)
            }
            for (const [i, ext] of extensions.entries()) await rename(join(temporary, ext), claimed[i]!)
            return { files: claimed.length, bytes, folder: dir }
          } catch (error) {
            const cleared = await Promise.allSettled(claimed.map((file) => rm(file, { force: true })))
            const collision = claimed.length < extensions.length && (error as NodeJS.ErrnoException).code === 'EEXIST'
            if (!collision || cleared.some((r) => r.status === 'rejected')) throw error
          }
        }
      })
    },
    async prepareFilm(id) {
      const { path, name, extension } = filmOf(id)
      return prepared.add({
        name: `${cleanName(name)}.${extension}`,
        type: extension === 'webm' ? 'video/webm' : 'video/mp4',
        async send(write) {
          for await (const chunk of createReadStream(path)) await write(chunk as Uint8Array)
        },
      })
    },
    async recipeText(ids) {
      const texts = await Promise.all(settingsMetas(current().bus.document, ids, modelName, fields).map((meta) => formats.text(meta)))
      const found = texts.filter((text) => text !== null)
      return found.length ? found.join('\n\n') : null
    },
    async createShare(picks, title, ctx) {
      const s = current()
      // A project only shared with the person on a server is its owner's to publish.
      ownersOnly(ctx.principal, '创建分享链接')
      await jailed(ctx.principal, s.project.dir)
      const pictures = await picturesOf(picks)
      if (pictures.some((p) => p.kind !== 'image')) throw new KernelError('refused', '分享链接只支持图片，请取消选择视频和音频')
      return shares.create(
        s.project.dir,
        title || s.project.name,
        pictures.map(({ name, asset, width, height }) => ({ name, asset, width, height })),
      )
    },
    // A link's id is what opens it: whoever may not make one may not see one either, to pass it on.
    async listShares(ctx) {
      ownersOnly(ctx.principal, '查看分享链接')
      const { dir } = current().project
      await jailed(ctx.principal, dir)
      return shares.list(dir)
    },
    async revokeShare(id, ctx) {
      ownersOnly(ctx.principal, '撤销分享链接')
      const { dir } = current().project
      await jailed(ctx.principal, dir)
      return shares.revoke(dir, id)
    },
  }
}
