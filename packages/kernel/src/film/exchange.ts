import { equal } from '@picreation/core'
import type { CreationPoint, MediaEntry } from '../shared/filmCreation'
import { refOf } from '../shared/creationMedia'
import { readExchange, type ExchangeOp } from '../shared/exchange'
import { identity } from '../shared/motion'
import type { ProductionResult } from '../shared/production'
import { sourceStart, travel } from '../shared/retime'
import { KernelError } from '../shared/rpc'
import {
  audioTracks,
  cutSchema,
  emptyCut,
  filmLength,
  playedCut,
  shortBy,
  silentClip,
  type Cut,
  type FilmClip,
  type FilmSource,
  type SoundClip,
} from '../shared/timeline'
import { otio } from './otio'
import type { ProductionInput } from './productionInput'

type Exchange = ReturnType<typeof readExchange>
type Document = Exchange['doc']
type Row = Document['tracks']['children'][number]
type Item = Row['children'][number]
type Marker = NonNullable<Row['markers']>[number]
type Time = NonNullable<Document['global_start_time']>
type Source = (item: Item) => FilmSource | undefined
type Input = Pick<ProductionInput, 'cut' | 'media' | 'newId' | 'resolve' | 'signal'>

async function relink(input: Input, op: ExchangeOp, { files, keys }: Exchange, media: MediaEntry[]): Promise<Source> {
  const choices = new Map(op.mapping.map(({ key, ref }) => [key, ref]))
  if (choices.size !== op.mapping.length) throw new KernelError('invalid', 'OTIO 素材匹配重复，请为每份原片选择一份工程素材')
  const bin = new Map(media.map(({ ref, source }) => [ref, source]))
  const resolved = new Map<string, FilmSource>()
  const checked = new Set<string>()
  for (const file of files) {
    const source = bin.get(choices.get(file.key) ?? file.ref ?? '')
    choices.delete(file.key)
    if (!source) throw new KernelError('invalid', `请先将 OTIO 素材 ${file.key} 对应到本工程已有素材`)
    if (source.kind !== 'video' && (source.kind === 'image' ? file.kind !== 'picture' : file.kind !== 'sound'))
      throw new KernelError('invalid', `OTIO 素材 ${file.key} 与使用它的轨道类型不符`)
    if (!checked.has(source.asset)) {
      input.signal.throwIfAborted()
      if (!(await input.resolve(source.asset))) throw new KernelError('invalid', `OTIO 素材 ${file.key} 的工程原片已丢失，请重新链接`)
      checked.add(source.asset)
    }
    resolved.set(file.key, source)
  }
  if (choices.size) throw new KernelError('invalid', 'OTIO 引用已变化，请重新匹配素材')
  return (item) => resolved.get(keys.get(item.media_reference?.target_url ?? '') ?? '')
}

// Compare what the other editor actually plays, not its spelling of optional defaults or Clip.1 vs Clip.2.
function projection({ tracks, global_start_time }: Document) {
  const markers = (list: Marker[] = []) => list.map((m) => [m.name, m.marked_range, m.color, m.metadata?.PiCreation])
  const controls = (node: Row | Item | typeof tracks) => [
    node.enabled !== false,
    node.source_range ?? null,
    markers(node.markers),
    node.effects?.filter((fx) => fx.enabled !== false).map((fx) => [fx.OTIO_SCHEMA, fx.time_scalar]) ?? [],
  ]
  return [
    global_start_time?.rate,
    controls(tracks),
    tracks.children.map((row) => [
      row.kind,
      row.name,
      controls(row),
      row.children.map((item) => [
        item.OTIO_SCHEMA,
        item.metadata?.PiCreation?.key,
        controls(item),
        item.media_reference?.target_url,
        item.media_reference?.available_range?.start_time.value ?? 0,
      ]),
    ]),
  ]
}

/** Rehydrate a presentation only if exporting it again reproduces the incoming public edit. An external
 * trim, reorder, replacement, detached soundtrack or deleted marker always wins over stale extensions. */
function restore({ doc, edit }: Exchange, base: Cut, source: Source, media: MediaEntry[]): Cut | undefined {
  if (!edit || edit.fps !== base.fps) return
  const items = new Map<string, Item>()
  for (const row of doc.tracks.children)
    for (const item of row.children) {
      const key = item.metadata?.PiCreation?.key
      if (!key) continue
      if (items.has(key)) return
      items.set(key, item)
    }
  const markers = new Map<string, Marker>()
  for (const marker of doc.tracks.markers ?? []) {
    const key = marker.metadata?.PiCreation?.key
    if (key) markers.set(key, marker)
  }
  const picture = (control: (typeof edit.clips)[number]) => {
    const item = items.get(control.id)
    return item && { ...control, name: item.name ?? '', source: source(item) }
  }
  const candidate = cutSchema.safeParse({
    ...base,
    ...edit,
    clips: edit.clips.map(picture),
    overlays: edit.overlays?.map(picture),
    sounds: edit.sounds.map((sound) => {
      const item = items.get(sound.id)
      const own = typeof sound.start !== 'number' && sound.start[3] === 'own'
      return item && (own ? sound : { ...sound, source: source(item) })
    }),
    captions: edit.captions.map((cue) => ({ ...cue, text: markers.get(cue.id)?.name })),
  })
  if (!candidate.success || candidate.data.captions.some((c) => c.timings?.some((word) => word.to > c.text.length))) return
  const expected = readExchange(otio(candidate.data), media)
  if (equal(projection(doc), projection(expected.doc))) return candidate.data
}

function frameRate(doc: Document, fallback: number) {
  const { tracks } = doc
  function rate(row?: Row) {
    const item = row?.children.find((item) => item.source_range || item.media_reference?.available_range)
    return row?.source_range?.duration.rate ?? item?.source_range?.duration.rate ?? item?.media_reference?.available_range?.duration.rate
  }
  const value =
    doc.global_start_time?.rate ??
    tracks.source_range?.duration.rate ??
    rate(tracks.children.find((row) => row.kind === 'Video')) ??
    rate(tracks.children[0])
  return value && value >= 1 && value <= 120 ? value : fallback
}

function busOf(name: string): SoundClip['track'] {
  const numbered = /^A([1-4])(?:[.\s]|$)/.exec(name)
  if (numbered) return audioTracks[Number(numbered[1]) - 1]!
  if (/music|score|bgm|配乐|音乐/i.test(name)) return 'music'
  if (/ambien|atmos|环境/i.test(name)) return 'ambience'
  if (/sfx|effects|foley|音效/i.test(name)) return 'effects'
  return 'dialogue'
}

function speedOf(item: Item) {
  let scalar = 1
  for (const fx of item.effects ?? []) {
    if (fx.enabled === false) continue
    if (fx.OTIO_SCHEMA === 'FreezeFrame.1') scalar = 0
    if (fx.OTIO_SCHEMA === 'LinearTimeWarp.1') scalar *= fx.time_scalar ?? 1
  }
  if (scalar && (Math.abs(scalar) < 0.1 || Math.abs(scalar) > 8))
    throw new KernelError('invalid', 'OTIO 变速超出 0.1 至 8 倍，请先在原软件中渲染此片段')
  return scalar
}

function standard({ doc, warnings, edit }: Exchange, base: Cut, source: Source, newId: () => string) {
  const { tracks } = doc
  const { fps } = base
  const cut: Cut = { ...base, clips: [], sounds: [], captions: [] }
  const points: CreationPoint[] = []
  const controls = new Map(edit && edit.fps === fps ? [...edit.clips, ...(edit.overlays ?? [])].map((clip) => [clip.id, clip]) : [])
  let kept = 0
  const at = (time: Time) => (time.value / time.rate) * fps
  const startOf = (node: Item | Row | typeof tracks) => (node.source_range ? at(node.source_range.start_time) : 0)
  const length = (node: Row | typeof tracks) => (node.source_range ? at(node.source_range.duration) : Infinity)
  const origin = startOf(tracks)
  const span = length(tracks)
  const lanes = new Map<SoundClip['track'], number>()
  let video = -1,
    total = 0
  function mark(marks: Marker[] | undefined, offset: number, limit: number, scalar = 1, sourceStart = 0) {
    for (const marker of marks ?? []) {
      const { kind, lane } = marker.metadata?.PiCreation ?? {}
      const { start_time, duration } = marker.marked_range
      const first = (at(start_time) - sourceStart) / scalar + offset
      const last = first + at(duration) / scalar
      const start = Math.max(0, Math.round(Math.min(first, last)))
      if (Math.max(first, last) < 0 || start >= limit) continue
      const frames = Math.min(Math.round(limit) - start, Math.max(1, Math.round(Math.max(first, last)) - start))
      if (frames < 1) continue
      if (kind === 'caption' || kind === 'title') {
        cut.captions.push({
          id: newId(),
          start,
          frames,
          text: marker.name ?? '',
          ...(kind === 'title' && { lane: lane || 1 }),
          ...(marker.color === 'RED' && { review: true }),
        })
      } else {
        ;(cut.chapters ??= []).push({
          id: newId(),
          start,
          frames,
          name: marker.name?.trim().slice(0, 128) || '标记',
          kind: kind === 'chapter' ? 'chapter' : 'marker',
        })
      }
    }
  }
  mark(tracks.markers, -origin, span)
  const gap = (frames: number, name = '空隙'): FilmClip => ({
    id: newId(),
    name,
    inFrame: 0,
    frames,
    fit: 'contain',
    speed: 1,
    volume: 0,
    transition: 'cut',
    transitionFrames: 0,
  })
  for (const row of tracks.children) {
    const audio = row.kind === 'Audio'
    if (!audio) video++
    const track = busOf(row.name ?? '')
    const lane = lanes.get(track) ?? 0
    if (audio) lanes.set(track, lane + 1)
    const offset = startOf(row) + origin
    const limit = Math.min(span, length(row) - origin)
    mark(row.markers, -offset, limit)
    let cursor = -offset,
      dissolve = 0
    if (!audio && !video && Math.round(cursor) > 0) cut.clips.push(gap(Math.round(cursor)))
    for (const item of row.children) {
      if (item.OTIO_SCHEMA === 'Transition.1') {
        if (item.transition_type === 'SMPTE_Dissolve' && item.in_offset && item.out_offset) {
          dissolve = Math.round(at(item.in_offset) + at(item.out_offset))
          warnings.add('叠化按相邻片段可用长度近似转换，剪辑点不移动。')
        }
        continue
      }
      const available = item.media_reference?.available_range
      const range = item.source_range ?? available
      if (!range || range.duration.value < 0) throw new KernelError('invalid', 'OTIO 片段缺少有效的源区间或素材时长')
      const first = cursor
      cursor += at(range.duration)
      // Round shared boundaries, not each duration, to avoid drifting on fractional and mixed-rate tracks.
      const start = Math.max(0, Math.round(first))
      const end = Math.round(Math.min(limit, cursor))
      if (!Number.isFinite(end) || end > 10_000_000) throw new KernelError('invalid', 'OTIO 时间线超过可编辑长度')
      const frames = end - start
      if (frames <= 0) continue
      total = Math.max(total, end)
      if (item.effects?.some((fx) => fx.enabled !== false && fx.OTIO_SCHEMA === 'Effect.1'))
        points.push({ frame: start, end, label: '未转换的第三方效果' })
      const file = source(item)
      const scalar = speedOf(item)
      mark(item.markers, scalar < 0 ? cursor : first, end, scalar || 1, at(range.start_time))
      if (!file) {
        if (!audio && !video) cut.clips.push(gap(frames, item.name || '空隙'))
        dissolve = 0
        continue
      }
      const enabled = tracks.enabled !== false && row.enabled !== false && item.enabled !== false
      const trim = scalar < 0 ? Math.max(0, cursor - limit) : Math.max(0, -first)
      const from = at(range.start_time) - (available ? at(available.start_time) : 0) + trim * Math.abs(scalar)
      if (from < -1e-6 || from > 10_000_000) throw new KernelError('invalid', 'OTIO 素材入点超出可用范围，请检查源时码')
      const inFrame = Math.floor(from + 1e-7)
      const phase = from - inFrame
      const clock = {
        inFrame,
        frames,
        speed: Math.abs(scalar) || 1,
        ...(scalar <= 0 || phase > 1e-7
          ? { retime: { ...(scalar === 0 && { freeze: true }), ...(scalar < 0 && { reverse: true }), ...(phase > 1e-7 && { phase }) } }
          : {}),
      }
      if (shortBy({ ...clock, source: file }, fps)) warnings.add('部分素材不足剪辑时长，画面会停在末帧，声音超出的部分静音。')
      if (audio) {
        if (!scalar) {
          warnings.add('声音轨的定格区间作为静音保留。')
          continue
        }
        cut.sounds.push({
          id: newId(),
          start,
          track,
          ...(lane && { lane }),
          source: file,
          ...clock,
          volume: enabled ? 1 : 0,
          fadeIn: 0,
          fadeOut: 0,
        })
      } else {
        const clip = { ...gap(frames, item.name || file.name), source: file, ...clock }
        // A trim on one track must not discard another shot's look. Never reattach old timings,
        // transition handles or volume keys to a new edit (the external soundtrack is authoritative).
        const look = controls.get(item.metadata?.PiCreation?.key ?? '')
        if (
          enabled &&
          look &&
          look.frames === frames &&
          Math.abs(sourceStart(look) - from) < 1e-6 &&
          Math.abs((travel(look, frames) * (look.retime?.reverse ? -1 : 1)) / frames - scalar) < 1e-6 &&
          item.media_reference?.target_url === `project:${refOf(file.asset)}`
        ) {
          const { fit, zoom, panX, panY, transform, keyframes, grade, effects, blend } = look
          Object.assign(clip, {
            fit,
            zoom,
            panX,
            panY,
            transform,
            grade,
            effects,
            blend,
            keyframes: silentClip({ ...clip, keyframes }).keyframes,
          })
          kept++
        }
        if (!enabled) {
          clip.transform = { ...identity, opacity: 0 }
          warnings.add('停用的画面按透明度为零导入，保留原有位置。')
        }
        if (dissolve > 0) {
          clip.transition = 'dissolve'
          clip.transitionFrames = Math.min(dissolve, frames)
          dissolve = 0
        }
        if (!video) cut.clips.push(clip)
        else (cut.overlays ??= []).push({ ...clip, start, lane: video })
      }
    }
  }
  const tail = total - filmLength(playedCut(cut))
  if (tail > 0) cut.clips.push(gap(total - cut.clips.reduce((n, c) => n + c.frames, 0)))
  return { cut, points, kept }
}

export async function exchange(input: Input, op: ExchangeOp): Promise<ProductionResult> {
  input.signal.throwIfAborted()
  const media = input.media()
  const parsed = readExchange(op.timeline, media)
  const { doc, warnings, files } = parsed
  const source = await relink(input, op, parsed, media)
  input.signal.throwIfAborted()
  const rate = frameRate(doc, input.cut.fps)
  const pi = doc.metadata?.PiCreation
  const base: Cut = {
    ...emptyCut(input.newId(), op.name ?? doc.name!),
    fps: Math.round(rate),
    width: pi?.width ?? input.cut.width,
    height: pi?.height ?? input.cut.height,
    ...(pi?.language && { language: pi.language }),
  }
  if (rate !== base.fps) warnings.add(`分数帧率已换算为 ${base.fps} 帧/秒，按时间对齐并就近取整。`)
  const { cut: plain, points, kept } = standard(parsed, base, source, input.newId)
  const original = restore(parsed, { ...base, chapters: plain.chapters }, source, media)
  if (original) {
    warnings.add('已核对 OTIO 轨道、剪辑点和标记，并恢复 PiCreation 扩展效果与片段联动。')
  } else {
    if (parsed.edit)
      warnings.add(
        `检测到外部修改或重新链接。以 OTIO 为准，保留 ${kept} 个匹配片段的画面设置；请复核其他特效、混音、变速曲线、样式和联动。`,
      )
    if (doc.tracks.children.some((row) => row.kind === 'Video'))
      warnings.add('画面与声音按 OTIO 分轨导入；视频原声只在有对应声音轨时播放。')
  }
  const result = cutSchema.safeParse(original ?? plain)
  if (!result.success) throw new KernelError('invalid', 'OTIO 的片段、轨道或标记超出当前剪辑支持的范围')
  const cut = result.data
  const frames = filmLength(playedCut(cut))
  if (!frames) throw new KernelError('invalid', 'OTIO 没有可播放的片段')
  return {
    versions: [cut],
    notices: [`导入为独立剪辑版本：${frames} 帧，${cut.fps} 帧/秒，${files.length} 份素材。`, ...warnings],
    points: [
      ...points,
      ...(cut.chapters ?? []).map((c) => ({ frame: c.start, end: c.start + c.frames, label: c.kind === 'chapter' ? '章节' : '标记' })),
    ],
  }
}
