import { z } from 'zod'
import { enhanceProblem } from './enhance'
import type { Episode } from './film'
import { findingLabels, repairPlan, type RepairStep } from './filmReview'
import type { Finding } from './finish'
import { itemId, type FilmRange } from './productionFields'
import { KernelError } from './rpc'
import { costSchema } from './steps'
import { detached, endOf, filmLength, playedCut, type Cut, type PlayedClip } from './timeline'

export const repairLoopSchema = z
  .strictObject({
    type: z.literal('repairLoop'),
    ids: z
      .array(itemId)
      .min(1)
      .max(24)
      .refine((ids) => new Set(ids).size === ids.length, '审片问题重复')
      .describe('Open review IDs on this cut, not timeline item IDs. Ignored findings cannot be repaired.'),
    rounds: z.int().min(1).max(3).describe('Maximum repair and re-inspection passes. Stop when no further improvement is possible.'),
    generate: z.boolean().optional().describe('Allow at most one approved recipe run per eligible shot. Omit for local repairs only.'),
    cap: z
      .strictObject({ amount: costSchema.shape.amount.max(1_000_000_000), currency: costSchema.shape.currency.trim().min(1).max(32) })
      .optional()
      .describe('Total generation ceiling, required only for generation. Zero allows free runs only.'),
  })
  .refine(({ generate, cap }) => !!generate === !!cap, '仅启用生成时需要设置总预算和币种')

export type RepairLoopOp = z.infer<typeof repairLoopSchema>

export interface RepairTask extends RepairStep {
  code: Finding['code']
  item: string
  name: string
  range: FilmRange
  attempts: (Exclude<RepairStep['action'], 'manual'> | 'deflicker' | 'stabilize')[]
  comparisonOnly: boolean
}

/** The opt-in control, priced confirmation and runner must agree on exactly which shots can be submitted. */
export function repairSchedule(episode: Episode, cut: Cut, op: RepairLoopOp) {
  if (!repairLoopSchema.safeParse(op).success) throw new KernelError('invalid', '请核对审片问题、修复轮数和生成预算')
  const reviews = new Map(episode.reviews.map((r) => [r.id, r]))
  const steps = repairPlan(episode, cut, op.ids)
  const warnings: string[] = []
  if (steps.length !== op.ids.length) warnings.push(`${op.ids.length - steps.length} 条意见不在本版待修复列表或已忽略，不处理。`)
  const playing = playedCut(cut)
  const total = filmLength(playing)
  const pictures = new Map<string, PlayedClip>([...playing.clips, ...(playing.overlays ?? [])].map((c) => [c.id, c]))
  const sounds = new Map(playing.sounds.map((s) => [s.id, s]))
  const captions = new Map(playing.captions.map((c) => [c.id, c]))
  const ownSound = detached(cut)
  // A split shot has several clip IDs. Quote and repair only its first eligible clip.
  const generate = new Map<string, string>()
  const tasks: RepairTask[] = []
  for (const step of steps) {
    const { item, frame, reference } = step
    const review = reviews.get(step.id)!
    const { code, itemFile, referenceFile } = review.finding!
    const name = `第 ${frame + 1} 帧 · ${findingLabels[code]}`
    const skip = (why: string) => warnings.push(`${name}：${why}`)
    const clip = item ? pictures.get(item) : undefined
    const caption = item ? captions.get(item) : undefined
    const target = clip ?? caption ?? (item ? sounds.get(item) : undefined)
    const file = (id: string) => (pictures.get(id)?.source ?? sounds.get(id)?.source)?.asset
    if (!item || !target || frame < target.start || frame >= endOf(target)) {
      skip(step.action === 'manual' ? step.label : '目标不在播放范围，请重新审片。')
      continue
    }
    if (
      (itemFile && itemFile !== file(item)) ||
      (referenceFile && (!reference || file(reference) !== referenceFile)) ||
      (review.clip?.id === item && review.clip.file !== file(item))
    ) {
      skip('原片段或参考素材已变更，请重新审片。')
      continue
    }
    const attempts: RepairTask['attempts'] = []
    const comparisonOnly = step.action === 'generate' && code !== 'motion'
    let label = step.label
    if (step.action === 'local' && (reference || caption?.positions?.length)) {
      skip('跟踪字幕或主体遮挡需看画面确认，不自动改动。')
      continue
    }
    if (step.action === 'grade' || step.action === 'local' || step.action === 'mix') {
      attempts.push(step.action)
      if (step.action === 'mix') label = '按全片可听声音测量响度，仅调整该意见涉及的声音处理和配乐避让，保留手动音量。'
    } else if (clip && (step.action === 'generate' || code === 'frozen' || code === 'flicker' || code === 'motion')) {
      if (
        !clip.source ||
        clip.protected ||
        cut.locked.includes('picture') ||
        clip.retime?.freeze ||
        (code === 'frozen' && clip.source.kind !== 'video')
      ) {
        skip('画面已锁定、受保护、主动定格或缺少素材，不替换。')
        continue
      }
      const filter = code === 'flicker' ? 'deflicker' : code === 'motion' ? 'stabilize' : undefined
      if (filter) {
        const problem = enhanceProblem(cut, { type: 'enhance', action: filter, id: item })
        if (problem) {
          skip(problem)
          continue
        }
        for (let n = 0; n < op.rounds; n++) attempts.push(filter)
        label = `对「${clip.name}」${filter === 'deflicker' ? '去闪烁' : '防抖'}，从强度 3 逐轮增强，不叠加失败的版本。`
      }
      const shot = clip.template ? undefined : clip.shotId
      if (
        op.generate &&
        shot &&
        !generate.has(shot) &&
        !ownSound.has(item) &&
        (!attempts.length || op.rounds > 1) &&
        episode.story.shots.some(({ id }) => id === shot)
      ) {
        if (attempts.length) attempts.pop()
        generate.set(shot, item)
        label = `${attempts.length ? `${label}若无改善，最后一轮` : ''}用「${clip.name}」原参数生成一次，只试用同类、足长且不改原声的候选。`
        if (comparisonOnly) label += '本地无法确认语义，只提供画面对比，不替换或关闭意见。'
        attempts.push('generate')
      }
      if (!attempts.length) {
        if (shot && generate.has(shot)) label = '同一镜头仅生成一次，不重复提交。'
        else label = op.generate ? '需可生成的原分镜及未分离原声的镜头，请检查关联。' : '需要生成候选，本次未授权生成。'
      }
    }
    if (!attempts.length) {
      skip(label)
      continue
    }
    // Grade and replacement affect both cut boundaries. Mixing may change the whole approved bed.
    const bed = code === 'audio' && reference ? sounds.get(reference) : undefined
    const range = {
      start: Math.max(0, Math.min(target.start, bed?.start ?? target.start) - cut.fps),
      end: Math.min(total, Math.max(endOf(target), endOf(bed ?? target)) + cut.fps),
    }
    tasks.push({ ...step, item, name, code, label, attempts, range, comparisonOnly })
  }
  return { tasks, warnings, generate: [...generate.values()] }
}
