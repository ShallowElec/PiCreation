import { equal } from '@picreation/core'
import type { CreationPoint, VoiceCue } from '../shared/filmCreation'
import { storyCut } from '../shared/creationStory'
import { voiceCues } from '../shared/creationVoice'
import { directionText, matchingFact, type DirectionEvidence } from '../shared/directionEvidence'
import type { DirectorCue, DirectorOp, DirectorStyle } from '../shared/director'
import { finishEdit } from '../shared/editCut'
import type { Entity, Episode } from '../shared/film'
import type { Finding } from '../shared/finish'
import { identity, setKey, type Keyframe } from '../shared/motion'
import type { ProductionResult } from '../shared/production'
import { because } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { namesOf, says } from '../shared/shotWords'
import { speakersIn } from '../shared/shotTable'
import { audible, clipAt, endOf, framesLeft, laidOut, playedCut, type Cut, type FilmClip, type PlayedClip } from '../shared/timeline'
import type { ProductionInput } from './productionInput'

type Beat = NonNullable<DirectorCue['beat']>
type Size = NonNullable<DirectorCue['size']>
type Edit = Extract<DirectorOp, { action: 'direct' | 'alternatives' }>
const styles = { balanced: '均衡', suspense: '悬疑', lyrical: '抒情', kinetic: '动感' }
const roles = { establish: '建立', action: '动作', reaction: '反应', insert: '插镜' }
const sizes = { wide: '远景', medium: '中景', close: '近景', detail: '特写' }
const stages = ['setup', 'conflict', 'climax', 'resolution'] as const
const stage: Record<Beat, { name: string; hint: string; signal: RegExp }> = {
  setup: {
    name: '铺垫',
    hint: '用建立镜头交代人物、环境和目标',
    signal: /铺垫|开场|序幕|起初|从前|初到|初见|初次|介绍|清晨|为了|寻找|\b(?:setup|opening|prologue|introduc\w*|arriv\w*|once upon)\b/iu,
  },
  conflict: {
    name: '冲突',
    hint: '交代目标遇到的阻力或代价',
    signal:
      /冲突|危机|危险|矛盾|争吵|争执|对峙|阻[止挡拦]|追[逐赶击]|逃[跑离亡]|失踪|遇袭|袭击|被困|拒绝|威胁|突然|救命|\b(?:conflict|danger|chase\w*|attack\w*|argu\w*|threat\w*|refus\w*|trapped|missing|suddenly)\b/iu,
  },
  climax: {
    name: '高潮',
    hint: '把决定性的选择、逆转或揭示落到具体动作上',
    signal:
      /高潮|决战|决斗|逆转|反转|真相大白|揭[晓露]|引爆|爆炸|摊牌|生死关头|最后一刻|\b(?:climax|showdown|reveal\w*|explosion|explod\w*|turning point|final battle)\b/iu,
  },
  resolution: {
    name: '收束',
    hint: '给结果与人物反应留一拍，或明确留下悬念',
    signal:
      /收束|结局|尾声|落幕|剧终|和解|释然|脱险|团[圆聚]|尘埃落定|重归平静|终于回家|平安归来|未完待续|\b(?:resolution|ending|epilogue|reconcil\w*|reunit\w*|safe at last|the end|to be continued)\b/iu,
  },
}
const feelings: [RegExp, string, number][] = [
  [/暴怒|愤怒|怒吼|愤慨|激动|狂喜|兴奋|爆发|\b(?:angry|rage|furious|excited)\b/iu, '激烈', 0.95],
  [
    /紧张|不安|焦虑|焦急|惊恐|恐惧|害怕|恐慌|惊慌|慌张|惊讶|急促|\b(?:tense|tension|fear\w*|anxious|panic\w*|terrified|shocked)\b/iu,
    '紧张',
    0.82,
  ],
  [/悲伤|悲痛|忧伤|难过|哭泣|哽咽|落泪|失落|伤心|\b(?:sad\w*|grief|crying|sorrow\w*)\b/iu, '悲伤', 0.22],
  [/欣喜|开心|喜悦|大笑|欢乐|\b(?:happy|joy\w*|laugh\w*)\b/iu, '喜悦', 0.68],
  [/平静|平和|安静|舒缓|温柔|低声|释然|沉默|\b(?:calm|quiet|softly|relief|silent|peaceful)\b/iu, '舒缓', 0.16],
]
const energy = { setup: 0.32, conflict: 0.67, climax: 0.95, resolution: 0.25 }
const publicWords = directionText(4000)
const visible = (value: string) => (publicWords.safeParse(value).success ? value : '（已隐藏非编辑文字）')

function sizeOf(text: string): Size | undefined {
  if (/大特写|细节|微距|\b(?:detail|macro|ecu|extreme close)\b/iu.test(text)) return 'detail'
  if (/特写|近景|\b(?:close|cu|closeup)\b/iu.test(text)) return 'close'
  if (/全景|远景|广角|\b(?:wide|long shot|ws)\b/iu.test(text)) return 'wide'
  if (/中景|半身|\b(?:medium|ms)\b/iu.test(text)) return 'medium'
}

interface Moment {
  clip: PlayedClip
  scene: string
  people: string[]
  beat?: Beat
  emotion: string
  intensity: number
  role?: DirectorCue['role']
  size?: Size
  requestedSize?: Size
  reason: string
  focus?: DirectorCue['focus']
  insert?: DirectorCue['insert']
  speaker?: string
  dialogue: boolean
  held: boolean
  observed: boolean
  manual: boolean
}

type Context = { cues?: DirectorCue[]; evidence?: DirectionEvidence; entities?: readonly Entity[] }

/** The cut can omit, split, repeat and reorder storyboard shots. Only live picture clocks locate evidence and dialogue. */
export function directorBeats(cut: Cut, episode: Episode, options: Context = {}): Moment[] {
  const { clips, sounds, captions } = playedCut(cut)
  const shots = new Map(episode.story.shots.map((s) => [s.id, s]))
  const pins = new Map(episode.shots.map((s) => [s.id, s.references]))
  const entities = new Map(options.entities?.map((e) => [e.id, e]))
  const cast = new Map(cut.cast?.map((entry) => [entry.speaker, entry.emotion]))
  const cues = new Map(options.cues?.map((cue) => [cue.id, cue]))
  const facts = new Map(options.evidence?.flatMap((fact) => (fact.item ? [[fact.item, fact] as const] : [])))
  const lines = voiceCues(cut, episode)
  const captioned = new Set(captions.filter((line) => !line.lane).map((line) => line.soundId))
  for (const sound of sounds) {
    if (sound.track === 'dialogue' && sound.transcript && !captioned.has(sound.id))
      lines.push({ id: sound.id, speaker: '', text: sound.transcript, start: sound.start, frames: sound.frames })
  }
  const spoken = new Map<string, VoiceCue[]>()
  for (const line of lines) {
    for (let at = line.start; at < endOf(line);) {
      const clip = clipAt(clips, at)
      if (!clip) break
      const here = spoken.get(clip.id) ?? []
      here.push(line)
      spoken.set(clip.id, here)
      at = endOf(clip)
    }
  }
  const moments: Moment[] = []
  for (const clip of clips) {
    const cue = cues.get(clip.id)
    const fact = facts.get(clip.id)
    if (fact && !matchingFact(fact, clip, cut.fps))
      throw new KernelError('conflict', '画面观察与本次剪辑的镜头、素材或时间不符，请重新观察')
    cues.delete(clip.id)
    facts.delete(clip.id)
    const shot = clip.shotId ? shots.get(clip.shotId) : undefined
    const dialogue = spoken.get(clip.id) ?? []
    const people = new Set(namesOf(shot?.people ?? ''))
    let scene = shot?.scene.trim() ?? ''
    if (!says(scene)) scene = ''
    for (const pin of shot ? (pins.get(shot.id) ?? []) : []) {
      const entity = entities.get(pin.entityId)
      if (!entity?.revisions.some((r) => r.id === pin.revisionId)) continue
      if (entity.kind === 'character') people.add(entity.name)
      if (entity.kind === 'place' && !scene) scene = entity.name
    }
    for (const { speaker } of dialogue) if (speaker) people.add(speaker)
    const previous = moments.at(-1)
    const speaker = dialogue.find((line) => line.speaker)?.speaker
    const entrance = !!scene && scene !== previous?.scene
    const anchor = shot?.anchor
    const excerpt = !anchor || episode.story.script.slice(anchor.start, anchor.end) === shot?.source ? shot?.source : undefined
    const action = [shot?.action, shot?.camera, clip.name !== shot?.source && clip.name].filter(Boolean).join(' ')
    const plot = [action, excerpt, ...dialogue.map((line) => line.text)].join('\n')
    const size = cue?.size ?? fact?.size ?? sizeOf(shot?.size || action)
    let role = cue?.role ?? fact?.role
    if (!role) {
      if (/插镜|插入镜头|空镜|细节|切至|\b(?:insert|cutaway|detail)\b/iu.test(action) || size === 'detail') role = 'insert'
      else if (
        /反应|愣住|回头|惊讶|点头|沉默|落泪|凝视|神情|表情|\b(?:react\w*|nod\w*|stares?|flinch\w*)\b/iu.test(action) ||
        (!entrance && previous?.role === 'action' && speaker && previous.speaker && previous.speaker !== speaker)
      )
        role = 'reaction'
      else if (entrance || size === 'wide') role = 'establish'
      else if (shot?.action || dialogue.length) role = 'action'
    }
    const beat =
      cue?.beat ??
      fact?.beat ??
      (['resolution', 'climax', 'conflict', 'setup'] as const).find((key) => stage[key].signal.test(plot)) ??
      (!previous && role === 'establish' ? 'setup' : undefined)
    const trigger = beat && stage[beat].signal.exec(plot)?.[0]
    const reason = cue?.beat ? '导演指定' : fact ? `画面观察 · ${fact.reason}` : trigger ? `文字线索「${trigger}」` : '场景建立镜头'
    const instruction =
      cue?.emotion ?? fact?.emotion ?? dialogue.find((line) => line.emotion)?.emotion ?? (speaker ? cast.get(speaker) : undefined)
    const feeling = feelings.find(([pattern]) => pattern.test(instruction || plot))
    const intensity =
      cue?.intensity ??
      (cue?.emotion ? feeling?.[2] : undefined) ??
      (fact && fact.energy / 100) ??
      feeling?.[2] ??
      (beat ? energy[beat] : 0.5)
    moments.push({
      clip,
      scene,
      people: [...people],
      beat,
      role,
      size,
      speaker,
      intensity,
      emotion: instruction || feeling?.[1] || '未标注',
      reason,
      requestedSize: cue?.size,
      focus: cue?.focus ?? fact?.focus,
      insert: cue?.insert,
      dialogue: !!dialogue.length,
      held: !!shot?.held,
      observed: !!fact,
      manual: !!cue,
    })
  }
  if (cues.size || facts.size) throw new KernelError('conflict', '导演提示中的镜头已移除或未参与播放，请重新选择')
  return moments
}

function lens(m: Moment, previous?: Moment): Size {
  if (m.requestedSize) return m.requestedSize
  if (m.role === 'insert') return 'detail'
  if (m.role === 'reaction' || m.beat === 'climax') return 'close'
  if (m.role === 'establish') return 'wide'
  if (m.size) return m.size
  return previous?.size === 'wide' || m.intensity > 0.7 ? 'close' : 'medium'
}

function shotLabel(m: Moment, previous?: Moment) {
  const role = m.role === 'reaction' && previous?.role === 'action' ? '动作接反应' : m.role && roles[m.role]
  const source = m.manual ? '指定' : m.observed ? '画面观察' : '文字推断'
  return [
    source,
    m.scene && visible(m.scene).slice(0, 36),
    m.speaker && `${visible(m.speaker).slice(0, 24)}对白`,
    m.beat && stage[m.beat].name,
    `${visible(m.emotion).slice(0, 24)} ${Math.round(m.intensity * 100)}%`,
    role,
    m.size ? sizes[m.size] : `建议${sizes[lens(m, previous)]}`,
    !m.clip.source && '缺画面',
    m.clip.protected && '已保护',
  ]
    .filter(Boolean)
    .join(' · ')
}

function analyze(input: ProductionInput, moments: Moment[], review: boolean): ProductionResult {
  const { episode, cut } = input
  const { script, shots } = episode.story
  const played = new Set(moments.map((m) => m.clip.shotId))
  const omitted = shots.filter((s) => !played.has(s.id))
  const scenes = new Set(moments.map((m) => m.scene).filter(Boolean))
  const people = new Set(moments.flatMap((m) => m.people))
  const observed = moments.filter((m) => m.observed).length
  const notices = [
    `全剧本 ${script.length} 字 · 分镜 ${shots.length} 个（未入剪辑 ${omitted.length}）· 按成片顺序 ${moments.length} 镜，${scenes.size} 个已标场景、${moments.filter((m) => m.dialogue).length} 镜有对白线索。`,
    `人物与说话人 ${people.size} 位${
      people.size
        ? `：${[...people]
            .slice(0, 12)
            .map((name) => visible(name).slice(0, 24))
            .join('、')}`
        : ''
    }。画面观察 ${observed} 镜，其余依据本地文字和导演提示；情绪强度为建议值，未听辨原声。`,
  ]
  const unplaced = speakersIn(script).filter((speaker) => !people.has(speaker))
  if (unplaced.length)
    notices.push(
      `剧本中有 ${unplaced.length} 位说话人未在剪辑标注中找到：${unplaced.slice(0, 12).map(visible).join('、')}。请核对删节或角色别名。`,
    )
  const changed = shots.filter((s) => s.anchor && script.slice(s.anchor.start, s.anchor.end) !== s.source)
  if (changed.length) notices.push(`${changed.length} 个分镜的剧本原文已变化，未将旧选段作为叙事依据。`)
  if (cut.direction) notices.push(`导演说明：${visible(cut.direction)}`)
  if (cut.memory?.length) notices.push(`本版记忆：${cut.memory.map((entry) => visible(entry.key)).join('、')}。可在导演记忆中查看原文。`)
  const points: CreationPoint[] = moments.map((m, i) => ({
    frame: m.clip.start,
    end: endOf(m.clip),
    item: m.clip.id,
    label: shotLabel(m, moments[i - 1]),
  }))
  const findings = new Map<string, Finding>()
  const gap = (m: Moment | undefined, text: string, code: 'story' | 'direction') => {
    if (!m) return
    const { id: item, start: frame } = m.clip
    points.push({ frame, item, label: text })
    if (!review) return
    // addFindings identifies a review by code, item and frame, so combine gaps at the same edit.
    const key = `${code}:${item}`
    const prior = findings.get(key)
    if (prior) prior.text += `\n${text}`
    else findings.set(key, { code, frame, item, text })
  }
  let last = -1
  for (const beat of stages) {
    const { name, signal, hint } = stage[beat]
    const index = moments.findIndex((m, i) => i > last && m.beat === beat && m.clip.source)
    if (index >= 0) {
      last = index
      const m = moments[index]!
      notices.push(`${name} · 第 ${m.clip.start} 帧 · ${m.reason}${m.scene ? ` · ${visible(m.scene).slice(0, 36)}` : ''}`)
      continue
    }
    const present = moments.find((m) => m.beat === beat)
    const missing = omitted.find((s) =>
      signal.test([s.action, s.anchor && script.slice(s.anchor.start, s.anchor.end) !== s.source ? '' : s.source, s.sound].join(' ')),
    )
    const reason = present
      ? present.clip.source
        ? '出现在前一节点之前，若非倒叙请核对顺序'
        : '分镜在时间线上但缺少画面'
      : missing
        ? `线索在未入剪辑的分镜${missing.number ? `「${visible(missing.number).slice(0, 20)}」` : ''}中`
        : signal.test(script)
          ? '剧本有线索，但成片未找到对应镜头'
          : '剧本与成片都未找到明确线索'
    const text = `${name}缺口 · ${reason}；${hint}。`
    notices.push(text)
    gap(present ?? (beat === 'resolution' ? moments.at(-1) : (moments[last + 1] ?? moments.at(-1))), text, 'story')
  }
  for (const [i, m] of moments.entries()) {
    const prev = moments[i - 1]
    if (prev && m.scene && prev.scene && prev.scene !== m.scene && m.size && m.size !== 'wide' && m.role !== 'establish')
      gap(m, '转场直接进入近处，若空间关系不明可先交代全景。', 'direction')
    if (m.size && prev?.size === m.size && moments[i - 2]?.size === m.size && moments[i - 3]?.size !== m.size)
      gap(m, `连续三个${sizes[m.size]}，可用远近对照或插镜突出信息。`, 'direction')
    if (prev?.role === 'action' && m.role === 'action' && prev.scene === m.scene && prev.intensity > 0.7)
      gap(m, '连续动作后没有反应拍，可给对手或后果一个近景。', 'direction')
  }
  return { notices, points: points.sort((a, b) => a.frame - b.frame), ...(findings.size && { findings: [...findings.values()] }) }
}

function durationWeight(m: Moment, style: DirectorStyle) {
  const bias = style === 'lyrical' ? 0.13 : style === 'kinetic' ? -0.15 : 0
  const hold = m.role === 'reaction' ? 0.14 : m.role === 'establish' ? 0.08 : m.role === 'insert' ? -0.12 : 0
  const tension = style === 'suspense' ? (m.beat === 'conflict' ? 0.22 : m.beat === 'climax' ? -0.14 : 0.05) : 0
  return m.clip.frames * (1 + bias + hold + tension + (0.5 - m.intensity) * (style === 'lyrical' ? 0.28 : 0.56))
}

/** Trade frames inside each free run; never reach into the next anchor to pay for an earlier hold. */
function timings(cut: Cut, moments: Moment[], style: DirectorStyle) {
  const playing = playedCut(cut)
  const fixed = new Set<string>()
  for (const items of [cut.sounds, cut.captions]) for (const item of items) if (typeof item.start !== 'number') fixed.add(item.start[0])
  let covered = 0
  const mark = (frame: number) => {
    const clip = clipAt(playing.clips, frame)
    if (clip) fixed.add(clip.id)
  }
  for (const items of [playing.captions, playing.sounds, playing.overlays ?? [], cut.adjustments ?? [], cut.chapters ?? []]) {
    for (const item of items) {
      covered = Math.max(covered, endOf(item))
      if ('track' in item && item.track === 'music') continue
      mark(item.start)
      if (!('kind' in item && item.kind === 'marker')) mark(endOf(item) - 1)
    }
  }
  const lengths = new Map<string, number>()
  const run: { clip: FilmClip; min: number; max: number; weight: number }[] = []
  const flush = (anchored: boolean) => {
    if (!run.length) return
    let total = 0,
      min = 0,
      max = 0,
      weight = 0
    for (const item of run) {
      total += item.clip.frames
      min += item.min
      max += item.max
      weight += item.weight
    }
    const tail = endOf(moments.at(-1)!.clip)
    const spare = Math.max(0, 10_000_000 - tail)
    let left =
      anchored || covered >= tail ? total : Math.min(max, total + spare, Math.max(min, total - (tail - covered), Math.round(weight)))
    for (const item of run) {
      min -= item.min
      max -= item.max
      const ideal = Math.round((left * item.weight) / weight)
      const frames = Math.min(item.max, left - min, Math.max(item.min, left - max, ideal))
      if (frames !== item.clip.frames) lengths.set(item.clip.id, frames)
      left -= frames
      weight -= item.weight
    }
    run.length = 0
  }
  let i = 0
  for (const clip of cut.clips) {
    if (clip.excluded) {
      if (clip.protected || clip.group || fixed.has(clip.id)) flush(true)
      continue
    }
    const m = moments[i++]!
    const source = clip.source
    if (
      m.held ||
      fixed.has(clip.id) ||
      clip.protected ||
      clip.group ||
      clip.template ||
      !source ||
      source.kind === 'audio' ||
      clip.transition !== 'cut' ||
      moments[i]?.clip.transitionFrames ||
      clip.retime ||
      clip.keyframes?.length ||
      clip.master?.duck?.length ||
      clip.effects?.some((effect) => effect.mask?.keys?.length) ||
      clip.spatial?.keys?.length
    ) {
      flush(true)
      continue
    }
    const available = source.kind === 'video' && source.duration === undefined ? clip.frames : framesLeft(clip, cut.fps)
    if (available < clip.frames) {
      flush(true)
      continue
    }
    const min = Math.min(
      clip.frames,
      Math.max(m.dialogue ? clip.frames : Math.ceil(clip.frames * 0.65), Math.ceil(cut.fps / 2), m.insert?.frames ?? 0),
    )
    const max = Math.min(10_000_000, available, Math.floor(clip.frames * 1.35))
    run.push({ clip, min, max, weight: durationWeight(m, style) })
  }
  flush(false)
  return lengths
}

function cameraMove(clip: FilmClip, m: Moment, previous: Moment | undefined, style: DirectorStyle): FilmClip {
  if (
    !clip.source ||
    clip.source.kind === 'audio' ||
    clip.frames < 2 ||
    clip.protected ||
    clip.template ||
    clip.group ||
    clip.keyframes?.some((key) => key.scale !== undefined || key.x !== undefined || key.y !== undefined || key.rotation !== undefined)
  )
    return clip
  const size = lens(m, previous)
  const base = clip.transform ?? identity
  const strength = { balanced: 1, suspense: 1.2, lyrical: 0.65, kinetic: 1.45 }[style]
  const move = { wide: 0.05, medium: 0.08, close: 0.18, detail: 0.36 }[size]
  const scale = Math.min(8, base.scale * (1 + move * strength * (0.8 + 0.4 * m.intensity)))
  if (scale === base.scale) return clip
  const far = { scale: base.scale, x: base.x, y: base.y }
  const keep = (origin: number, focus = 0.5) => Math.min(2, Math.max(-2, origin + (0.5 - focus) * (scale - base.scale)))
  const near = { scale, x: keep(base.x, m.focus?.x), y: keep(base.y, m.focus?.y) }
  const pull = size === 'wide' || (size === 'medium' && m.role === 'action')
  const fraction = m.role === 'reaction' ? 0.45 : m.role === 'insert' ? 0.25 : style === 'kinetic' ? 0.4 : 1
  const last = Math.ceil((clip.frames - 1) * fraction)
  const keys = setKey(clip.keyframes, 0, pull ? near : far, style === 'kinetic' ? 'out' : 'smooth')
  return { ...clip, keyframes: setKey(keys, last, pull ? far : near) }
}

/** The bed's own gain remains the ceiling. Keep manual automation, source offsets, master ducking and fades intact. */
function score(cut: Cut, byClip: Map<string, Moment>, style: DirectorStyle) {
  const { clips, sounds } = laidOut(cut)
  const playing = [...clips.values()].filter((clip) => !clip.excluded)
  return cut.sounds.map((sound) => {
    if (
      sound.track !== 'music' ||
      !sound.source ||
      sound.template ||
      sound.group ||
      !sound.volume ||
      sound.master?.gain === 0 ||
      sound.keyframes?.length
    )
      return sound
    const laid = sounds.get(sound.id)
    if (!laid?.played) return sound
    const keys: Keyframe[] = []
    const push = (at: number, volume: number) => {
      const frame = at - laid.start
      if (keys.at(-1)?.frame !== frame) keys.push({ frame, volume })
    }
    const until = endOf(laid.played)
    for (let at = laid.played.start; at < until;) {
      const clip = clipAt(playing, at)
      if (!clip) {
        if (keys.length) push(at, sound.volume)
        break
      }
      const m = byClip.get(clip.id)!
      const crest =
        style === 'suspense' ? (m.beat === 'climax' ? 0.15 : -0.13) : style === 'lyrical' ? -0.08 : style === 'kinetic' ? 0.08 : 0
      const level = clip.protected ? 1 : Math.min(1, (0.42 + 0.48 * m.intensity + crest) * (m.dialogue ? 0.62 : 1))
      const end = Math.min(until, endOf(clip))
      const ramp = clip.protected ? 0 : Math.min(Math.floor((end - at - 1) / 2), Math.round(cut.fps * 0.2))
      push(at + ramp, level * sound.volume)
      push(end - 1 - ramp, level * sound.volume)
      at = end
    }
    return keys.some((key) => key.volume !== sound.volume) ? { ...sound, keyframes: keys } : sound
  })
}

async function insertShots(input: ProductionInput, cut: Cut, byClip: Map<string, Moment>) {
  const placements = playedCut(cut).clips.flatMap((clip) => {
    const insert = byClip.get(clip.id)?.insert
    if (!insert) return []
    if (clip.template || clip.group || clip.protected) throw new KernelError('refused', '不能在模板、编组或受保护镜头上加插镜')
    const frames = insert.frames ?? Math.max(1, Math.min(Math.round(cut.fps * 0.8), Math.floor(clip.frames / 2)))
    if (frames > clip.frames) throw new KernelError('invalid', '插镜时长超过目标镜头，请缩短插镜')
    return [{ ref: insert.ref, inFrame: insert.inFrame, frames, start: clip.start + Math.floor((clip.frames - frames) / 2) }]
  })
  const media = input.media()
  const refs = new Set(placements.map((p) => p.ref))
  for (const entry of media) {
    if (!refs.has(entry.ref)) continue
    input.signal.throwIfAborted()
    if (!(await input.resolve(entry.source.asset))) throw new KernelError('not-found', '找不到所选插镜的项目素材，请重新选择')
    refs.delete(entry.ref)
  }
  if (refs.size) throw new KernelError('not-found', '插镜必须来自本项目的素材库')
  input.signal.throwIfAborted()
  try {
    return storyCut(cut, input.episode, media, { type: 'broll', placements }, input.newId)
  } catch (error) {
    if (error instanceof Error && error.constructor === Error) throw because('无法添加插镜', error, 'invalid')
    throw error
  }
}

async function direct(input: ProductionInput, moments: Moment[], op: Edit, style: DirectorStyle, note?: string): Promise<ProductionResult> {
  const { cut } = input
  const notices: string[] = []
  const points: CreationPoint[] = []
  const picture = !cut.locked.includes('picture')
  const music = !cut.locked.includes('music') && audible(cut, 'music')
  const inserts = moments.some((m) => m.insert)
  if (inserts && (!picture || !op.camera)) throw new KernelError('refused', '请开启镜头语言并解除画面轨锁定后再加插镜')
  if (!picture && (op.timing || op.camera)) notices.push('画面轨已锁定，保留原时长与构图。')
  const byClip = new Map(moments.map((m) => [m.clip.id, m]))
  const lengths = op.timing && picture ? timings(cut, moments, style) : new Map<string, number>()
  let moves = 0
  let i = 0
  const clips = cut.clips.map((clip) => {
    if (clip.excluded) return clip
    const m = moments[i++]!
    const timed = lengths.has(clip.id) ? { ...clip, frames: lengths.get(clip.id)! } : clip
    const previous = moments[i - 2]
    const following = moments[i]?.clip
    const protectedTransition =
      (previous?.clip.protected && clip.transition !== 'cut') || (following?.protected && following.transition !== 'cut')
    const next = op.camera && picture && !protectedTransition ? cameraMove(timed, m, previous, style) : timed
    if (next !== timed) moves++
    if (next !== clip || op.music) {
      const action = next !== timed ? `${sizes[lens(m, moments[i - 2])]}构图` : ''
      const time = timed !== clip ? `${clip.frames} → ${next.frames} 帧` : ''
      points.push({
        frame: m.clip.start,
        end: endOf(m.clip),
        item: clip.id,
        label: [shotLabel(m, moments[i - 2]), time, action].filter(Boolean).join(' · '),
      })
    }
    return next
  })
  let next = { ...cut, clips }
  if (op.music && music) next.sounds = score(next, byClip, style)
  const beds = next.sounds.filter((sound, index) => sound !== cut.sounds[index]).length
  if (op.music && !beds)
    notices.push(music ? '未找到可调整的配乐；保留原有关键帧、编组、模板和静音。' : '配乐轨已锁定或未启用，保留原混音。')
  if (inserts) {
    const result = await insertShots(input, next, byClip)
    next = result.cut!
    notices.push(...result.notices)
    points.push(...result.points)
  }
  if (!lengths.size && !moves && !beds && !inserts)
    return { points, notices: [...notices, '没有可安全调整的片段，请检查镜头保护、素材余量、关联片段与关键帧。'] }
  notices.unshift(
    `${styles[style]} · 调整 ${lengths.size} 镜时长、${moves} 镜构图、${beds} 段配乐音量。变焦仅使用原画面，应用前请核对主体位置。`,
  )
  if (lengths.size && moments.some(({ clip }) => lengths.has(clip.id) && clip.source?.kind === 'video' && clip.volume))
    notices.push('视频原声可能含未标注对白，请试听调整后的剪点。')
  const oldNote = cut.direction?.replace(/^导演风格：(均衡|悬疑|抒情|动感)(?:\n|$)/u, '')
  if (note && note !== oldNote) notices.push(`${oldNote ? '将替换原导演说明' : '导演说明'}：${visible(note)}`)
  next.direction = [`导演风格：${styles[style]}`, note ?? oldNote].filter(Boolean).join('\n')
  if (next.direction.length > 4000) throw new KernelError('invalid', '原导演说明过长，请提供精简后的说明再应用')
  return { points, notices, cut: finishEdit(cut, next) }
}

function memory(
  input: ProductionInput,
  op: Extract<DirectorOp, { action: 'remember' | 'forget' | 'recall' | 'inherit' }>,
): ProductionResult {
  const { cut, episode } = input
  const entries = new Map(cut.memory?.map(({ key, value }) => [key, value]))
  const notices: string[] = []
  if (op.action === 'forget') {
    const previous = entries.get(op.key)
    if (!previous) throw new KernelError('not-found', '本剪辑没有这条记忆')
    entries.delete(op.key)
    notices.push(`移除「${visible(op.key)}」：${visible(previous)}`)
  } else {
    let added
    if (op.action === 'remember') added = op.entries
    else {
      const from = !op.episodeId || op.episodeId === episode.id ? episode : input.film.episodes.find((item) => item.id === op.episodeId)
      if (!from) throw new KernelError('not-found', '找不到所选剧集')
      const id = op.cutId ?? (from === episode ? cut.id : from.activeCut)
      const source = from === episode && id === cut.id ? cut : from.cuts.find((item) => item.id === id)
      if (!source) throw new KernelError('not-found', '所选剧集没有这个剪辑版本')
      if (op.action === 'recall')
        return {
          points: [],
          notices: [
            `${visible(from.name)} · ${visible(source.name)} · ${source.memory?.length ?? 0} 条记忆`,
            ...(source.direction ? [visible(source.direction)] : []),
            ...(source.memory ?? []).map(({ key, value }) => `${visible(key)}：${visible(value)}`),
          ],
        }
      const keys = op.keys && new Set(op.keys)
      added = (source.memory ?? []).filter(({ key }) => !keys || keys.has(key))
      if (!added.length || (keys && added.length !== keys.size)) throw new KernelError('not-found', '来源剪辑缺少所选记忆，请重新查看')
    }
    for (const { key, value } of added) {
      const previous = entries.get(key)
      if (previous === value) continue
      if (previous && !op.replace) throw new KernelError('conflict', `已有同名记忆「${visible(key)}」，请明确是否替换`)
      notices.push(
        previous ? `替换「${visible(key)}」：${visible(previous)} → ${visible(value)}` : `新增「${visible(key)}」：${visible(value)}`,
      )
      entries.set(key, value)
    }
  }
  if (entries.size > 128) throw new KernelError('invalid', '每版最多保留 128 条记忆，请先移除不需要的条目')
  const next = [...entries].map(([key, value]) => ({ key, value }))
  if (!notices.length) return { points: [], notices: ['所选记忆与本版相同，未改动。'] }
  return { cut: { ...cut, memory: next }, points: [], notices: [`仅更新本剪辑的创作记忆，应用后共 ${next.length} 条。`, ...notices] }
}

export async function director(input: ProductionInput, op: DirectorOp): Promise<ProductionResult> {
  input.signal.throwIfAborted()
  if (op.action !== 'analyze' && op.action !== 'direct' && op.action !== 'alternatives') return memory(input, op)
  const moments = directorBeats(input.cut, input.episode, { ...op, entities: input.entities ?? input.film.entities })
  if (op.action === 'analyze') return analyze(input, moments, !!op.review)
  if (!moments.length) throw new KernelError('invalid', '请先为本集添加参与播放的主画面镜头')
  if (!op.timing && !op.camera && !op.music) throw new KernelError('invalid', '请至少选择一项导演调整')
  if (op.action === 'direct') return direct(input, moments, op, op.style, op.note)
  const ids = new Set(input.episode.cuts.map((cut) => cut.id))
  const names = new Set(input.episode.cuts.map((cut) => cut.name))
  const versions: Cut[] = []
  const notices: string[] = []
  const points: CreationPoint[] = []
  for (const { name, style, note } of op.variants) {
    input.signal.throwIfAborted()
    if (names.has(name)) throw new KernelError('conflict', `已有剪辑「${visible(name)}」，请选择其他版本名称`)
    const result = await direct(input, moments, op, style, note)
    const next = result.cut
    if (!next || versions.some((version) => equal(version.clips, next.clips) && equal(version.sounds, next.sounds)))
      throw new KernelError('refused', `「${visible(name)}」不能形成不同的剪辑，请检查锁定、镜头保护、已有关键帧或素材余量`)
    const id = input.newId()
    if (!id || ids.has(id) || id.length > 256) throw new KernelError('conflict', '版本编号冲突，请重新生成')
    ids.add(id)
    names.add(name)
    versions.push({ ...next, id, name })
    notices.push(`另存「${visible(name)}」：${result.notices.join(' ')}`)
    for (const point of result.points) points.push({ ...point, label: `${visible(name)} · ${point.label}` })
  }
  return { versions, notices, points }
}
