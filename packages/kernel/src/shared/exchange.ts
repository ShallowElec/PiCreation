import { z } from 'zod'
import type { MediaEntry } from './filmCreation'
import { privateText, refOf } from './creationMedia'
import { MEDIA_ID } from './mediaId'
import { title } from './productionFields'
import { KernelError } from './rpc'
import { clipSchema, cutSchema } from './timeline'

export const OTIO_LIMIT = 8 * 1024 * 1024
const fileKey = z.string().regex(/^m[1-9]\d{0,4}$/)
const mediaRef = z
  .string()
  .max(128)
  .regex(/^m-[0-9a-z]+-[a-z0-9]+$/)
const mapping = z.strictObject({ key: fileKey, ref: mediaRef })
export const exchangeSchema = z.strictObject({
  type: z.literal('exchange'),
  action: z.literal('import'),
  timeline: z
    .string()
    .min(1)
    .max(OTIO_LIMIT)
    .describe('OpenTimelineIO Timeline.1 JSON, not a path. Import as a separate editable version.'),
  mapping: z
    .array(mapping)
    .max(10000)
    .describe('Map distinct active references in first-use order (m1, m2, …) to project media refs. Never supply paths.'),
  name: title.refine((value) => !privateText.test(value), '名称不能包含路径或私密信息').optional(),
})
export type ExchangeOp = z.infer<typeof exchangeSchema>

// Only presentation and in-timeline relationships cross the boundary. In particular a file, card, shot,
// template or provider cannot be smuggled into the new cut as an effect or a stored alternative take.
const fields = cutSchema.shape
const local = z.string().regex(/^i\d{1,8}$/)
const grouped = { id: local, group: local.optional() }
const place = (value: number | [string, ...unknown[]]) => typeof value === 'number' || local.safeParse(value[0]).success
const picture = clipSchema
  .pick({
    inFrame: true,
    frames: true,
    speed: true,
    fit: true,
    zoom: true,
    panX: true,
    panY: true,
    transform: true,
    keyframes: true,
    grade: true,
    effects: true,
    blend: true,
    retime: true,
    master: true,
    spatial: true,
    protected: true,
    transition: true,
    transitionFrames: true,
    volume: true,
  })
  .extend(grouped)
const overlay = fields.overlays.unwrap().element.shape
const sound = fields.sounds.element
const caption = fields.captions.element
export const exchangeEdit = z.strictObject({
  fps: fields.fps,
  captionStyle: fields.captionStyle,
  captionSize: fields.captionSize,
  captionHeight: fields.captionHeight,
  locked: fields.locked,
  muted: fields.muted,
  solo: fields.solo,
  sync: fields.sync,
  adjustments: fields.adjustments.refine((items) => !items?.some(({ id, name }) => !local.safeParse(id).success || privateText.test(name))),
  clips: z.array(picture),
  overlays: z.array(picture.extend({ start: overlay.start, lane: overlay.lane })).optional(),
  sounds: z.array(
    sound
      .pick({
        frames: true,
        cutEnd: true,
        track: true,
        lane: true,
        keyframes: true,
        master: true,
        spatial: true,
        inFrame: true,
        speed: true,
        retime: true,
        volume: true,
        fadeIn: true,
        fadeOut: true,
      })
      .extend({ ...grouped, start: sound.shape.start.refine(place) }),
  ),
  captions: z.array(
    caption
      .pick({
        frames: true,
        lead: true,
        trail: true,
        lane: true,
        style: true,
        animation: true,
        review: true,
        timings: true,
        positions: true,
      })
      .extend({ ...grouped, start: caption.shape.start.refine(place), soundId: local.optional() }),
  ),
})

const time = z.object({ OTIO_SCHEMA: z.literal('RationalTime.1'), value: z.number(), rate: z.number().positive() })
const range = z.object({
  OTIO_SCHEMA: z.literal('TimeRange.1'),
  start_time: time,
  duration: time.extend({ value: z.number().nonnegative() }),
})
const metadata = z
  .object({
    PiCreation: z
      .object({
        key: local.optional(),
        kind: z.enum(['title', 'caption', 'chapter', 'marker']).optional(),
        lane: z.int().min(0).max(999).optional(),
      })
      .optional(),
  })
  .nullish()
const marker = z.object({
  OTIO_SCHEMA: z.enum(['Marker.1', 'Marker.2']),
  name: z.string().nullish(),
  color: z.string().nullish(),
  marked_range: range,
  metadata,
})
const effect = z.object({ OTIO_SCHEMA: z.string(), time_scalar: z.number().optional(), enabled: z.boolean().optional() })
const item = {
  name: z.string().nullish(),
  enabled: z.boolean().optional(),
  source_range: range.nullish(),
  markers: z.array(marker).optional(),
  effects: z.array(effect).optional(),
}
const reference = z.object({
  OTIO_SCHEMA: z.enum(['ExternalReference.1', 'MissingReference.1']),
  name: z.string().nullish(),
  target_url: z.string().max(8192).nullish(),
  available_range: range.nullish(),
})
const child = z.object({
  OTIO_SCHEMA: z.enum(['Clip.1', 'Clip.2', 'Gap.1', 'Transition.1']),
  ...item,
  metadata,
  media_reference: reference.nullish(),
  active_media_reference_key: z.string().optional(),
  media_references: z.record(z.string(), z.unknown()).optional(),
  transition_type: z.string().optional(),
  in_offset: time.optional(),
  out_offset: time.optional(),
})
const track = z.object({
  OTIO_SCHEMA: z.literal('Track.1'),
  kind: z.enum(['Video', 'Audio']),
  ...item,
  children: z.array(child),
})
const header = z.object({
  width: fields.width.optional(),
  height: fields.height.optional(),
  language: z.string().max(128).optional(),
  invalid: z.literal(true).optional(),
  edit: z.unknown().optional(),
})
const timeline = z.object({
  OTIO_SCHEMA: z.literal('Timeline.1'),
  name: z.string().nullish(),
  global_start_time: time.nullish(),
  tracks: z.object({ OTIO_SCHEMA: z.literal('Stack.1'), ...item, children: z.array(track).max(1000) }),
  metadata: z.object({ PiCreation: header.optional() }).nullish(),
})

interface FileChoice {
  key: string
  name: string
  kind: 'picture' | 'sound' | 'video'
  ref?: string
}

const label = (name?: string | null) => (name && !privateText.test(name) ? name.trim().slice(0, 128) : '')

// A receiving project may not have imported the originals yet. Retain the opaque identity, not
// a relative path, so matching the same bytes later still permits a lossless round trip.
function projectRef(url: string) {
  if (url.startsWith('project:')) return mediaRef.safeParse(url.slice(8)).data
  const asset = url.replace(/^(?:\.\/)?media\//, '')
  if (asset !== url && MEDIA_ID.test(asset)) return refOf(asset)
}

/** Select only the active reference. A target URL identifies equal references; it is never opened, even for a preview. */
function active(item: z.infer<typeof child>) {
  if (item.OTIO_SCHEMA === 'Clip.1') return item.media_reference
  const key = item.active_media_reference_key ?? 'DEFAULT_MEDIA'
  const refs = item.media_references
  if (!refs || !Object.hasOwn(refs, key)) throw new KernelError('invalid', 'OTIO 片段没有可用的活动素材引用')
  const result = reference.safeParse(refs[key])
  if (!result.success) throw new KernelError('invalid', '仅支持 OTIO 外部素材或离线引用，请先将生成器和序列转换为单个素材')
  return result.data
}

function checkSize(text: string) {
  if (text.length > OTIO_LIMIT || (text.length > OTIO_LIMIT / 3 && new TextEncoder().encode(text).length > OTIO_LIMIT))
    throw new KernelError('invalid', 'OTIO 时间线不能超过 8 MiB')
}

/** Shared with the file picker, so a changed bin or a forged mapping cannot silently reassign a file on import. */
export function readExchange(value: unknown, media: readonly MediaEntry[]) {
  if (typeof value === 'string') {
    checkSize(value)
    try {
      value = JSON.parse(value)
    } catch {
      throw new KernelError('invalid', '无法解析 OTIO JSON，请选择未压缩的 .otio 时间线')
    }
  }
  const parsed = timeline.safeParse(value)
  if (!parsed.success) throw new KernelError('invalid', 'OTIO 结构或时间参数无效。请选择含平铺画面轨、声音轨的 Timeline.1，先展开嵌套序列')
  const doc = parsed.data
  const warnings = new Set<string>()
  const pi = doc.metadata?.PiCreation
  const edit = pi?.edit === undefined ? undefined : exchangeEdit.safeParse(pi.edit)
  if (pi) {
    if (edit && !edit.success) pi.invalid = true
    if (pi.invalid) warnings.add('PiCreation 效果数据不完整或无效，已忽略；按标准 OTIO 剪辑导入。')
    pi.edit = pi.invalid ? undefined : edit?.data
    if (pi.language) pi.language = label(pi.language)
  }
  doc.name = label(doc.name) || 'OTIO 剪辑'
  const files: FileChoice[] = []
  const choices = new Map<string, FileChoice>()
  const known = new Set(media.map((entry) => entry.ref))
  const keys = new Map<string, string>()
  let unsupported = 0,
    transitions = 0
  function clean(node: z.infer<typeof track> | z.infer<typeof child> | typeof doc.tracks, clip = false) {
    node.name = label(node.name)
    for (const cue of node.markers ?? []) {
      if (cue.name && privateText.test(cue.name)) cue.name = ''
      if (cue.color && !/^[A-Z_]{1,24}$/.test(cue.color)) cue.color = ''
    }
    for (const fx of node.effects ?? []) {
      if (!clip || !['FreezeFrame.1', 'LinearTimeWarp.1'].includes(fx.OTIO_SCHEMA)) {
        fx.OTIO_SCHEMA = 'Effect.1'
        if (fx.enabled !== false) unsupported++
      }
    }
  }
  clean(doc.tracks)
  for (const row of doc.tracks.children) {
    clean(row)
    for (const item of row.children) {
      const clip = item.OTIO_SCHEMA === 'Clip.1' || item.OTIO_SCHEMA === 'Clip.2'
      clean(item, clip)
      const original = clip ? active(item) : undefined
      delete item.media_reference
      delete item.media_references
      delete item.active_media_reference_key
      if (item.OTIO_SCHEMA === 'Transition.1') {
        if (item.transition_type !== 'SMPTE_Dissolve' || row.kind !== 'Video') {
          delete item.transition_type
          transitions++
        }
      } else delete item.transition_type
      if (!clip) continue
      const url = original?.target_url || ''
      const kind = row.kind === 'Video' ? 'picture' : 'sound'
      const origin = projectRef(url)
      const ref = origin && known.has(origin) ? origin : undefined
      const token = origin ? `project:${origin}` : url
      let file = token ? choices.get(token) : undefined
      if (!file) {
        const key = `m${files.length + 1}`
        const leaf = url.split(/[?#]/, 1)[0]?.split(/[\\/]/).at(-1)
        const filename = leaf && /\.[a-z0-9]{2,6}$/i.test(leaf) ? label(leaf) : ''
        file = { key, kind, name: label(original?.name) || item.name || filename || `素材 ${files.length + 1}`, ...(ref && { ref }) }
        if (token) choices.set(token, file)
        files.push(file)
      } else if (file.kind !== kind) file.kind = 'video'
      const target = origin ? `project:${origin}` : `source:${file.key}`
      keys.set(target, file.key)
      item.OTIO_SCHEMA = 'Clip.1'
      item.media_reference = {
        OTIO_SCHEMA: 'ExternalReference.1',
        name: file.name,
        target_url: target,
        available_range: original?.available_range,
      }
    }
  }
  if (files.length > 10000) throw new KernelError('invalid', 'OTIO 素材超过一万份，请按章节拆分后导入')
  if (unsupported) warnings.add(`已跳过 ${unsupported} 项无法转换的第三方效果，请对照参考片还原。`)
  if (transitions) warnings.add(`${transitions} 个不支持的转场将按硬切保留剪辑点。`)
  if (doc.global_start_time?.value) warnings.add('保留片内相对时间，时间线起始时码归零。')
  return { doc, files, keys, warnings, edit: pi?.invalid ? undefined : edit?.data }
}

export function exchangeInfo(timeline: string, media: readonly MediaEntry[]) {
  const { doc, files, warnings } = readExchange(timeline, media)
  const safe = JSON.stringify(doc)
  checkSize(safe)
  return { name: doc.name!, files, warnings: [...warnings], timeline: safe }
}
