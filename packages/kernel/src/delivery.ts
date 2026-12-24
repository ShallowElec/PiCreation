/**
 * Pictures out of the project: as files in a folder or a zip, one alone as its own file, with or without their recipe
 * inside, and as one contact sheet. Everything is encoded by sharp from the project's own files; nothing here changes the project.
 *
 * With metadata, each picture's recipe is written into its file by the exporter for its type (`imageFormats.ts`); an
 * imported picture has no recipe and carries only its name. Without metadata a file has none but the AI label, which
 * what a model made always has: no EXIF, ICC profile or other text. A video or sound is copied as the project holds it,
 * whatever the format, size and metadata asked for; a contact sheet shows a video by its poster.
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { ExportMeta, MediaKind, RequestDescription } from '@picreation/plugin-api'
import type { ProjectDocument } from '@picreation/core'
import type { OverlayOptions, Sharp } from 'sharp'
import { aiLabel, APP, labelledPicture } from './shared/aiLabel'
import {
  cleanName,
  day,
  extensionOf,
  fileName,
  stateIn,
  type ExportOptions,
  type ExportResult,
  type PicturePick,
  type SheetOptions,
} from './shared/delivery'
import { fileSays, labelFile } from './label/file'
import { cornerMark, letters, MARK_HEIGHT } from './label/mark'
import { loadSharp } from './loadSharp'
import {
  ASSET_TYPES,
  currentResult,
  kindOf,
  readImage,
  shownResult,
  stepChain,
  type ImageParams,
  type Provenance,
  type Recipe,
  type Result,
} from './shared/image'
import { exportedMade, exportedStep, type StepFields } from './shared/exported'
import { pathFree } from './shared/models'
import { shownSettings } from './shared/recipe'
import { KernelError } from './shared/rpc'
import { callOf, type Step, type StepCallRecord, type StepResult } from './shared/steps'
import { ZipWriter } from './zip'

/** One picture to write, resolved from the document. */
export interface Picture {
  name: string
  kind: MediaKind
  asset: string
  path: string
  /** A video's poster file. */
  poster?: string
  /** A video's or sound's length, in seconds. */
  duration?: number
  width: number
  height: number
  /** How it was made, with no path in it (`exportedMade`); null for an imported picture. */
  recipe: Recipe | null
  seed?: number
  /** The model's name as people read it (`modelTitle`), with no path; none for an imported picture. */
  modelName?: string
  /** The edit steps it went through, without the files their settings name, and with no path. */
  edits: StepCallRecord[]
  /** What made it, when the app recorded that, with no path in it. */
  provenance?: Provenance
  /** The ComfyUI graph its backend ran for it, with the seed it used and no path in it, when asked for. */
  request?: RequestDescription
  /** The AI label its file gets, when a model made it. */
  label?: string
}

/** How a result was made, as the document keeps it. */
export type MadeRecord = NonNullable<Result['made']>

/** What making the files takes besides the options. */
export interface Making {
  /** Writes a picture's recipe into its encoded file, as `ImageFormats.embed` does. */
  embed(bytes: Uint8Array, mime: string, meta: ExportMeta): Promise<Uint8Array>
  /** A folder for the copy of a video or sound that gets its AI label only now. */
  temp: string
  /** Hears why a file goes without the AI label it should have. */
  unlabelled(why: string): void
}

/**
 * The pictures picked, as files of the project. A pick whose picture is gone or shows nothing is skipped, but one that
 * names a state is refused once that is gone, as what stands in its place is not what the person looked at; a picture's
 * file that is missing from the project is an error, since the export would silently lack it. `fields` gives the
 * settings of each step kind: those that name a project's file, such as a painted mask, a picture's recipe leaves out.
 * `labelOf` gives the AI label of a file a model made. With `describe`, a picture made by a backend that describes what
 * it ran as a ComfyUI graph gets that graph.
 */
export async function resolvePictures(
  doc: ProjectDocument,
  picks: PicturePick[],
  assetPath: (asset: string) => string | null,
  modelName: (recipe: Recipe) => string,
  fields: StepFields,
  labelOf: (asset: string) => Promise<string | undefined>,
  describe?: (made: MadeRecord, node: string) => Promise<RequestDescription | null>,
): Promise<Picture[]> {
  const found: Picture[] = []
  for (const pick of picks) {
    const p = readImage(doc.nodes[pick.node])
    const state = p && pick.state && stateIn(p, pick.state)
    if (pick.state && !state) throw new KernelError('refused', '要导出的图片已删除，请重新选择')
    if (!p) continue
    const shows = pick.result === undefined || pick.result === p.current
    const result = state ? state.from : shows ? currentResult(p) : p.results[pick.result ?? 0]
    const file = state ? state.file : shows ? shownResult(p) : result
    const path = file && assetPath(file.asset)
    if (!file || !path) continue
    const there = await stat(path).then(
      () => true,
      () => false,
    )
    if (!there) throw new Error(`「${p.name}」的图片文件不在项目文件夹里`)
    const recipe = result?.made?.recipe ?? p.recipe
    const poster = 'poster' in file && file.poster ? assetPath(file.poster) : null
    // A candidate went through none of the steps.
    const edits = state ? state.through.map(({ step, made }) => madeCall(step, made, p, fields)) : shows ? shownEdits(p, fields) : []
    const kind = kindOf(file)
    const made = result?.made
    const described = describe && made && kind === 'image' ? await describe(made, pick.node) : null
    const label = await labelOf(file.asset)
    found.push({
      name: p.name,
      kind,
      asset: file.asset,
      path,
      ...(poster ? { poster } : {}),
      ...('duration' in file && file.duration ? { duration: file.duration } : {}),
      width: file.width,
      height: file.height,
      ...exportedMade(recipe, result?.made?.provenance, p),
      ...(result?.made ? { seed: result.made.seed } : {}),
      // A model nothing names but its id goes by that, which may hold a path.
      ...(recipe ? { modelName: pathFree('model', modelName(recipe), p) } : {}),
      edits,
      // ComfyUI's graph is what another tool reopens from a picture; a platform's request body is of use to no reader of it.
      ...(described?.format === 'comfy-api' ? { request: described } : {}),
      ...(label === undefined ? {} : { label }),
    })
  }
  return found
}

/** `base`, or "base (2)", "base (3)"…: the first with no file of `extensions` in `used` (lower case); those are then added there. */
function unused(base: string, extensions: readonly string[], used: Set<string>): string {
  const files = (name: string) => extensions.map((extension) => `${name}.${extension}`.toLowerCase())
  let name = base
  for (let k = 2; files(name).some((file) => used.has(file)); k++) name = `${base} (${k})`
  for (const file of files(name)) used.add(file)
  return name
}

/** A name, without extension, for a new file in `folder`, or one of each of `extensions`, that is not taken there yet. */
export async function freeName(folder: string, base: string, ...extensions: string[]): Promise<string> {
  await mkdir(folder, { recursive: true })
  return unused(cleanName(base), extensions, new Set((await readdir(folder)).map((f) => f.toLowerCase())))
}

/** The extension a picture's file gets: the format asked for, or a video's or sound's own. */
const extensionFor = (p: Picture, o: Pick<ExportOptions, 'format'>) =>
  p.kind === 'image' ? extensionOf[o.format] : extname(p.asset).slice(1)

/**
 * The pictures with the file names, extension included, that `naming` gives them, in order (see `fileName`). A name already taken,
 * by an earlier picture or by a file in `taken` (lower case), gets " (2)", " (3)"… before the extension.
 */
function named(
  pictures: Picture[],
  o: Pick<ExportOptions, 'format' | 'naming'>,
  date: Date,
  taken = new Set<string>(),
): [Picture, string][] {
  const used = new Set(taken)
  return pictures.map((p, i) => {
    const extension = extensionFor(p, o)
    const base = fileName(o.naming, { name: p.name, n: i + 1, total: pictures.length, seed: p.seed, date })
    return [p, `${unused(base, [extension], used)}.${extension}`]
  })
}

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function sized(image: Sharp, p: Picture, size: ExportOptions['size']): Sharp {
  if (size.kind === 'long') return image.resize(size.px, size.px, { fit: 'inside', withoutEnlargement: true, kernel: 'lanczos3' })
  if (size.kind === 'scale' && size.factor !== 1) {
    const w = Math.max(1, Math.round(p.width * size.factor))
    const h = Math.max(1, Math.round(p.height * size.factor))
    return image.resize(w, h, { fit: 'fill', kernel: 'lanczos3' })
  }
  return image
}

const metaOf = (p: Pick<Picture, 'name' | 'recipe' | 'seed' | 'modelName' | 'edits' | 'provenance' | 'request'>): ExportMeta => ({
  name: p.name,
  recipe: p.recipe,
  ...(p.seed === undefined ? {} : { seed: p.seed }),
  ...(p.modelName ? { modelName: p.modelName } : {}),
  edits: p.edits,
  ...(p.provenance ? { provenance: p.provenance } : {}),
  ...(p.request ? { request: p.request } : {}),
})

/** The call step `step` of picture `p` made `made` with, without the files its settings name and with no path. */
const madeCall = (step: Step, { made }: StepResult, p: ImageParams, fields: StepFields): StepCallRecord =>
  callOf(exportedStep({ ...step, ...made.step }, fields, p))

/** The edit steps what picture `p` shows went through: those that are on with a result in use, each as it made that one. */
const shownEdits = (p: ImageParams, fields: StepFields): StepCallRecord[] =>
  stepChain(p).flatMap(({ step, used }) => (step.on && used ? [madeCall(step, used, p, fields)] : []))

/**
 * What an export of what each picture among `ids` shows writes into its file (`metaOf`), with the settings a copy of
 * them takes (`shownSettings`), for the text of them other tools read: an imported picture has none and is left out.
 * It carries no `request`, which would ask each picture's backend, and a copy does not wait for that.
 */
export function settingsMetas(
  doc: ProjectDocument,
  ids: string[],
  modelName: (recipe: Recipe) => string,
  fields: StepFields,
): ExportMeta[] {
  return shownSettings(doc, ids).map(({ p, recipe, seed, provenance }) =>
    metaOf({
      name: p.name,
      ...exportedMade(recipe, provenance, p),
      ...(seed === undefined ? {} : { seed }),
      // A model nothing names but its id goes by that, which may hold a path.
      modelName: pathFree('model', modelName(recipe), p),
      edits: shownEdits(p, fields),
    }),
  )
}

/**
 * `image`, in the size it is to have, with 「AI 生成」 over it. It is drawn first, since only that tells its size: the
 * project may have a picture down at the size that was asked for, not at the one its engine made.
 */
async function marked(image: Sharp): Promise<Sharp> {
  const { data, info } = await image.raw().toBuffer({ resolveWithObject: true })
  const { width, height, channels } = info
  const drawn = (await loadSharp())(data, { raw: { width, height, channels } })
  drawn.composite([{ input: cornerMark(width, height, 'bottom'), gravity: 'southeast' }])
  // Laying something over a picture gives it an alpha channel.
  return channels % 2 ? drawn.removeAlpha() : drawn
}

/** One picture as a file, in the format, size and with the metadata and the mark asked for; a video or sound as it is. */
async function encode(p: Picture, o: Omit<ExportOptions, 'pictures' | 'naming'>, by: Making): Promise<Uint8Array> {
  if (p.kind !== 'image') return media(p, by)
  // Turned as it shows, for its size and the corner of the mark are meant so, and a file without its metadata says no more
  // how to turn it.
  const plain = sized((await loadSharp())(p.path).autoOrient(), p, o.size)
  const image = o.mark && p.label !== undefined ? await marked(plain) : plain
  const encoded =
    o.format === 'png'
      ? image.png()
      : o.format === 'jpeg'
        ? image.flatten({ background: '#ffffff' }).jpeg({ quality: o.quality, mozjpeg: true })
        : image.webp({ quality: o.quality })
  const bytes = await encoded.toBuffer()
  const labelled = p.label === undefined ? bytes : await labelledPicture(bytes, p.label)
  return o.metadata ? by.embed(labelled, `image/${o.format}`, metaOf(p)) : labelled
}

/**
 * A video's or sound's file. It has its AI label from when it was stored, unless that was before the app labelled what it
 * stores or it carries content credentials, which storing must not break; a copy for others gets the label here.
 */
async function media(p: Picture, by: Making): Promise<Uint8Array> {
  if (p.label === undefined || (await fileSays(p.path)).label !== undefined) return readFile(p.path)
  const dir = await mkdtemp(join(by.temp, 'picreation-label-'))
  const copy = join(dir, 'copy')
  try {
    await labelFile(p.path, copy, p.label)
    return await readFile(copy)
  } catch (error) {
    // Such as a full disk, which says nothing of the file.
    if ((error as NodeJS.ErrnoException).syscall) throw error
    by.unlabelled(error instanceof Error ? error.message : String(error))
    return await readFile(p.path)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * Writes the pictures into `folder`, never over a file already there, and says how far it is after each one. A file
 * that cannot be written stops the export; the files before it stay.
 */
export async function exportToFolder(
  pictures: Picture[],
  o: ExportOptions,
  folder: string,
  progress: (done: number) => void,
  by: Making,
  date = new Date(),
): Promise<ExportResult> {
  await mkdir(folder, { recursive: true })
  const existing = new Set((await readdir(folder)).map((f) => f.toLowerCase()))
  let bytes = 0
  let unlabelled = 0
  const counting: Making = {
    ...by,
    unlabelled(why) {
      unlabelled++
      by.unlabelled(why)
    },
  }
  for (const [i, [p, name]] of named(pictures, o, date, existing).entries()) {
    const data = await encode(p, o, counting)
    // The name was free a moment ago; a file that appeared since is still not overwritten.
    await writeFile(join(folder, name), data, { flag: 'wx' })
    bytes += data.length
    progress(i + 1)
  }
  return { files: pictures.length, bytes, folder, ...(unlabelled ? { unlabelled } : {}) }
}

/**
 * One picture as the file an export of it alone makes: the name and bytes it gets in a folder, and its media type. The
 * bytes are made only when asked for.
 */
export function exportFile(
  p: Picture,
  o: ExportOptions,
  by: Making,
  date = new Date(),
): { name: string; type: string; bytes(): Promise<Uint8Array> } {
  const name = named([p], o, date)[0]![1]
  // A video's or sound's asset id ends in one of the types an asset may have (ASSET_ID).
  const type = p.kind === 'image' ? `image/${o.format}` : ASSET_TYPES[extname(p.asset) as keyof typeof ASSET_TYPES]
  return { name, type, bytes: () => encode(p, o, by) }
}

/** Writes the pictures as one zip, piece by piece, through `write`. */
export async function exportZip(
  pictures: Picture[],
  o: ExportOptions,
  write: (chunk: Uint8Array) => Promise<void>,
  by: Making,
  date = new Date(),
): Promise<void> {
  const zip = new ZipWriter(write)
  for (const [p, name] of named(pictures, o, date)) await zip.add(name, await encode(p, o, by), false, date)
  await zip.finish()
}

const THEMES = {
  dark: { background: '#0f0d0b', tile: '#1a1714', title: '#f4efe6', text: '#e2dbcf', quiet: '#8f887c', star: '#fbf6ec' },
  white: { background: '#ffffff', tile: '#f3f1ed', title: '#16130f', text: '#2a2620', quiet: '#7a7368', star: '#16130f' },
}

/** About how wide `text` is at a font size of 1: CJK and full-width characters are square, the rest about half. */
const ems = (text: string) => [...text].reduce((w, ch) => w + ((ch.codePointAt(0) ?? 0) >= 0x2e80 ? 1 : 0.56), 0)

/** `text` cut with an ellipsis to fit `width` at `size`. */
function fit(text: string, size: number, width: number): string {
  if (ems(text) * size <= width) return text
  let cut = [...text]
  while (cut.length && (ems(cut.join('')) + 1) * size > width) cut = cut.slice(0, -1)
  return `${cut.join('')}…`
}

/**
 * What sets the facts of a sheet's line apart: an ideographic space, wide enough to part 「30 步」 from 「种子 7」 where a
 * plain one, as narrow as the spaces inside them, would run them together; and no mark, which would read as text.
 */
const APART = '\u3000'

/**
 * The line under a picture on a sheet, fitted to `width` at `size`: model, steps (or a video's length) and seed, or that
 * it was imported. A long model name is cut alone, to the room the facts after it leave, so they always show.
 */
function sheetLine(p: Picture, size: number, width: number): string {
  if (!p.recipe) return fit('导入的图片', size, width)
  const facts = [
    p.kind === 'image' ? `${p.recipe.steps} 步` : `${p.kind === 'video' ? '视频' : '声音'} ${Math.round(p.duration ?? 0)} 秒`,
    p.seed === undefined ? '' : `种子 ${p.seed}`,
  ]
    .filter(Boolean)
    .join(APART)
  const room = width - ems(`${APART}${facts}`) * size
  // Too narrow a tile for even a character of the name and its ellipsis: the facts alone.
  if (!p.modelName || room < 2 * size) return fit(facts, size, width)
  return `${fit(p.modelName, size, room)}${APART}${facts}`
}

/** The largest side a sheet may have: WebP stops at 16383 pixels. */
const SHEET_MAX = 16000

/**
 * One picture of the pictures side by side: a title and the date at the top, then a grid of frames `tile` wide, each
 * picture fitted into one with its name and its model, steps and seed under it. The text is SVG drawn by sharp with the system's
 * sans-serif, which fontconfig falls back from for Chinese. With a picture in it that a model made, the sheet has an AI
 * label of its own, and shows 「AI 生成」 when asked to.
 */
export async function contactSheet(pictures: Picture[], o: SheetOptions, date = new Date()): Promise<Uint8Array> {
  const sharp = await loadSharp()
  if (pictures.length === 0) throw new Error('所选项中没有图片')
  const theme = THEMES[o.background]
  const t = o.tile
  const columns = Math.min(o.columns, pictures.length)
  const rows = Math.ceil(pictures.length / columns)
  const margin = Math.round(Math.max(40, t * 0.16))
  const gap = Math.round(Math.max(18, t * 0.08))
  const titleSize = Math.round(Math.max(26, Math.min(56, t * 0.11)))
  const subSize = Math.round(titleSize * 0.5)
  const nameSize = Math.round(Math.max(13, Math.min(26, t * 0.052)))
  const lineSize = Math.round(nameSize * 0.84)
  const header = margin + titleSize + subSize * 2.2 + gap * 1.6
  const caption = Math.round(nameSize * 0.9 + nameSize * 1.3 + lineSize * 1.4)
  // Frames as tall as the tallest picture needs, within 1:2 and 2:3, so pictures of one shape fill theirs.
  const frame = Math.round(t * Math.min(1.5, Math.max(0.5, ...pictures.map((p) => p.height / p.width))))
  const cell = frame + caption
  const width = margin * 2 + columns * t + (columns - 1) * gap
  const body = Math.round(header + rows * cell + (rows - 1) * gap + margin * 0.8)
  const generated = pictures.some((p) => p.label !== undefined)
  // In a strip of its own at the bottom, where it covers no caption; its height goes by a sheet that has the strip.
  const mark = o.mark && generated ? MARK_HEIGHT * Math.min(width, (body + margin) / (1 - MARK_HEIGHT)) : 0
  const height = mark ? Math.ceil(body + mark + margin) : body
  if (width > SHEET_MAX || height > SHEET_MAX) throw new Error(`拼图尺寸 ${width}×${height} 过大，请减少列数、缩小格子或分批拼图`)
  const radius = Math.round(t * 0.025)
  const at = (i: number) => ({ x: margin + (i % columns) * (t + gap), y: Math.round(header + Math.floor(i / columns) * (cell + gap)) })

  const title = o.title.trim() || '拼图'
  const font = `font-family="sans-serif"`
  const star = (x: number, y: number, s: number) =>
    `<path transform="translate(${x} ${y}) scale(${s / 24})" fill="${theme.star}" d="M12 2.5C12.7 8 16 11.3 21.5 12 16 12.7 12.7 16 12 21.5 11.3 16 8 12.7 2.5 12 8 11.3 11.3 8 12 2.5Z"/>`
  const starSize = titleSize * 0.8
  const text = [
    star(margin - starSize * 0.08, margin + titleSize * 0.12, starSize),
    `<text x="${margin + starSize * 1.25}" y="${margin + titleSize * 0.86}" ${font} font-size="${titleSize}" font-weight="600" fill="${theme.title}">${xml(fit(title, titleSize, width - margin * 2 - starSize * 1.25))}</text>`,
    `<text x="${margin}" y="${margin + titleSize + subSize * 1.8}" ${font} font-size="${subSize}" fill="${theme.quiet}">${xml(`${day(date)}${APART}${pictures.length} 张`)}</text>`,
    ...pictures.flatMap((p, i) => {
      const { x, y } = at(i)
      const nameY = y + frame + nameSize * 0.9 + nameSize
      return [
        `<rect x="${x}" y="${y}" width="${t}" height="${frame}" rx="${radius}" fill="${theme.tile}"/>`,
        `<text x="${x}" y="${nameY}" ${font} font-size="${nameSize}" font-weight="500" fill="${theme.text}">${xml(fit(p.name, nameSize, t))}</text>`,
        `<text x="${x}" y="${nameY + lineSize * 1.45}" ${font} font-size="${lineSize}" fill="${theme.quiet}">${xml(sheetLine(p, lineSize, t))}</text>`,
      ]
    }),
    ...(mark ? [letters(width - margin, height - margin, mark, `fill="${theme.title}"`)] : []),
  ]
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${text.join('')}</svg>`
  // A video shows by its poster; one without, and sound, keep the empty frame.
  const shown = pictures.flatMap((p, i) => {
    const still = p.kind === 'image' ? p.path : p.poster
    return still ? [{ still, i }] : []
  })
  const tiles: OverlayOptions[] = await Promise.all(
    shown.map(async ({ still, i }) => {
      const { data, info } = await sharp(still)
        .autoOrient()
        .resize(t, frame, { fit: 'inside', kernel: 'lanczos3' })
        .toBuffer({ resolveWithObject: true })
      const corners = `<svg xmlns="http://www.w3.org/2000/svg" width="${info.width}" height="${info.height}"><rect width="100%" height="100%" rx="${radius}" fill="#fff"/></svg>`
      const rounded = await sharp(data)
        .ensureAlpha()
        .composite([{ input: Buffer.from(corners), blend: 'dest-in' }])
        .png()
        .toBuffer()
      const { x, y } = at(i)
      return { input: rounded, left: x + Math.round((t - info.width) / 2), top: y + Math.round((frame - info.height) / 2) }
    }),
  )
  const sheet = sharp({ create: { width, height, channels: 3, background: theme.background } }).composite([
    { input: Buffer.from(svg) },
    ...tiles,
  ])
  const encoded =
    o.format === 'png' ? sheet.png() : o.format === 'jpeg' ? sheet.jpeg({ quality: 90, mozjpeg: true }) : sheet.webp({ quality: 90 })
  const bytes = await encoded.toBuffer()
  if (!generated) return bytes
  return labelledPicture(bytes, aiLabel(APP, createHash('sha256').update(bytes).digest('hex').slice(0, 32)))
}
