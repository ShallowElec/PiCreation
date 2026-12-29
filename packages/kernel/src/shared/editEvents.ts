/** Programme-time evidence for a saved edit. No decoding, model access or retained pictures. */
import { privateText } from './creationMedia'
import type { Adjustment } from './effects'
import type { Episode } from './film'
import type { FilmRange } from './productionFields'
import { namesOf, says } from './shotWords'
import { animationFrames } from './textAnimation'
import { audible, clipAt, endOf, fadeFrames, filmLength, type PlayedClip, type PlayedCut } from './timeline'

export interface EditEvent extends FilmRange {
  id: string
  kind: 'shot' | 'cut' | 'transition' | 'motion' | 'caption' | 'dialogue' | 'sound' | 'overlay' | 'character' | 'marker'
  frame: number
  item: string
  label: string
  related: string[]
  /** Suggested evidence, including context just outside the event or a previous appearance. */
  frames: number[]
  animated?: boolean
  shotId?: string
  scene?: string
  expected?: string
  character?: string
}

const tracks = { dialogue: '对白', music: '配乐', ambience: '环境声', effects: '音效' }
const transitions = {
  cut: '硬切',
  fade: '淡黑',
  dissolve: '叠化',
  push: '推入',
  pull: '拉出',
  wipe: '划像',
  zoom: '变焦',
  blur: '模糊',
  flash: '闪白',
  match: '匹配剪辑',
}
const priorities = { marker: 0, motion: 1, overlay: 2, dialogue: 3, caption: 4, sound: 5 }
const ascending = (a: number, b: number) => a - b
const words = (raw = '') => {
  const text = raw.trim()
  return says(text) && !privateText.test(text) ? text.slice(0, 160) : ''
}

// Short handles for local lookups only. Neither absolute time nor free-form project text belongs in a handle.
function handle(kind: EditEvent['kind'], item: string, identity: string[]) {
  const key = JSON.stringify([item, ...identity])
  let a = 0,
    b = 0
  for (let i = 0; i < key.length; i++) {
    a = Math.imul(a, 31) + key.charCodeAt(i)
    b = Math.imul(b ^ key.charCodeAt(i), 16777619)
  }
  return `${kind}-${(a >>> 0).toString(36)}-${(b >>> 0).toString(36)}`
}

type Span = { id: string; start: number; frames: number }

function entrance(clip: PlayedClip, previous?: PlayedClip) {
  if (clip.transition === 'fade') return fadeFrames(clip, previous)
  if (clip.transition === 'cut' || clip.transition === 'match' || (!previous && !('lane' in clip))) return 0
  return Math.min(clip.transitionFrames, clip.frames)
}

export function editEvents(cut: PlayedCut, episode: Episode): EditEvent[] {
  const length = filmLength(cut)
  const events: EditEvent[] = []
  const ids = new Set<string>()
  const shots = new Map(episode.story.shots.map((shot) => [shot.id, shot]))
  const people = new Map<string, EditEvent>()
  function add(
    kind: EditEvent['kind'],
    span: Span,
    frame: number,
    label: string,
    samples: number[],
    related: string[] = [],
    identity: string[] = [],
  ) {
    const { id: item, start } = span
    const end = Math.min(length, endOf(span))
    const key = handle(kind, item, identity)
    let id = key
    for (let n = 2; ids.has(id); n++) id = `${key}-${n}`
    ids.add(id)
    const frames = new Set([frame])
    for (const n of samples) {
      if (frames.size === 12) break
      if (n >= 0 && n < length) frames.add(n)
    }
    const event: EditEvent = { id, kind, item, start, end, frame, label, related, frames: [...frames].sort(ascending) }
    events.push(event)
    return event
  }
  function under(span: Span) {
    const first = clipAt(cut.clips, span.start)
    const last = clipAt(cut.clips, Math.min(length, endOf(span)) - 1)
    return [...(first ? [first.id] : []), ...(last && last !== first ? [last.id] : [])]
  }
  function motion(item: PlayedClip | Adjustment, layer: string) {
    const { start } = item
    const last = Math.min(endOf(item), length) - 1
    const keys = new Set<number>()
    const mark = (local: number) => {
      if (start + local <= last) keys.add(start + local)
    }
    for (const effect of item.effects ?? []) if (!effect.disabled) for (const key of effect.mask?.keys ?? []) mark(key.frame)
    const clip = 'speed' in item ? item : undefined
    for (const key of clip?.keyframes ?? []) {
      if (key.x !== undefined || key.y !== undefined || key.scale !== undefined || key.rotation !== undefined || key.opacity !== undefined)
        mark(key.frame)
    }
    for (const key of clip?.retime?.curve ?? []) mark(key.frame)
    const speed =
      clip &&
      (clip.retime?.freeze ? '定格' : clip.retime?.reverse ? '倒放' : clip.retime?.curve ? '曲线变速' : clip.speed !== 1 ? '变速' : '')
    if (!keys.size && !speed) return
    const poses = [...keys].sort(ascending)
    const pivot = poses.find((n) => n > start && n < last) ?? poses[0] ?? start
    const frames = [start, last, ...poses.slice(-2), ...poses.slice(0, 8), pivot - 1, pivot + 1]
    add(
      'motion',
      item,
      pivot,
      speed || '运动关键帧',
      clip?.retime?.freeze && !keys.size ? [] : frames.filter((n) => n >= start && n <= last),
      layer === 'main' ? [] : under(item),
      [layer],
    )
  }

  let priorScene = ''
  for (const [index, clip] of cut.clips.entries()) {
    const previous = cut.clips[index - 1]
    const { start, shotId } = clip
    const last = endOf(clip) - 1
    const shot = shotId ? shots.get(shotId) : undefined
    const scene = words(shot?.scene)
    const duration = entrance(clip, previous)
    const clear = Math.min(last, start + duration)
    if (previous || duration) {
      const fade = clip.transition === 'fade' && previous ? duration : 0
      const from = start - (fade || (previous && !duration ? 1 : 0))
      const span = { id: clip.id, start: from, frames: start + Math.max(duration, 1) - from }
      const title = transitions[duration || clip.transition === 'match' ? clip.transition : 'cut']
      const label = scene && priorScene && scene !== priorScene ? `换场 · ${title}` : title
      const samples = [
        from - 1,
        from,
        start - Math.ceil(fade / 2),
        start - 2,
        start - 1,
        start + 1,
        start + 2,
        start + Math.floor(duration / 2),
        clear - 1,
        clear,
      ]
      const pair = previous ? [previous.id] : []
      const edge = add(
        duration ? 'transition' : 'cut',
        span,
        start,
        label,
        samples.filter((n) => n >= (previous?.start ?? start) && n <= last),
        pair,
        pair,
      )
      if (scene) edge.scene = scene
    }
    priorScene = scene
    const final = Math.max(clear, last - fadeFrames(cut.clips[index + 1], clip))
    const moving = clip.source?.kind === 'video' && !clip.retime?.freeze
    const view = add('shot', clip, clear, words(clip.name) || '主镜头', moving ? [final] : [])
    if (shotId) view.shotId = shotId
    if (scene) view.scene = scene
    if (shot) {
      const expected = [shot.size, shot.camera, shot.action, shot.sound].map(words).filter(Boolean).join(' · ')
      if (expected) view.expected = expected
      for (const name of namesOf(shot.people)) {
        const character = words(name.replace(/[（(][^（）()]*[）)]$/u, ''))
        if (!character) continue
        const key = character.normalize('NFKC').toLowerCase()
        const before = people.get(key)
        // A split within the same storyboard shot is not a new appearance.
        if (before && before.item !== clip.id && !(previous?.id === before.item && before.shotId === shot.id)) {
          const event = add('character', clip, clear, `角色再现 · ${character}`, [before.frame], [before.item], [key, before.item])
          event.character = character
          event.shotId = shot.id
          if (scene) event.scene = scene
        }
        people.set(key, view)
      }
    }
    motion(clip, 'main')
  }
  for (const layer of cut.overlays ?? []) {
    const last = endOf(layer) - 1
    const clear = Math.min(last, layer.start + entrance(layer))
    add('overlay', layer, clear, '叠加画面', [layer.start, last], under(layer))
    motion(layer, 'overlay')
  }
  for (const layer of cut.adjustments ?? []) {
    if (layer.start >= length || layer.disabled || !layer.effects.some((effect) => !effect.disabled)) continue
    add('overlay', layer, layer.start, '调整图层', [Math.min(length, endOf(layer)) - 1], under(layer), ['adjustment'])
    motion(layer, 'adjustment')
  }
  for (const chapter of cut.chapters ?? []) {
    if (chapter.start >= length) continue
    const label = chapter.kind === 'chapter' ? '章节' : '标记'
    add(
      'marker',
      chapter,
      chapter.start,
      [label, words(chapter.name)].filter(Boolean).join(' · '),
      [Math.min(length, endOf(chapter)) - 1],
      under(chapter),
    )
  }
  const linked = new Map<string, string[]>()
  if (!cut.muted.includes('captions'))
    for (const cue of cut.captions) {
      if (cue.frames < 1 || !cue.text.trim()) continue
      const { start, soundId } = cue
      const last = endOf(cue) - 1
      const animation = cue.animation?.type
      const fade = animation && animation !== 'highlight' && animation !== 'credits' ? animationFrames(cue, cut.fps) : 0
      const frame = animation === 'credits' ? start + Math.floor(cue.frames / 2) : start + fade
      const anchors = cue.positions?.map((key) => start + key.frame).filter((n) => n <= last) ?? []
      if (cue.timings?.length) {
        const firstWord = start + cue.timings[0]!.start
        const lastWord = start + cue.timings.at(-1)!.end - 1
        if (firstWord <= last) anchors.push(firstWord, Math.min(last, lastWord))
      }
      const related = under(cue)
      if (soundId) {
        related.unshift(soundId)
        const ids = linked.get(soundId) ?? []
        ids.push(cue.id)
        linked.set(soundId, ids)
      }
      const event = add('caption', cue, frame, cue.lane ? '标题' : '字幕', [start, last - fade, last, ...anchors], related)
      if (animation || (cue.positions?.length ?? 0) > 1) event.animated = true
    }
  for (const sound of cut.sounds) {
    if (!audible(cut, sound.track) || sound.master?.gain === 0) continue
    const gain = sound.keyframes?.filter((key) => key.volume !== undefined)
    if (gain?.length ? !gain.some((key) => key.volume) : !sound.volume) continue
    if (sound.master?.duck?.length && !sound.master.duck.some((key) => key.volume)) continue
    const { start, track } = sound
    const end = endOf(sound)
    const keys = [start + sound.fadeIn, end - sound.fadeOut]
    for (const group of [gain, sound.master?.duck, sound.spatial?.keys]) {
      for (const key of group ?? []) {
        if (keys.length >= 12 || start + key.frame >= end) break
        keys.push(start + key.frame)
      }
    }
    const frames = [start - 1, start + 1, end - 1, end, ...keys.filter((n) => n >= start && n < end)]
    if (track === 'dialogue') {
      const beat = Math.max(1, Math.round(cut.fps / 4))
      if (start + beat < end) frames.push(start + beat)
      frames.push(end + beat)
    }
    add(track === 'dialogue' ? 'dialogue' : 'sound', sound, start, tracks[track], frames, [
      ...(linked.get(sound.id) ?? []),
      ...under(sound),
    ])
  }
  return events.sort((a, b) => a.frame - b.frame || a.start - b.start)
}

/** Select distinct poses within the confirmed intersection. Keep the two clean sides of a cut and spend the remaining budget on events. */
export function eventSamples(
  events: readonly EditEvent[],
  clip: PlayedClip,
  range: FilmRange,
  limit: number,
  view: 'programme' | 'picture' = 'programme',
): number[] {
  const start = Math.max(clip.start, range.start)
  const end = Math.min(endOf(clip), range.end)
  if (start >= end || limit < 1) return []
  let first = start,
    last = end - 1
  let incoming = false,
    outgoing = false,
    planned = false
  let moving = clip.source?.kind === 'video' && !clip.retime?.freeze
  const candidates: { event: EditEvent; frame: number; priority: number; span: number }[] = []
  for (const event of events) {
    if (event.kind === 'cut' || event.kind === 'transition') {
      if (event.item === clip.id && event.frame > range.start) incoming = true
      if (event.related[0] === clip.id && event.frame < range.end) outgoing = true
      if (event.kind === 'transition') {
        // A handle pair needs the closest clean side. A third panel can show the progression of an all-blend selection.
        if (limit >= 3 && ((event.item === clip.id && event.end >= end) || (event.related[0] === clip.id && event.start <= start))) {
          moving = true
          planned = true
          candidates.push({ event, frame: Math.floor((start + end) / 2), priority: 1, span: end - start })
        } else {
          if (event.item === clip.id) first = Math.min(last, Math.max(first, event.end))
          if (event.related[0] === clip.id) last = Math.max(first, Math.min(last, event.start - 1))
        }
      }
      continue
    }
    if (event.start >= end || event.end <= start) continue
    if (event.kind === 'shot' || event.kind === 'character') {
      if (event.expected || event.scene || event.character) planned = true
      continue
    }
    planned = true
    if (event.kind === 'motion' && event.item === clip.id && clip.retime?.freeze && event.frames.length === 1) continue
    if (event.kind === 'motion' || event.kind === 'overlay') moving = true
    const priority = priorities[event.kind]
    const span = event.end - event.start
    if (event.frame >= start && event.frame < end) candidates.push({ event, frame: event.frame, priority, span })
    for (const frame of event.frames) {
      if (frame !== event.frame && frame >= start && frame < end && frame >= event.start && frame < event.end)
        candidates.push({ event, frame, priority: 6 + priority, span })
    }
  }
  candidates.sort((a, b) => a.priority - b.priority || a.span - b.span || a.frame - b.frame)
  const selected = new Set<number>()
  if (moving && limit > 1) {
    selected.add(first)
    selected.add(last)
  }
  // A still needs no extra handles, but later cues can change what is on screen.
  // A picture-only review omits the captions themselves, so the same still is enough for all its cues.
  if (!moving && view === 'picture') limit = 1
  const seen = moving || limit === 1 ? undefined : new Set<EditEvent>()
  for (const { event, frame } of candidates) {
    if (selected.size >= limit) break
    if (frame < first || frame > last || seen?.has(event)) continue
    selected.add(frame)
    if (!event.animated) seen?.add(event)
  }
  if (!selected.size) selected.add(outgoing && !incoming ? last : first)
  // Imported moving footage without an interior cue still needs a pose between the two handles.
  if (moving && !planned && !incoming && !outgoing && selected.size < limit && selected.size === 2)
    selected.add(Math.floor((first + last + 1) / 2))
  return [...selected].sort(ascending)
}
