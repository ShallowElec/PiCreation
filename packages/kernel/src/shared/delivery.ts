/**
 * Getting pictures out of the app: exporting files, a contact sheet of many pictures, and read-only share links. The
 * options are checked with these schemas in the kernel, since a page may run anywhere.
 */
import { equal, type ProjectDocument } from '@picreation/core'
import { z } from 'zod'
import { currentResult, readImage, shownResult, stepChain, type ImageParams, type Recipe, type Result } from './image'
import { kindOf, type MediaAsset } from './media'
import { resultsOf, type Step, type StepResult } from './steps'

/**
 * One picture to deliver: a picture's node and, for a liked candidate that is not the one it shows, that result's index.
 * Without `result` it is what the picture shows, after its edit steps; with `state`, that state of it, in use or not.
 */
const pickSchema = z.strictObject({
  node: z.string().min(1),
  result: z.int().min(0).optional(),
  /** The result `asset` that step `step` made, in its run at `at`, or, with a null step, that the picture was made as. */
  state: z.strictObject({ step: z.string().nullable(), asset: z.string(), at: z.number().optional() }).optional(),
})
export type PicturePick = z.infer<typeof pickSchema>
type PictureState = NonNullable<PicturePick['state']>

/** Identical pixels can have different editable sources. A repeat of the same design still reuses its result. */
export function sameGeneration(a: Result, b: Result): boolean {
  if (a.asset !== b.asset || a.mesh !== b.mesh || !equal(a.layers, b.layers) || !equal(a.tracking, b.tracking)) return false
  if (!equal(a.extras, b.extras) || !equal(a.studioData, b.studioData)) return false
  const first = a.made?.recipe
  const second = b.made?.recipe
  if (!first?.creation?.studio && !second?.creation?.studio) return true
  // Matching bytes are not enough to recover timed captions or a track against its original playback settings.
  return (
    kindOf(a) === kindOf(b) &&
    a.width === b.width &&
    a.height === b.height &&
    a.duration === b.duration &&
    a.fps === b.fps &&
    a.poster === b.poster &&
    equal(first, second)
  )
}

export function needsProjectMedia(result: Result | undefined, recipe: Recipe | null): boolean {
  return !!(
    result?.mesh ||
    result?.layers ||
    result?.tracking ||
    result?.extras ||
    result?.studioData ||
    result?.made?.recipe.creation?.studio ||
    recipe?.creation?.studio
  )
}

/** The file to deliver, the result it began as and the edits that led from one to the other. */
export interface ResolvedPick {
  file: MediaAsset
  from: Result
  through: { step: Step; made: StepResult }[]
}

/** A named state takes precedence. Only the current result goes through the edits in use. */
export function resolvePick(p: ImageParams, { state, result }: PicturePick): ResolvedPick | undefined {
  if (state) return stateIn(p, state)
  const index = result ?? p.current
  const from = p.results[index]
  if (!from) return undefined
  if (index !== p.current) return { file: from, from, through: [] }
  const through: ResolvedPick['through'] = []
  for (const { step, used } of stepChain(p)) if (step.on && used) through.push({ step, made: used })
  return { file: through.at(-1)?.made ?? from, from, through }
}

/** A state is gone once its file or the result it began as is gone. */
function stateIn(p: ImageParams, { step, asset, at }: PictureState): ResolvedPick | undefined {
  const original = (asset: string) => {
    const current = currentResult(p)
    return current?.asset === asset ? current : p.results.find((r) => r.asset === asset)
  }
  if (step === null) {
    const from = at === undefined ? original(asset) : p.results.find((r) => r.asset === asset && r.made?.at === at)
    return from && { file: from, from, through: [] }
  }
  const links = stepChain(p)
  const last = links.findIndex((l) => l.step.id === step)
  const file = resultsOf(links[last]?.output).find((r) => r.asset === asset && r.made.at === at)
  if (!file) return undefined
  // Back by what each was made from: the steps before may have other results in use since.
  const through = [{ step: links[last]!.step, made: file }]
  let input = file.made.input
  for (let i = last - 1; i >= 0; i--) {
    const { step, output, used } = links[i]!
    const made = used?.asset === input ? used : resultsOf(output).find((r) => r.asset === input)
    if (!made) continue
    through.unshift({ step, made })
    input = made.made.input
  }
  const from = original(input)
  return from && { file, from, through }
}

export const FORMATS = ['png', 'jpeg', 'webp'] as const
export type Format = (typeof FORMATS)[number]
export const extensionOf: Record<Format, string> = { png: 'png', jpeg: 'jpg', webp: 'webp' }

export const exportSchema = z.strictObject({
  pictures: z.array(pickSchema).min(1).max(2000),
  format: z.enum(FORMATS),
  /** For JPEG and WebP, 1–100; PNG is lossless and ignores it. */
  quality: z.int().min(1).max(100),
  /** The long edge is never enlarged; a scale may enlarge. */
  size: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('original') }),
    z.strictObject({ kind: z.literal('long'), px: z.int().min(16).max(16384) }),
    z.strictObject({ kind: z.literal('scale'), factor: z.number().min(0.05).max(4) }),
  ]),
  /** A file name pattern: {name} the picture's name, {n} the running number, {seed} its seed, {date} today. */
  naming: z.string().trim().min(1).max(200),
  /** Embed the recipe in the files; without it a file has no metadata but the AI label of what a model made. */
  metadata: z.boolean(),
  /** Show 「AI 生成」 on the pictures a model made; videos are copied without it. */
  mark: z.boolean(),
})
export type ExportOptions = z.infer<typeof exportSchema>

/** The naming rules the export card offers; any other pattern is the user's own. */
export const NAMING = { name: '{name}', numbered: '{n}-{name}' } as const

const pad2 = (n: number) => String(n).padStart(2, '0')
/** YYYY-MM-DD in local time. */
export const day = (date: Date): string => `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`

/** What a file name may not hold on any of the systems the files may be copied to. */
// eslint-disable-next-line no-control-regex -- control characters are among what it removes
const UNSAFE = /[\u0000-\u001f<>:"/\\|?*]/g

/**
 * `text` as a file name, without what some system would refuse, and without the invisible characters that format text
 * (`\p{Cf}`), which could turn its end around to show another type than it has: 灯塔\u202Egnp.zip shows as 灯塔piz.png.
 */
export const cleanName = (text: string): string =>
  text
    .replace(/\p{Cf}/gu, '')
    .replace(UNSAFE, '_')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .match(/^.{1,120}/su)?.[0]
    .toWellFormed() ?? '未命名'

/**
 * The file name, without extension, that `pattern` gives the `n`th of `total` pictures: {name}, {n} (padded to the
 * width of the total, at least 2), {seed} (empty for a picture without one) and {date}.
 */
export function fileName(pattern: string, f: { name: string; n: number; total: number; seed?: number | undefined; date: Date }): string {
  const width = Math.max(2, String(f.total).length)
  return cleanName(
    pattern.replace(/\{(name|n|seed|date)\}/g, (_, key: string) =>
      key === 'name' ? f.name : key === 'n' ? String(f.n).padStart(width, '0') : key === 'seed' ? String(f.seed ?? '') : day(f.date),
    ),
  )
}

export const sheetSchema = z.strictObject({
  pictures: z.array(pickSchema).min(1).max(400),
  title: z.string().max(80),
  columns: z.int().min(1).max(12),
  /** How wide the frame each picture is fitted into is, in pixels; frames are as tall as the pictures need. */
  tile: z.int().min(96).max(1024),
  background: z.enum(['dark', 'white']),
  format: z.enum(FORMATS),
  /** Show 「AI 生成」 on the sheet, once, when a model made any of the pictures. */
  mark: z.boolean(),
})
export type SheetOptions = z.infer<typeof sheetSchema>

/** What an export wrote. */
export interface ExportResult {
  files: number
  /** Bytes written, all files together. */
  bytes: number
  folder: string
  /** How many of them go without the AI label they should have, since a file built as theirs is takes none. */
  unlabelled?: number
}

/** How far an export to a folder is; `job` is the id the page gave the export. */
export interface ExportProgress {
  job: string
  done: number
  total: number
}

export const shareSchema = z.strictObject({ pictures: z.array(pickSchema).min(1).max(500), title: z.string().trim().max(80) })

/** A share link, as its owner sees it. The link is `/s/<id>?k=<key>` on the kernel's address. */
export interface ShareInfo {
  id: string
  key: string
  title: string
  /** Epoch ms. */
  created: number
  /** How often the share page was opened. */
  views: number
  pictures: { name: string; asset: string; likes: { name?: string }[] }[]
}

/** A share as a viewer sees it: names and sizes only, and how many liked each picture. */
export interface ShareView {
  title: string
  created: number
  pictures: { name: string; width: number; height: number; likes: number; liked: boolean }[]
}

/** The share page's address, on the kernel's address as the browser reached it. */
export const shareUrl = (origin: string, share: Pick<ShareInfo, 'id' | 'key'>): string =>
  `${origin}/s/${share.id}?k=${encodeURIComponent(share.key)}`

/**
 * Pictures in reading order on the canvas: rows from the top, each row from the left. A picture joins a row while its
 * top is above the middle of the row's first picture, so pictures set roughly side by side read as one row.
 */
function readingOrder(doc: ProjectDocument, nodes: string[]): string[] {
  const placed = nodes.flatMap((id) => {
    const node = doc.nodes[id]
    const p = readImage(node)
    const shown = p && shownResult(p)
    return node && p && shown ? [{ id, x: node.position.x, y: node.position.y, h: (p.size * shown.height) / shown.width }] : []
  })
  placed.sort((a, b) => a.y - b.y)
  const rows: (typeof placed)[] = []
  for (const item of placed) {
    const row = rows.at(-1)
    const first = row?.[0]
    if (row && first && item.y < first.y + first.h / 2) row.push(item)
    else rows.push([item])
  }
  return rows.flatMap((row) => row.sort((a, b) => a.x - b.x).map((i) => i.id))
}

/** The pictures among `ids` that show something, as they show it, in reading order. */
export const selectionPicks = (doc: ProjectDocument, ids: string[]): PicturePick[] => readingOrder(doc, ids).map((node) => ({ node }))

/**
 * Every liked picture in the project, in reading order: a liked result that a picture shows is taken as it shows it,
 * after its edit steps; a liked candidate it does not show is taken as it was made.
 */
export function likedPicks(doc: ProjectDocument): PicturePick[] {
  return readingOrder(doc, Object.keys(doc.nodes)).flatMap((node) => {
    const p = readImage(doc.nodes[node])
    return (p?.results ?? []).flatMap((r, i) => (r.liked ? [i === p?.current ? { node } : { node, result: i }] : []))
  })
}
