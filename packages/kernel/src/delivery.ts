/**
 * Pictures out of the project: as files in a folder or a zip, with or without their recipe inside, and as one contact
 * sheet. Everything is encoded by sharp from the project's own files; nothing here changes the project.
 *
 * What a file with metadata carries:
 * - PNG: two iTXt chunks (UTF-8 text). `parameters` is the recipe in the text form other image tools read (the
 *   description, `Negative prompt: …`, then `Steps, Sampler, Schedule type, CFG scale, Shift, Seed, Size, Model, Model
 *   id, Tier`, and `VAE` and `LoRAs` when set); `picreation` is JSON `{ app, name, recipe, seed, edits }`, the edits
 *   being the edit steps' settings as in a recipe file.
 * - JPEG and WebP: one XMP packet with the name as `dc:title`, the `parameters` text as `dc:description` and the same
 *   JSON as `picreation:recipe`.
 * An imported picture has no recipe and carries only its name. Without metadata a file has none at all: no EXIF, XMP,
 * ICC profile or text. A video or sound is copied as the backend made it, whatever the format, size and metadata asked
 * for; a contact sheet shows a video by its poster.
 */
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { MediaKind } from '@picreation/plugin-api'
import { crc32 } from 'node:zlib'
import type { ProjectDocument } from '@picreation/core'
import sharp, { type OverlayOptions, type Sharp } from 'sharp'
import {
  cleanName,
  day,
  extensionOf,
  fileName,
  type ExportOptions,
  type ExportResult,
  type PicturePick,
  type SheetOptions,
} from './shared/delivery'
import { currentResult, kindOf, readImage, shownResult, stepChain, type Recipe } from './shared/image'
import { editOf, type Edit } from './shared/steps'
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
  /** How it was made; null for an imported picture. */
  recipe: Recipe | null
  seed?: number
  /** The model's name as the backend gives it, when it knows the model. */
  modelName?: string
  /** The settings of the edit steps it went through. */
  edits: Edit[]
}

/**
 * The pictures picked, as files of the project. A pick whose picture is gone or shows nothing is skipped; a picture's
 * file that is missing from the project is an error, since the export would silently lack it.
 */
export async function resolvePictures(
  doc: ProjectDocument,
  picks: PicturePick[],
  assetPath: (asset: string) => string | null,
  models: { id: string; name: string }[],
): Promise<Picture[]> {
  const found: Picture[] = []
  for (const pick of picks) {
    const p = readImage(doc.nodes[pick.node])
    if (!p) continue
    const shows = pick.result === undefined || pick.result === p.current
    const result = shows ? currentResult(p) : p.results[pick.result ?? 0]
    const file = shows ? shownResult(p) : result
    const path = file && assetPath(file.asset)
    if (!file || !path) continue
    const there = await stat(path).then(
      () => true,
      () => false,
    )
    if (!there) throw new Error(`「${p.name}」的图片文件不在项目文件夹里`)
    const recipe = result?.made?.recipe ?? p.recipe
    const modelName = recipe && models.find((m) => m.id === recipe.model)?.name
    const poster = 'poster' in file && file.poster ? assetPath(file.poster) : null
    // What it shows went through the steps that are on, up to the first one out of date; a candidate went through none.
    const edits: Edit[] = []
    for (const link of shows ? stepChain(p) : []) {
      if (!link.step.on) continue
      if (!link.fresh) break
      edits.push(editOf(link.step))
    }
    found.push({
      name: p.name,
      kind: kindOf(file),
      asset: file.asset,
      path,
      ...(poster ? { poster } : {}),
      ...('duration' in file && file.duration ? { duration: file.duration } : {}),
      width: file.width,
      height: file.height,
      recipe,
      ...(result?.made ? { seed: result.made.seed } : {}),
      ...(modelName ? { modelName } : {}),
      edits: edits.map((e) => (e.kind === 'inpaint' ? { ...e, mask: null } : e)),
    })
  }
  return found
}

/** `base`, or "base (2)", "base (3)"…: the first whose file is not in `used` (lower case); it is then added there. */
function unused(base: string, extension: string, used: Set<string>): string {
  let name = base
  for (let k = 2; used.has(`${name}.${extension}`.toLowerCase()); k++) name = `${base} (${k})`
  used.add(`${name}.${extension}`.toLowerCase())
  return name
}

/** A name, without extension, for a new file in `folder` that is not taken there yet. */
export async function freeName(folder: string, base: string, extension: string): Promise<string> {
  await mkdir(folder, { recursive: true })
  return unused(cleanName(base), extension, new Set((await readdir(folder)).map((f) => f.toLowerCase())))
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
    return [p, `${unused(base, extension, used)}.${extension}`]
  })
}

/** The recipe in the text form other image tools read from a PNG's `parameters`. */
function parameters(p: Picture): string | null {
  const r = p.recipe
  if (!r) return null
  const fields: [string, string | number | undefined][] = [
    ['Steps', r.steps],
    ['Sampler', r.sampler],
    ['Schedule type', r.scheduler],
    ['CFG scale', r.cfg],
    ['Shift', r.shift],
    ['Seed', p.seed ?? r.seed ?? undefined],
    ['Size', `${r.width}x${r.height}`],
    ['Model', p.modelName ?? r.model],
    ['Model id', r.model],
    ['Tier', r.tier],
    ['VAE', r.vae || undefined],
    ['LoRAs', r.loras.map((l) => `${l.id}:${l.strength}`).join(' ') || undefined],
  ]
  const line = fields.flatMap(([k, v]) => (v === undefined ? [] : [`${k}: ${v}`])).join(', ')
  return [r.prompt, ...(r.negative ? [`Negative prompt: ${r.negative}`] : []), line].join('\n')
}

const recipeJson = (p: Picture) =>
  JSON.stringify({ app: 'PiCreation', name: p.name, recipe: p.recipe, ...(p.seed === undefined ? {} : { seed: p.seed }), edits: p.edits })

/** A PNG chunk: length, type, data and the CRC of type and data. */
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'latin1')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, crc])
}

/** The PNG signature and the IHDR chunk, which always come first. */
const PNG_HEAD = 8 + 25

/**
 * Adds uncompressed iTXt chunks right after a PNG's header, before the pixels, where readers that stop at the pixels
 * still find them.
 */
function withText(png: Buffer, entries: [string, string][]): Buffer {
  const chunks = entries.map(([key, text]) =>
    chunk('iTXt', Buffer.concat([Buffer.from(key, 'latin1'), Buffer.from([0, 0, 0, 0, 0]), Buffer.from(text, 'utf8')])),
  )
  return Buffer.concat([png.subarray(0, PNG_HEAD), ...chunks, png.subarray(PNG_HEAD)])
}

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function xmp(p: Picture): string {
  const alt = (text: string) => `<rdf:Alt><rdf:li xml:lang="x-default">${xml(text)}</rdf:li></rdf:Alt>`
  const description = parameters(p)
  return [
    '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>',
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:picreation="urn:picreation:recipe:1">',
    `<dc:title>${alt(p.name)}</dc:title>`,
    description ? `<dc:description>${alt(description)}</dc:description>` : '',
    `<picreation:recipe>${xml(recipeJson(p))}</picreation:recipe>`,
    '</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>',
  ].join('')
}

function sized(image: Sharp, p: Picture, size: ExportOptions['size']): Sharp {
  if (size.kind === 'long') return image.resize(size.px, size.px, { fit: 'inside', withoutEnlargement: true, kernel: 'lanczos3' })
  if (size.kind === 'scale' && size.factor !== 1) {
    const w = Math.max(1, Math.round(p.width * size.factor))
    const h = Math.max(1, Math.round(p.height * size.factor))
    return image.resize(w, h, { fit: 'fill', kernel: 'lanczos3' })
  }
  return image
}

/** One picture as a file, in the format, size and with the metadata asked for; a video or sound as it is. */
async function encode(p: Picture, o: Pick<ExportOptions, 'format' | 'quality' | 'size' | 'metadata'>): Promise<Buffer> {
  if (p.kind !== 'image') return readFile(p.path)
  const image = sized(sharp(p.path), p, o.size)
  if (o.format === 'png') {
    const png = await image.png().toBuffer()
    if (!o.metadata) return png
    const text = parameters(p)
    return withText(png, [...(text ? [['parameters', text] as [string, string]] : []), ['picreation', recipeJson(p)]])
  }
  const lossy =
    o.format === 'jpeg'
      ? image.flatten({ background: '#ffffff' }).jpeg({ quality: o.quality, mozjpeg: true })
      : image.webp({ quality: o.quality })
  return (o.metadata ? lossy.withXmp(xmp(p)) : lossy).toBuffer()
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
  date = new Date(),
): Promise<ExportResult> {
  await mkdir(folder, { recursive: true })
  const existing = new Set((await readdir(folder)).map((f) => f.toLowerCase()))
  let bytes = 0
  for (const [i, [p, name]] of named(pictures, o, date, existing).entries()) {
    const data = await encode(p, o)
    // The name was free a moment ago; a file that appeared since is still not overwritten.
    await writeFile(join(folder, name), data, { flag: 'wx' })
    bytes += data.length
    progress(i + 1)
  }
  return { files: pictures.length, bytes, folder }
}

/** Writes the pictures as one zip, piece by piece, through `write`. */
export async function exportZip(
  pictures: Picture[],
  o: ExportOptions,
  write: (chunk: Uint8Array) => Promise<void>,
  date = new Date(),
): Promise<void> {
  const zip = new ZipWriter(write)
  for (const [p, name] of named(pictures, o, date)) await zip.add(name, await encode(p, o), false, date)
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

/** The line under a picture on a sheet: model, steps (or a video's length) and seed, or that it was imported. */
const sheetLine = (p: Picture) =>
  p.recipe
    ? [
        p.modelName ?? p.recipe.model,
        p.kind === 'image' ? `${p.recipe.steps} 步` : `${p.kind === 'video' ? '视频' : '声音'} ${Math.round(p.duration ?? 0)} 秒`,
        p.seed === undefined ? '' : `种子 ${p.seed}`,
      ]
        .filter(Boolean)
        .join(' · ')
    : '导入的图'

/** The largest side a sheet may have: WebP stops at 16383 pixels. */
const SHEET_MAX = 16000

/**
 * One picture of the pictures side by side: a title and the date at the top, then a grid of frames `tile` wide, each
 * picture fitted into one with its name and its model, steps and seed under it. The text is SVG drawn by sharp with the system's
 * sans-serif, which fontconfig falls back from for Chinese.
 */
export async function contactSheet(pictures: Picture[], o: SheetOptions, date = new Date()): Promise<Buffer> {
  if (pictures.length === 0) throw new Error('没有可以拼的图')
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
  const height = Math.round(header + rows * cell + (rows - 1) * gap + margin * 0.8)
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
    `<text x="${margin}" y="${margin + titleSize + subSize * 1.8}" ${font} font-size="${subSize}" fill="${theme.quiet}">${xml(`${day(date)} · ${pictures.length} 张`)}</text>`,
    ...pictures.flatMap((p, i) => {
      const { x, y } = at(i)
      const nameY = y + frame + nameSize * 0.9 + nameSize
      return [
        `<rect x="${x}" y="${y}" width="${t}" height="${frame}" rx="${radius}" fill="${theme.tile}"/>`,
        `<text x="${x}" y="${nameY}" ${font} font-size="${nameSize}" font-weight="500" fill="${theme.text}">${xml(fit(p.name, nameSize, t))}</text>`,
        `<text x="${x}" y="${nameY + lineSize * 1.45}" ${font} font-size="${lineSize}" fill="${theme.quiet}">${xml(fit(sheetLine(p), lineSize, t))}</text>`,
      ]
    }),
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
  if (o.format === 'png') return sheet.png().toBuffer()
  return o.format === 'jpeg' ? sheet.jpeg({ quality: 90, mozjpeg: true }).toBuffer() : sheet.webp({ quality: 90 }).toBuffer()
}
