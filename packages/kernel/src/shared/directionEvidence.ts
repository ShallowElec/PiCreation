/** Editorial observations use project handles only after a numbered answer has been matched locally. */
import { z } from 'zod'
import { scopedWords } from './assistStory'
import type { CreationPoint } from './filmCreation'
import { privateText, refOf } from './creationMedia'
import type { Episode } from './film'
import type { Finding } from './finish'
import { frame, itemId, type FilmRange } from './productionFields'
import { sourceAt } from './retime'
import type { WorkedOn } from './takes'
import { endOf, playedCut, type Cut, type PlayedClip } from './timeline'

export const beatSchema = z.enum(['setup', 'conflict', 'climax', 'resolution'])
export const roleSchema = z.enum(['action', 'reaction', 'insert', 'establish'])
export const sizeSchema = z.enum(['wide', 'medium', 'close', 'detail'])
export const directionRef = z.string().regex(/^m-[0-9a-z]{1,50}-(?:png|jpg|webp|mp4|webm)$/, '请选择项目中的图片或视频')

const identifiers =
  /\b(?:pc_[\w-]+|[a-f\d]{32,}|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|m-[a-z\d]+-(?:png|jpg|webp|mp4|webm)|[\w-]{1,63}\.(?:[a-z]{2,63}|mp[34])|(?:\d{1,3}\.){3}\d{1,3})\b|(?:https?|data|file|mailto):/iu
const publicText = (text: string) => !privateText.test(text) && !identifiers.test(text)
export const directionText = (length: number) => z.string().trim().min(1).max(length).refine(publicText)
const score = z.number().min(0).max(100)
const unit = z.number().min(0).max(1)
export const directionObservation = z.strictObject({
  beat: beatSchema,
  role: roleSchema,
  size: sizeSchema,
  emotion: directionText(80),
  lens: directionText(80),
  framing: directionText(120),
  focus: z.strictObject({ x: unit, y: unit }).optional(),
  energy: score,
  acting: score,
  continuity: score,
  plot: score,
  reason: directionText(240),
})
const fact = directionObservation
  .extend({
    item: itemId.optional(),
    ref: directionRef,
    frame: frame.optional(),
    second: z.number().nonnegative().optional(),
  })
  .refine(({ item, frame }) => (item === undefined) === (frame === undefined), '时间线证据需要镜头和帧号')

export const directionBatch = 4
export const maxDirectionCalls = 32
const maxRefs = 8
export const directionRefs = z
  .array(directionRef)
  .max(maxRefs)
  .refine((refs) => new Set(refs).size === refs.length, '请勿重复选择素材')
export const directionEvidenceSchema = z
  .array(fact)
  .max((maxDirectionCalls - 1) * directionBatch + maxRefs * 2)
  .refine((facts) => {
    const keys = facts.map(({ item, ref, second }) => (item === undefined ? `source:${ref}:${second ?? ''}` : `shot:${item}`))
    return new Set(keys).size === facts.length
  }, '请勿重复提供同一镜头或素材时刻的证据')
export type DirectionFact = z.infer<typeof fact>
export type DirectionEvidence = z.infer<typeof directionEvidenceSchema>
export interface DirectionResult {
  evidence: DirectionEvidence
  findings: Finding[]
  notices: string[]
  points: CreationPoint[]
  workedOn?: WorkedOn
}

/** Moving or slipping a clip can invalidate an observation without changing its id or the underlying file. */
export function matchingFact(fact: DirectionFact, clip: PlayedClip, fps: number): boolean {
  if (fact.item !== clip.id || !clip.source || fact.ref !== refOf(clip.source.asset)) return false
  if (fact.frame === undefined || fact.frame < clip.start || fact.frame >= endOf(clip)) return false
  if (fact.second === undefined) return true
  return clip.source.kind === 'video' && Math.abs(fact.second * fps - sourceAt(clip, fact.frame - clip.start)) < 1e-5
}

/** Four sources per detailed sheet. Only multiple sheets need a final cross-scene comparison. */
export function directionCalls(cut: Cut, range: FilmRange, refs: readonly string[]): number {
  let count = refs.length
  let start = 0
  for (const clip of cut.clips) {
    if (clip.excluded) continue
    if (start >= range.end) break
    start += clip.frames
    if (start > range.start) count++
  }
  const sheets = Math.ceil(count / directionBatch)
  return sheets > 1 ? sheets + 1 : sheets
}

/** These exact words, never a whole episode or a media description, are shown for consent. */
export function directionScript(
  cut: Cut,
  episode: Episode,
  range: FilmRange,
  played = playedCut(cut),
): { item: string; words: string[] }[] {
  const wordsFor = scopedWords(cut, episode, played, range)
  const ids = new Set([cut.id, episode.id])
  for (const items of [cut.clips, cut.sounds, cut.captions, cut.overlays ?? [], episode.story.shots]) {
    for (const { id } of items) ids.add(id)
  }
  const result = []
  let remaining = 40_000
  for (const clip of played.clips) {
    if (clip.start >= range.end || endOf(clip) <= range.start) continue
    const words = wordsFor(clip).filter((word) => {
      if (!publicText(word)) return false
      for (const [token] of word.matchAll(/[a-z\d_-]+/giu)) if (ids.has(token)) return false
      remaining -= word.length
      if (remaining < 0) throw new Error('每次最多分析 4 万字，请缩小范围或取消附带文字')
      return true
    })
    if (!words.length) continue
    result.push({ item: clip.id, words })
  }
  return result
}
