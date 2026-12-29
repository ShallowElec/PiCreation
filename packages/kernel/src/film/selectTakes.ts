import type { MediaEntry } from '../shared/filmCreation'
import { refOf, searchMedia } from '../shared/creationMedia'
import { matchingFact, type DirectionEvidence } from '../shared/directionEvidence'
import { editCut } from '../shared/editCut'
import { luma } from '../shared/grade'
import type { ProductionResult } from '../shared/production'
import { sourceStart } from '../shared/retime'
import { KernelError } from '../shared/rpc'
import type { SelectTakesOp } from '../shared/selectTakes'
import { shotVersions } from '../shared/shots'
import { detached, endOf, framesLeft, inPointIn, playedCut, sourceEnd, type PlayedClip } from '../shared/timeline'
import type { ProductionInput } from './productionInput'
import { hasGain } from './render'
import { analysisRuntime, focalRegion, measure, sample, sampleGrid, times } from './visualAnalysis'

const unit = (n: number) => Math.min(1, Math.max(0, n))
const mean = (values: number[]) => values.reduce((n, v) => n + v, 0) / values.length

type Samples = NonNullable<Awaited<ReturnType<typeof sample>>>

function candidates(input: ProductionInput, op: SelectTakesOp, clip: PlayedClip) {
  const media = new Map(input.media().map((entry) => [entry.ref, entry]))
  const current = clip.source && refOf(clip.source.asset)
  const refs = new Set<string>()
  if (current) refs.add(current)
  if (op.refs) for (const ref of op.refs) refs.add(ref)
  else if (clip.shotId) {
    for (const { source } of shotVersions(input.doc, clip.shotId)) {
      if (source.kind !== 'audio') refs.add(refOf(source.asset))
      if (refs.size > 12 + Number(!!current)) throw new KernelError('invalid', '分镜版本较多，请指定最多 12 个备选素材')
    }
  }
  return [...refs].map((ref) => {
    const entry = media.get(ref)
    if (!entry || entry.source.kind === 'audio') throw new KernelError('invalid', '请重新选择本项目的图片或视频')
    return { entry, current: ref === current }
  })
}

/** Names, prompts and tags are hints. The target's own storyboard and timeline descriptions are not corroboration. */
function textMatch(entry: MediaEntry, story: string, intent?: string) {
  const description = entry.description
    .split('\n')
    .filter((line) => !/^(分镜|剪辑)/u.test(line))
    .join('\n')
  const independent = [{ ...entry, description, uses: entry.uses.filter(({ text }) => text.startsWith('字幕')) }]
  const matches = (words: string) => words && searchMedia(independent, words, { focused: true }).length > 0
  return [matches(story) && '分镜词', intent && matches(intent) && '意图词'].filter(Boolean)
}

/** Mean edge strength on the source grid. Cap each edge so a single bright border cannot dominate. */
function detail(pixels: Buffer) {
  const { width, height } = sampleGrid
  const stride = width * 4
  let edges = 0
  for (let y = 1; y < height; y++) {
    for (let i = y * stride + 4; i < (y + 1) * stride; i += 4) {
      if (pixels[i + 3]! < 128) continue
      let gradient = 0
      for (let c = 0; c < 3; c++) {
        const channel = pixels[i + c]!
        gradient += luma[c]! * (Math.abs(channel - pixels[i + c - 4]!) + Math.abs(channel - pixels[i + c - stride]!))
      }
      edges += Math.min(64, gradient)
    }
  }
  return unit(edges / ((width - 1) * (height - 1) * 12))
}

function picture(input: ProductionInput, clip: PlayedClip, { aspect, frames }: Samples) {
  const reads = frames.flatMap((frame) => {
    const colour = measure(input.cut, clip, { aspect, frames: [frame] }, clip.grade)
    if (!colour) return []
    const exposure = unit(6 * Math.min(colour.light, 1 - colour.light))
    const quality = 35 * exposure + 35 * unit(colour.spread / 0.19) + 30 * detail(frame.pixels)
    return [{ colour, quality, focus: focalRegion(frame) }]
  })
  if (!reads.length) return
  const first = reads[0]!,
    last = reads.at(-1)!
  const dx = first.focus && last.focus ? last.focus.x - first.focus.x : 0
  return { first, last, dx, quality: Math.round(mean(reads.map((r) => r.quality))) }
}

type Picture = ReturnType<typeof picture>

function seam(left: Picture, right: Picture) {
  if (!left || !right) return
  const { colour: a, focus: p } = left.last
  const { colour: b, focus: q } = right.first
  const delta = Math.hypot(a.red - b.red, a.green - b.green, a.blue - b.blue) / Math.sqrt(3)
  const jump = p && q ? Math.hypot(p.x - q.x, p.y - q.y) : 0
  const reversal = Math.min(Math.abs(left.dx), Math.abs(right.dx)) > 0.08 && left.dx * right.dx < 0
  return Math.round(100 * unit(1 - delta - 0.45 * jump - (reversal ? 0.2 : 0)))
}

/** A source sheet can include moments outside the trim. Never rate a take for an event that won't play. */
function observations(facts: DirectionEvidence, clip: PlayedClip, entry: MediaEntry, fps: number, current: boolean) {
  const matching = facts.filter((fact) => {
    if (fact.ref !== entry.ref) return false
    if (fact.item) return current && matchingFact(fact, clip, fps)
    if (entry.source.kind === 'image') return fact.second === undefined
    return fact.second !== undefined && fact.second * fps >= sourceStart(clip) && fact.second * fps < sourceEnd(clip)
  })
  if (!matching.length) return
  const average = (field: 'acting' | 'plot' | 'continuity') => Math.round(mean(matching.map((fact) => fact[field])))
  const acting = average('acting'),
    plot = average('plot'),
    continuity = average('continuity')
  const reason = matching.map((fact) => fact.reason).join('；')
  return {
    score: 0.35 * acting + 0.4 * plot + 0.25 * continuity,
    label: `表演 ${acting}、剧情 ${plot}、连续性 ${continuity}（${matching.length} 个取样）：${reason}`,
  }
}

export async function selectTakes(input: ProductionInput, op: SelectTakesOp): Promise<ProductionResult> {
  const { cut, signal } = input
  signal.throwIfAborted()
  const { clips, fps } = playedCut(cut)
  const index = clips.findIndex((c) => c.id === op.id)
  const target = clips[index]
  if (!target) throw new KernelError('invalid', '请选择正在播放的主画面片段')
  const choices = candidates(input, op, target)
  if (!choices.some(({ current }) => !current)) throw new KernelError('invalid', '没有其他分镜版本，请另选备选图片或视频')
  const before = clips[index - 1],
    after = clips[index + 1]
  const overlap =
    after && !['cut', 'fade', 'match'].includes(after.transition) ? Math.min(after.transitionFrames, after.frames, target.frames) : 0
  const notices: string[] = []
  const local = { ...input, runtime: async () => analysisRuntime(await input.runtime()) }
  const adjacent = async (clip: PlayedClip | undefined, outgoing: boolean) => {
    if (!clip?.source) return
    const end = clip.frames - 1
    const span = Math.min(Math.round(fps / 4), end)
    const at = !span ? [0] : outgoing ? [end - span, end] : [0, span]
    const samples = await sample(local, { ...clip, name: outgoing ? '前镜头' : '后镜头' }, at, notices)
    return samples && picture(input, clip, samples)
  }
  const previous = await adjacent(before, true)
  const next = await adjacent(after, false)
  const shot = input.episode.story.shots.find((s) => s.id === target.shotId)
  const story = shot ? [shot.action, shot.people, shot.scene, shot.source].join(' ') : target.name
  const ranked = []
  let originalAudio: boolean | undefined
  for (const [i, { current, entry }] of choices.entries()) {
    signal.throwIfAborted()
    input.progress(i / choices.length)
    const name = `${current ? '当前版' : `备选 ${i + Number(!target.source)}`}「${entry.source.name.slice(0, 60)}」`
    const inFrame = current
      ? target.inFrame
      : target.shotId
        ? inPointIn(target, entry.source, fps)
        : entry.source.kind === 'video'
          ? target.inFrame
          : 0
    const clip = { ...target, name, source: entry.source, inFrame }
    if (!current && clip.source.kind === 'image' && (clip.retime || (target.source?.kind === 'video' && !op.refs))) {
      notices.push(`${name} 是静帧，不自动替换动态镜头或变速视频`)
      continue
    }
    const at = clip.source.kind === 'image' && !clip.keyframes?.length ? [0] : times(clip, 5)
    const samples = await sample(local, clip, at, notices)
    if (!samples) continue
    const { file } = samples
    if (file) clip.source = { ...clip.source, duration: file.pictureEnd || file.duration }
    if (current) originalAudio = !!file?.audio
    const available = framesLeft(clip, fps)
    if (available < clip.frames + overlap) {
      notices.push(`${name} 视频余量不足，不能填满镜头及转场`)
      continue
    }
    const view = picture(input, clip, samples)
    if (!view) {
      notices.push(`${name} 抽样帧没有可见画面`)
      continue
    }
    const left = seam(previous, view),
      right = seam(view, next)
    const cuts = [left, right].filter((n) => n !== undefined)
    const localScore = cuts.length ? 0.65 * view.quality + 0.35 * mean(cuts) : view.quality
    const words = textMatch(entry, story.slice(0, 4000), op.intent)
    const facts = observations(op.evidence ?? [], clip, entry, fps, current)
    const score = Math.round((facts ? 0.45 * localScore + 0.55 * facts.score : localScore) * 0.9 + 5 * words.length)
    const details = [
      `画质 ${view.quality}`,
      left !== undefined && `接前镜 ${left}`,
      right !== undefined && `接后镜 ${right}`,
      words.length && `标签命中${words.join('、')}`,
      facts?.label ?? '无表演和情节画面证据',
    ].filter(Boolean)
    ranked.push({
      score,
      current,
      name,
      clip,
      audio: !!file?.audio,
      visual: !!facts,
      label: `${name} ${score} 分 · ${details.join(' · ')}`,
    })
  }
  signal.throwIfAborted()
  ranked.sort((a, b) => b.score - a.score)
  const points = ranked.map(({ label }) => ({ frame: target.start, item: target.id, end: endOf(target), label }))
  const report = { points, notices }
  const best = ranked[0],
    current = ranked.find((r) => r.current)
  if (!best) throw new KernelError('invalid', `没有可用版本。${notices.join('；')}`)
  notices.unshift(
    '相对评分：每版最多 5 帧，画质看曝光、反差、边缘；与前后镜比较颜色、重心和水平移动。未合成叠层、特效和转场，刻意的跳切可能得分低。',
  )
  const visual = ranked.filter((r) => r.visual).length
  notices.push(
    visual
      ? `有画面证据的 ${visual}/${ranked.length} 版，表演、剧情和连续性占基础分 55%；抽样无法确认整段演技与口型。`
      : '仅本地分析：标签和提示词只说明意图，未判断表演或剧情是否真实发生。',
  )
  if (op.action === 'rank') return report
  if (best.current && ranked.length === 1) notices.push('没有可用的备选素材，保留当前版。')
  else if (best.current || (current && best.score - current.score < 3)) notices.push('当前版领先或差距不到 3 分，保留当前版。')
  else if (
    target.protected ||
    target.template ||
    cut.locked.includes('picture') ||
    (overlap && after?.protected) ||
    (before?.protected && target.transition !== 'cut')
  )
    notices.push('镜头或转场受保护、关联模板或画面轨已锁定，只比较不替换。')
  else if (detached(cut).has(target.id) || target.effects?.some((effect) => effect.mask?.keys?.length))
    notices.push('该镜头有分离原声或跟踪遮罩，保留原版以免错位。')
  else if (hasGain(target) && originalAudio && !best.audio) notices.push('首选版本没有原声，未替换有声镜头。')
  else {
    const { source, inFrame } = best.clip
    const nextCut = editCut(cut, { type: 'replaceTake', clip: target.id, source, inFrame })
    notices.push(
      `选用${best.name}，只固定当前片段的版本，保留剪点、时长与分镜。${hasGain(target) && best.audio ? '新版本带原声，请复核对白和音量。' : ''}`,
    )
    return {
      ...report,
      cut: nextCut,
      ...(target.source && { comparisons: [{ frame: target.start, before: target.source, after: source }] }),
      ...(current && { scores: [{ name: best.name, frame: target.start, before: current.score, after: best.score, accepted: true }] }),
    }
  }
  return report
}
