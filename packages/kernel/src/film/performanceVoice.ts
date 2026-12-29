import { equal } from '@picreation/core'
import type { ModelChoice } from '@picreation/plugin-api'
import { dirname, join } from 'node:path'
import type { VoiceCue } from '../shared/filmCreation'
import { voiceCues } from '../shared/creationVoice'
import { activeCut } from '../shared/film'
import { captionDuration } from '../shared/filmClocks'
import { speechModels } from '../shared/image'
import { voiceRoleProblem, voiceValues, type PerformanceVoiceOp } from '../shared/performanceVoice'
import type { ProductionResult } from '../shared/production'
import type { VoiceRole } from '../shared/productionFields'
import { KernelError } from '../shared/rpc'
import { audible, endOf, laidOut, type SoundClip } from '../shared/timeline'
import type { ProductionInput } from './productionInput'
import { probe } from './render'
import { soundFile } from './workingSound'

/** Kokoro prefixes its presets with language and gender. Avoid casting an English voice for a Chinese script. */
function poolFor(presets: string[], text: string) {
  const language = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text) ? 'j' : /\p{Script=Han}/u.test(text) ? 'z' : 'ab'
  const matching = presets.filter((id) => /^[a-z][fm]_/.test(id) && language.includes(id[0]!))
  return matching.length ? matching : presets
}

/** Resolve auto to a concrete preset once, before saving or preparing cards. Index all cues, not only this batch. */
export function castVoices(
  model: ModelChoice,
  cues: VoiceCue[],
  lines: { speaker: string; text?: string; voice?: string }[],
  previous: VoiceRole[] = [],
) {
  const field = model.fields?.find((f) => f.id === 'voice')?.field
  const presets = field?.type === 'choice' ? field.options.map((o) => o.value).filter((v) => v !== 'auto') : []
  const roles = new Map<string, string>()
  for (const { speaker, voice } of lines) {
    if (!voice || voice === 'auto') continue
    const preset = presets.find((p) => p.toLowerCase() === voice.toLowerCase()) ?? voice
    if (roles.has(speaker) && roles.get(speaker) !== preset) throw new KernelError('invalid', `请为「${speaker}」选择同一个音色`)
    roles.set(speaker, preset)
  }
  const used = new Set(roles.values())
  for (const role of previous) {
    if (role.model !== model.id || role.voice === 'auto') continue
    if (!roles.has(role.speaker)) roles.set(role.speaker, role.voice)
    used.add(role.voice)
  }
  const order = new Map<string, { index: number; text: string }>()
  for (const { speaker, text } of cues) if (!order.has(speaker)) order.set(speaker, { index: order.size, text })
  for (const { speaker, text } of lines) {
    if (roles.has(speaker)) continue
    const cue = order.get(speaker) ?? { index: order.size, text: speaker }
    order.set(speaker, cue)
    const pool = poolFor(presets, text ?? cue.text)
    const index = cue.index % (pool.length || 1)
    let selected = pool[index] ?? 'auto'
    for (let i = 1; i < pool.length && used.has(selected); i++) selected = pool[(index + i) % pool.length]!
    used.add(selected)
    roles.set(speaker, selected)
  }
  return roles
}

function casting(input: ProductionInput, op: Exclude<PerformanceVoiceOp, { action: 'phrase' }>): ProductionResult {
  const { cut, episode, film, backend } = input
  const current = new Map(cut.cast?.map((role) => [role.speaker, role]))
  if (op.action === 'remove') {
    if (!current.delete(op.speaker)) throw new KernelError('not-found', '该角色没有配音设定')
    const { cast: _cast, ...rest } = cut
    return {
      cut: current.size ? { ...rest, cast: [...current.values()] } : rest,
      notices: [`已移除「${op.speaker}」的配音设定，现有录音不变。`],
      points: [],
    }
  }
  const notices = new Set<string>()
  let roles: VoiceRole[]
  if (op.action === 'inherit') {
    const source = film.episodes.find((item) => item.id === op.episodeId)
    if (!source || source.id === episode.id) throw new KernelError('invalid', '请选择另一集的配音设定')
    const from = op.cutId ? source.cuts.find((item) => item.id === op.cutId) : activeCut(source)
    if (!from?.cast?.length) throw new KernelError('not-found', '所选来源剪辑不存在或尚无配音设定')
    roles = from.cast.filter((role) => op.overwrite || !current.has(role.speaker))
    if (roles.length < from.cast.length) notices.add(`已保留本集 ${from.cast.length - roles.length} 个同名角色的设定。`)
  } else roles = op.roles
  const models = backend ? speechModels(backend) : []
  const cues = voiceCues(cut, episode)
  const changed = new Set<string>()
  for (const [id, rows] of Map.groupBy(roles, (role) => role.model)) {
    const model = models.find((item) => item.id === id)
    if (!model) throw new KernelError('unavailable', `「${rows[0]!.speaker}」的配音模型在所选位置不可用，请先检查引擎与模型。`)
    const voices = op.action === 'cast' && castVoices(model, cues, rows, cut.cast)
    for (const row of rows) {
      const role = voices ? { ...row, voice: voices.get(row.speaker)! } : row
      const values = voiceValues(role, model)
      const problem = voiceRoleProblem(role, model, values)
      if (problem) throw new KernelError('invalid', `「${role.speaker}」的配音参数无效：${problem}`)
      if (equal(role, current.get(role.speaker))) continue
      changed.add(role.speaker)
      current.set(role.speaker, role)
      if (role.voice === 'auto') notices.add('模型使用默认音色，不能保证不同台词音色一致。')
      if (role.emotion && !values.emotion) notices.add('模型不支持情绪控制，表演提示仅保留在候选卡名称中。')
      if (role.speed && role.speed !== 1 && !values.speed) notices.add('模型不支持语速，配音放入时间线时按播放倍率调整。')
      if (role.pauseMs && !values.pauseMs) notices.add('停顿和气声需在放入录音后选择断句位置处理。')
    }
  }
  if (!changed.size) return { notices: [...notices, '配音设定没有变化。'], points: [] }
  if (current.size > 256) throw new KernelError('invalid', '每个剪辑最多保存 256 个角色的配音设定')
  notices.add(`已为 ${changed.size} 个角色设置配音，未生成或更改录音。`)
  const points = cues
    .filter((cue) => changed.has(cue.speaker))
    .map((cue) => ({
      frame: cue.start,
      end: endOf(cue),
      label: `${cue.speaker} · ${current.get(cue.speaker)!.voice}`,
    }))
  return { cut: { ...cut, cast: [...current.values()] }, notices: [...notices], points }
}

type Phrase = Extract<PerformanceVoiceOp, { action: 'phrase' }>
const rate = 48_000

/** Independent WAV seeks keep concat from buffering the whole first half. Pad the tempo filter's lookahead even for very short syllables. */
async function renderPause(input: ProductionInput, op: Phrase, total: number, split: number, gap: number) {
  const { path } = await soundFile(input, op.id)
  input.progress(0.4)
  const { signal } = input
  const runtime = await input.runtime()
  const out = join(dirname(path), 'phrased.wav')
  const tempo = total / (total - gap)
  const before = Math.round(split / tempo)
  const after = total - gap - before
  const part = (edge: 'in' | 'out', length: number, target: number) => {
    const fade = Math.min(192, target)
    const envelope = edge === 'in' ? `afade=t=in:ns=${fade}` : `afade=t=out:ss=${target - fade}:ns=${fade}`
    return `atrim=end_sample=${length},asetpts=N/SR/TB,apad=pad_len=4800,atempo=${tempo},apad=whole_len=${target},atrim=end_sample=${target},${envelope}`
  }
  const args = ['-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file', '-i', path]
  const filters: string[] = []
  if (split) {
    args.push('-ss', String(split / rate), '-protocol_whitelist', 'file', '-i', path)
    filters.push(`[0:a]${part('out', split, before)}[left]`)
  }
  filters.push(`[${split ? 1 : 0}:a]${part('in', total - split, after)}[right]`)
  if (op.breath) {
    // A short, band-limited noise envelope, not a recording or a voice clone.
    const length = Math.min(gap, Math.round(0.42 * rate))
    const attack = Math.round(length * 0.6)
    filters.push(
      `anoisesrc=r=${rate}:seed=37:a=${0.16 * op.breath},atrim=end_sample=${length},highpass=f=380,lowpass=f=4100,afade=t=in:ns=${attack},afade=t=out:ss=${attack}:ns=${length - attack},aformat=channel_layouts=stereo,apad=whole_len=${gap}[pause]`,
    )
  } else filters.push(`anullsrc=r=${rate}:cl=stereo,atrim=end_sample=${gap}[pause]`)
  filters.push(`${split ? '[left]' : ''}[pause][right]concat=n=${split ? 3 : 2}:v=0:a=1[voice]`)
  await input.room(total * 4 + 256)
  signal.throwIfAborted()
  const result = await runtime.process.run({
    name: 'FFmpeg',
    command: runtime.ffmpeg,
    signal,
    log: { skip: true },
    args: [
      ...args,
      '-filter_complex_threads',
      '1',
      '-filter_complex',
      filters.join(';'),
      '-map',
      '[voice]',
      '-ar',
      String(rate),
      '-ac',
      '2',
      '-c:a',
      'pcm_s16le',
      '-rf64',
      'auto',
      out,
    ],
  })
  signal.throwIfAborted()
  const file = result.code === 0 && (await probe(runtime, out, signal))
  signal.throwIfAborted()
  if (!file || !file.audio || Math.abs(file.duration * rate - total) > 1)
    throw new KernelError('unavailable', '无法保持原对白时长，请检查 FFmpeg 和录音')
  return { path: out, before }
}

async function phrase(input: ProductionInput, op: Phrase): Promise<ProductionResult> {
  const { cut, signal } = input
  const layout = laidOut(cut)
  const laid = layout.sounds.get(op.id)
  if (!laid?.played || !laid.item.source || laid.item.track !== 'dialogue' || !audible(cut, 'dialogue'))
    throw new KernelError('invalid', '请在未静音的对白轨选择一段独立录音')
  const { item, played } = laid
  if (cut.locked.includes('dialogue')) throw new KernelError('refused', '对白轨已锁定')
  if (typeof item.start !== 'number' && layout.clips.get(item.start[0])?.protected) throw new KernelError('refused', '对白所在的镜头已保护')
  if (laid.start !== played.start || item.frames !== played.frames) throw new KernelError('invalid', '请先修剪超出素材或画面范围的对白')
  if (op.at < played.start || op.at >= endOf(played)) throw new KernelError('invalid', '请在所选对白内选择断句点')
  const origin = Math.round((played.start * rate) / cut.fps)
  const samples = (frames: number) => Math.round(((played.start + frames) * rate) / cut.fps) - origin
  const total = samples(item.frames)
  const gap = op.pauseMs * (rate / 1000)
  if (gap * 2 > total) throw new KernelError('invalid', '停顿不能超过录音时长的一半')
  const split = samples(op.at - played.start)
  // Subtitle placement and animation stay on the picture clock; only linked word highlights follow the voice.
  let clipped = false
  const captions = cut.captions.map((caption) => {
    if (!caption.timings?.length || (caption.soundId !== item.id && (typeof caption.start === 'number' || caption.start[0] !== item.id)))
      return caption
    const placed = layout.captions.get(caption.id)
    if (!placed) return caption
    const offset = placed.start - played.start
    const duration = captionDuration(caption)
    const mapped = (frame: number, start: boolean) => {
      const position = samples(offset + frame)
      if (position < 0 || position > total) return frame
      const pause = position > split || (start && position === split) ? gap : 0
      return Math.round((((position * (total - gap)) / total + pause) * cut.fps) / rate) - offset
    }
    let review = false
    const timings = caption.timings.map((word) => {
      const from = mapped(word.start, true)
      const to = mapped(word.end, false)
      const start = Math.max(0, Math.min(duration - 1, from))
      if (from !== start || to > duration) review = clipped = true
      return { ...word, start, end: Math.max(start + 1, Math.min(duration, to)) }
    })
    return review ? { ...caption, timings, review: true } : { ...caption, timings }
  })
  if (cut.locked.includes('captions') && !equal(captions, cut.captions)) throw new KernelError('refused', '关联的逐字字幕已锁定')
  const { path, before } = await renderPause(input, op, total, split, gap)
  signal.throwIfAborted()
  input.progress(0.9)
  const asset = await input.put(path, [played.source.asset])
  signal.throwIfAborted()
  const { retime: _retime, ...sound } = item
  const source = { kind: 'audio' as const, asset, duration: total / rate, name: `${played.source.name} · 停连` }
  const replacement: SoundClip = { ...sound, source, inFrame: 0, speed: 1 }
  const frame = played.start + Math.floor((before * cut.fps) / rate)
  const end = played.start + Math.ceil(((before + gap) * cut.fps) / rate)
  const label = `停顿 ${op.pauseMs} 毫秒${op.breath ? ' · 合成吸气声' : ''}`
  const notices = [`已加入${label}，对白按 ${(total / (total - gap)).toFixed(2)} 倍速保调适配，片段时长不变。`]
  if (clipped) notices.push('部分字词接近字幕边界，已标为待复核。')
  return {
    cut: { ...cut, captions, sounds: cut.sounds.map((s) => (s === item ? replacement : s)) },
    notices,
    points: [{ frame, end, item: item.id, label }],
  }
}

export async function performanceVoice(input: ProductionInput, op: PerformanceVoiceOp): Promise<ProductionResult> {
  input.signal.throwIfAborted()
  return op.action === 'phrase' ? phrase(input, op) : casting(input, op)
}
