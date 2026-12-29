import { z } from 'zod'
import { privateText } from '../shared/creationMedia'
import { exchangeEdit } from '../shared/exchange'
import { sourceStart, travel } from '../shared/retime'
import {
  audible,
  audioTracks,
  clipAt,
  endOf,
  filmLength,
  playedCut,
  shortBy,
  type Cut,
  type PlayedClip,
  type PlayedSound,
} from '../shared/timeline'
import { pathCutter } from '../withoutPaths'
import { hasGain } from './render'

type Item = PlayedClip | PlayedSound
type Audio = PlayedSound['track']
const cleanName = pathCutter([])
const labels: Record<Audio, string> = { dialogue: '对白', ambience: '环境', effects: '音效', music: '配乐' }
const originalSound = (item: PlayedClip) => item.source?.kind === 'video' && !item.retime?.freeze && hasGain(item)

/** An OTIO track is sequential. Within an overlay lane the last picture in the edit is on top, not the one starting last. */
function layers(items: Item[], picture: boolean) {
  const rows: Item[][] = []
  if (!picture) items.sort((a, b) => a.start - b.start)
  for (const item of items) {
    if (picture) {
      const below = rows.findLastIndex((row) => {
        const next = clipAt(row, item.start)
        return next && next.start < endOf(item)
      })
      const row = (rows[below + 1] ??= [])
      const next = clipAt(row, item.start)
      if (next) row.splice(row.indexOf(next), 0, item)
      else row.push(item)
    } else {
      const row = rows.find((row) => endOf(row.at(-1)!) <= item.start)
      if (row) row.push(item)
      else rows.push([item])
    }
  }
  return rows
}

/** Time effects change which source frames play, not the OTIO item's duration in the track. */
function timeEffects(item: Item) {
  const speed = travel(item, item.frames) / item.frames
  const scalar = item.retime?.reverse ? -speed : speed
  if (scalar === 1) return []
  const effect = scalar === 0 ? 'FreezeFrame' : 'LinearTimeWarp'
  return [{ OTIO_SCHEMA: `${effect}.1`, effect_name: effect, time_scalar: scalar }]
}

// Export only the allow-listed controls. Sources, item names, captions and chapter times live in OTIO
// itself. The local keys join a control to a visible item, never to a record in either project.
const fields = exchangeEdit.shape
const controls = z.object({
  ...fields,
  clips: z.array(z.object(fields.clips.element.shape)),
  overlays: z.array(z.object(fields.overlays.unwrap().element.shape)).optional(),
  sounds: z.array(z.object(fields.sounds.element.shape)),
  captions: z.array(z.object(fields.captions.element.shape)),
})

function presentation(input: Cut, played: ReturnType<typeof playedCut>) {
  const keys = new Map<string, string>()
  const key = (id: string) => {
    let value = keys.get(id)
    if (!value) keys.set(id, (value = `i${keys.size}`))
    return value
  }
  const local = <T extends { id: string; group?: string }>(item: T) => ({
    ...item,
    id: key(item.id),
    group: item.group && key(item.group),
  })
  const visible = new Set([...played.sounds.map((s) => s.id), ...played.captions.filter((c) => c.text.trim()).map((c) => c.id)])
  const place = (start: Cut['sounds'][number]['start']) => (typeof start === 'number' ? start : [key(start[0]), ...start.slice(1)])
  const edit = controls.parse({
    ...input,
    clips: input.clips.filter((item) => !item.excluded).map(local),
    overlays: input.overlays?.filter((item) => !item.excluded).map(local),
    sounds: input.sounds.filter((item) => visible.has(item.id)).map((item) => ({ ...local(item), start: place(item.start) })),
    captions: input.captions
      .filter((item) => visible.has(item.id))
      .map((item) => ({
        ...local(item),
        start: place(item.start),
        soundId: item.soundId && key(item.soundId),
      })),
    adjustments: input.adjustments?.map((item) => ({
      ...item,
      id: key(item.id),
      name: privateText.test(item.name) ? '调整图层' : item.name,
    })),
  })
  return { edit, key }
}

/** Native OTIO JSON; references are relative to timeline.otio in the extracted handoff. */
export function otio(input: Cut): object {
  const cut = playedCut(input)
  const { edit, key } = presentation(input, cut)
  const total = filmLength(cut)
  const time = (value: number) => ({ OTIO_SCHEMA: 'RationalTime.1', value, rate: cut.fps })
  const range = (start: number, frames: number) => ({ OTIO_SCHEMA: 'TimeRange.1', start_time: time(start), duration: time(frames) })
  const gap = (frames: number, name = '') => ({ OTIO_SCHEMA: 'Gap.1', name, source_range: range(0, frames) })
  const tracks: object[] = []
  const embedded: PlayedClip[] = []
  const add = (name: string, rows: Item[][], audio?: Audio) => {
    for (const [index, row] of rows.entries()) {
      const children: object[] = []
      let end = 0
      for (const item of row) {
        if (item.start > end) children.push(gap(item.start - end))
        end = endOf(item)
        const { source, frames } = item
        const label = cleanName('name' in item ? item.name : item.source.name)
        const metadata = audio && 'name' in item ? undefined : { PiCreation: { key: key(item.id) } }
        if (!source) {
          children.push({ ...gap(frames, label), metadata })
          continue
        }
        if (!audio && 'name' in item && originalSound(item)) embedded.push(item)
        children.push({
          OTIO_SCHEMA: 'Clip.2',
          name: label,
          metadata,
          enabled: !audio || hasGain(item),
          source_range: range(sourceStart(item), frames),
          effects: timeEffects(item),
          active_media_reference_key: 'DEFAULT_MEDIA',
          media_references: {
            DEFAULT_MEDIA: {
              OTIO_SCHEMA: 'ExternalReference.1',
              name: cleanName(source.name),
              target_url: `media/${source.asset}`,
              available_range: source.kind !== 'image' && source.duration ? range(0, source.duration * cut.fps) : null,
            },
          },
        })
      }
      if (end < total) children.push(gap(total - end))
      tracks.push({
        OTIO_SCHEMA: 'Track.1',
        name: index ? `${name} · ${index + 1}` : name,
        kind: audio ? 'Audio' : 'Video',
        enabled: !audio || audible(cut, audio),
        children,
      })
    }
  }
  add('V1 画面', [cut.clips])
  for (const [lane, items] of Map.groupBy(cut.overlays ?? [], (item) => item.lane)) add(`V${lane + 1} 叠加`, layers(items, true))
  add('原声', layers(embedded, false), 'dialogue')
  const sounds = Map.groupBy(cut.sounds, (sound) => sound.track)
  for (const [index, track] of audioTracks.entries()) {
    const lanes = Map.groupBy(sounds.get(track) ?? [], (sound) => sound.lane ?? 0)
    for (const [lane, items] of [...lanes].sort(([a], [b]) => a - b)) {
      add(`A${index + 1}${lane ? `.${lane}` : ''} ${labels[track]}`, layers(items, false), track)
    }
  }
  const markers: object[] = cut.captions
    .filter((cue) => cue.text.trim())
    .map((cue) => ({
      OTIO_SCHEMA: 'Marker.2',
      name: cue.text,
      marked_range: range(cue.start, cue.frames),
      color: cue.review ? 'RED' : cue.lane ? 'YELLOW' : 'CYAN',
      metadata: { PiCreation: { key: key(cue.id), kind: cue.lane ? 'title' : 'caption', lane: cue.lane ?? 0 } },
    }))
  for (const chapter of cut.chapters ?? []) {
    markers.push({
      OTIO_SCHEMA: 'Marker.2',
      name: cleanName(chapter.name),
      marked_range: range(chapter.start, chapter.frames),
      color: chapter.kind === 'chapter' ? 'GREEN' : 'ORANGE',
      metadata: { PiCreation: { kind: chapter.kind } },
    })
  }
  return {
    OTIO_SCHEMA: 'Timeline.1',
    name: cleanName(cut.name),
    global_start_time: time(0),
    metadata: { PiCreation: { width: cut.width, height: cut.height, language: cut.language && cleanName(cut.language), edit } },
    tracks: { OTIO_SCHEMA: 'Stack.1', name: 'tracks', children: tracks, markers },
  }
}

export function portability(input: Cut): string[] {
  const cut = playedCut(input)
  const lost = new Set<string>()
  const warnings = new Set<string>()
  for (const items of [cut.clips, cut.overlays ?? [], cut.sounds]) {
    for (const item of items) {
      if (item.group) lost.add('分组')
      if (item.spatial) lost.add('空间声音')
      if (item.keyframes?.length) lost.add('关键帧')
      if (item.master || (item.volume !== 1 && hasGain(item)) || ('track' in item && (item.fadeIn || item.fadeOut)))
        lost.add('混音与音量包络')
      if (item.retime?.curve) warnings.add('OTIO 将变速曲线换算为平均速度，保留素材区间与剪辑时长。')
      if (item.speed !== 1 || item.retime?.reverse || item.retime?.freeze || item.retime?.curve)
        warnings.add('部分软件会忽略 OTIO 时间效果，请复核变速、倒放、定格和音高。')
      if ('track' in item) continue
      if (!item.source) warnings.add('没有素材的镜头在 OTIO 中保留为等长空隙。')
      if (originalSound(item)) warnings.add('OTIO 按视频素材单列原声，未检测文件是否有声，请在导入后核对。')
      if (shortBy(item, cut.fps)) warnings.add('部分镜头比素材长，OTIO 保留镜头时长，超出部分的末帧停留需要重做。')
      if (item.transition !== 'cut' && item.transition !== 'match' && item.transitionFrames) lost.add('转场')
      if (item.grade) lost.add('调色')
      if (item.transform || item.panX || item.panY || (item.zoom ?? 1) !== 1) lost.add('画面变换')
      if (item.source?.width && item.source.height && item.source.width * cut.height !== item.source.height * cut.width)
        lost.add('画面适配')
      if (item.blend && item.blend !== 'normal') lost.add('混合模式')
      if (item.protected) lost.add('镜头保护')
      for (const effect of item.effects ?? []) {
        if (effect.disabled) continue
        lost.add('画面特效')
        if (effect.mask) lost.add('遮罩与跟踪')
        if (effect.type === 'key') lost.add('抠像')
        if (effect.type === 'lut') lost.add('LUT')
      }
    }
  }
  if (cut.adjustments?.some((layer) => !layer.disabled && layer.effects.some((effect) => !effect.disabled))) lost.add('调整图层')
  if (cut.captions.some((cue) => cue.group)) lost.add('分组')
  if (input.locked.length) lost.add('轨道锁定')
  if (input.sounds.some((sound) => typeof sound.start !== 'number') || input.captions.some((cue) => typeof cue.start !== 'number'))
    lost.add('片段联动')
  if (cut.captions.some((cue) => cue.text.trim()))
    warnings.add('OTIO 将字幕和标题写成带时长的标记。其他软件可能丢失文字样式、逐字时间和动画；对白字幕可另选 SRT。')
  if (cut.chapters?.length) warnings.add('章节和标记写入 OTIO 时间线标记，请确认接收软件会保留标记时长。')
  if (cut.muted.length || cut.solo.length) warnings.add('OTIO 保留静音轨的素材，部分软件可能忽略静音或独听状态。')
  if (lost.size)
    warnings.add(`标准 OTIO 不保留${[...lost].join('、')}。PiCreation 可从未改动的扩展数据恢复，请在其他软件中对照参考片核对。`)
  return [...warnings]
}
