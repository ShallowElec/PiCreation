import { z } from 'zod'
import { directionEvidenceSchema } from './directionEvidence'
import { frame, itemId, rangeSchema } from './productionFields'
import type { PlayedClip } from './timeline'

const unique = (values: string[]) => new Set(values).size === values.length
const ids = z.array(itemId).min(1).max(500).refine(unique, '请勿重复选择镜头')
const role = z.enum(['reaction', 'reveal', 'a', 'b', 'action', 'insert'])
export const directionPlanSchema = z.strictObject({
  type: z.literal('directionPlan'),
  intent: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .optional()
    .describe(
      'Local editing instructions. Omit when translating a complex request to explicit controls; unmatched clauses block the edit.',
    ),
  strategy: z.enum(['reaction', 'parallel', 'contrast', 'match', 'cutaway']).optional(),
  pace: z.enum(['tight', 'linger']).optional(),
  audio: z.literal('duck').optional().describe('Duck existing music for audible dialogue within scope.'),
  ids: ids.optional().describe('Playing main picture item IDs. No partial shots or unrelated ripple.'),
  range: rangeSchema.optional().describe('Timeline frames, start included and end excluded; intersected with ids.'),
  roles: z
    .array(z.strictObject({ id: itemId, role }))
    .min(1)
    .max(500)
    .refine((rows) => unique(rows.map((row) => row.id)), '每个镜头只能指定一个角色')
    .optional()
    .describe(
      'Playing pictures: reaction then reveal; a/b for parallel lines or adjacent contrast/match pairs; action covered by a silent insert.',
    ),
  freeze: ids.optional().describe('Keep these pictures and their timeline positions untouched.'),
  keep: ids.optional().describe('Retain full pictures; they may move but cannot be shortened or excluded.'),
  forbid: ids.optional().describe('Exclude these pictures from playback without deleting them. Never silently removes dialogue.'),
  revealAfter: frame.optional().describe('Earliest allowed timeline frame of any reveal within scope, inclusive.'),
  evidence: directionEvidenceSchema.optional(),
})
export type DirectionPlanOp = z.infer<typeof directionPlanSchema>
type Controls = Omit<DirectionPlanOp, 'type' | 'intent' | 'evidence'>

const strategies: [RegExp, NonNullable<Controls['strategy']>][] = [
  [
    /^(?:先(?:给|看|拍|展示|切到|让观众看)?(?:她|他|人物|主角)?的?反应(?:镜头)?(?:再|后|然后)(?:(?:给|看|切到)?(?:揭[示晓露开]|公布|亮出|交代|看到|看见)(?:真相|答案|谜底|结局|原因|结果|凶手)?|(?:给|看|切到)(?:真相|谜底|结果))|反应(?:镜头)?在前(?:揭[示晓露]在后)?|reactionbeforereveal)$/iu,
    'reaction',
  ],
  [/^(?:(?:两条线|两线|双线|AB两线)?(?:平行|交叉|交替|交错)(?:剪辑|蒙太奇|叙事|剪|穿插)?|parallel|interleave)$/iu, 'parallel'],
  [/^(?:对比|对照|反差)(?:剪辑|蒙太奇|剪)?$|^contrast$/iu, 'contrast'],
  [/^(?:(?:动作|画面|构图)?匹配(?:剪辑|转场|切换|剪)?|matchcut)$/iu, 'match'],
  [/^(?:(?:加|补|插入|加入)?(?:一个|一段)?(?:插镜|插入镜头|空镜|细节镜头|切出镜头)|cutaway)$/iu, 'cutaway'],
]
const tight =
  /^(?:(?:把)?(?:剪辑)?(?:节奏)?(?:再|更|剪得|剪|加)?(?:紧凑|紧|快|加快|收紧|提速)(?:一些|一点|点|些)?|加快节奏|收紧节奏|tighten(?:thepace)?)$/iu
const linger = /^(?:(?:把)?(?:剪辑)?(?:节奏)?(?:再|更|剪得|剪|放)?(?:慢|放慢|舒缓|松)(?:一些|一点|点|些)?|放慢节奏|多留一拍|留白|linger)$/iu
const duck =
  /^(?:(?:对白时|说话时|有人说话时)?(?:压低|降低|调低|弱化)(?:背景音[乐]?|音乐|配乐)(?:音量)?|(?:让)?(?:背景音乐|音乐|配乐)(?:给|为)对白让路|突出对白|duckmusic)$/iu
const constraints: [RegExp, 'freeze' | 'keep' | 'forbid' | 'ids'][] = [
  [/^(?:冻结|锁定|别动|不动|不要动|不能动)(.+)$|^(.+?)(?:冻结|锁定|别动|不动|不要动|不能动)$/u, 'freeze'],
  [/^(?:保留|留下)(.+)$|^(.+?)(?:一定要|必须|要)?(?:保留|留下)$/u, 'keep'],
  [/^(?:排除|不要出现|不能出现|不要露出|禁止出现)(.+)$|^(.+?)(?:不要出现|不能出现|禁止出现)$/u, 'forbid'],
  [/^只(?:改|剪)(.+)$/u, 'ids'],
]
const numberOf = (s: string) => {
  if (/^\d+$/u.test(s)) return Number(s)
  const [tens, ones] = s.split('十')
  const digit = (n: string) => '零一二三四五六七八九'.indexOf(n)
  return ones === undefined ? digit(s) : (tens ? digit(tens) : 1) * 10 + digit(ones)
}
const compact = (text: string) => text.normalize('NFKC').replace(/\s+/gu, '').toLowerCase()
function selected(text: string, clips: readonly PlayedClip[]) {
  const n = /^(?:第(\d+|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九])(?:个)?镜(?:头)?|镜头(\d+))$/u.exec(text)
  if (n) return clips[numberOf(n[1] ?? n[2]!) - 1]
  if (/^最后一(?:个)?镜(?:头)?$/u.test(text)) return clips.at(-1)
  const name = text.replace(/^[「“"](.+)[」”"]$/u, '$1')
  const matches = clips.filter((clip) => compact(clip.name) === name)
  return matches.length === 1 ? matches[0] : undefined
}

/** Match whole clauses in both the live readback and the kernel. A stray keyword (especially after a negation) is not consent. */
export function parseDirectionIntent(intent: string, clips: readonly PlayedClip[]): { plan: Controls; blocked?: string } {
  const plan: Controls = {}
  const conflict = '文字中有互相矛盾的要求，请只选一种剪法、节奏和揭示时点。'
  const text = intent.normalize('NFKC').replace(/(反应(?:镜头)?(?:在前)?)[,、\s]+(?=(?:然后|再|后|揭[示晓露]在后))/gu, '$1')
  const parts = text
    .split(/[,;。.!！\n]+/u)
    .map(compact)
    .filter(Boolean)
  for (const [index, part] of parts.entries()) {
    const clause = part.replace(/^(?:请)?(?:帮我)?(?:采用|使用|用)?/u, '')
    const strategy = strategies.find(([pattern]) => pattern.test(clause))?.[1]
    if (strategy) {
      if (plan.strategy && strategy !== plan.strategy) return { plan, blocked: conflict }
      plan.strategy = strategy
      continue
    }
    const pace = tight.test(clause) ? 'tight' : linger.test(clause) ? 'linger' : undefined
    if (pace) {
      if (plan.pace && pace !== plan.pace) return { plan, blocked: conflict }
      plan.pace = pace
      continue
    }
    if (duck.test(clause)) {
      plan.audio = 'duck'
      continue
    }
    const time = /^(?:第)?(\d+)帧(?:前(?:不能|不要|别)|(?:以|之)?后(?:才能|才|再)?)(?:揭[晓示露]|公布)(?:真相|答案|谜底|结局)?$/u.exec(
      clause,
    )
    if (time) {
      const at = Number(time[1]) + Number(clause.includes('后'))
      if (!frame.safeParse(at).success) return { plan, blocked: '请检查揭示帧号。' }
      if (plan.revealAfter !== undefined && plan.revealAfter !== at) return { plan, blocked: conflict }
      plan.revealAfter = at
      continue
    }
    const instruction = clause.replace(/^(?:必须|务必|一定要)/u, '')
    const constraint = constraints.find(([pattern]) => pattern.test(instruction))
    if (!constraint) return { plan, blocked: `本地未能识别第 ${index + 1} 条要求，请改用明确的剪法和镜头限制，或请小派理解。` }
    const [pattern, field] = constraint
    const [, prefix, suffix] = pattern.exec(instruction)!
    const list = (plan[field] ??= [])
    for (const target of (prefix ?? suffix!).split('、')) {
      const span = /^第(\d+)(?:镜头?)?(?:到|至|-)第?(\d+)镜头?$/u.exec(target)
      const from = span ? Number(span[1]) - 1 : -1
      const to = span ? Number(span[2]) : -1
      if (span && from >= 0 && from < to && to <= clips.length && to - from <= 500) {
        for (let i = from; i < to; i++) {
          const { id } = clips[i]!
          if (!list.includes(id)) list.push(id)
        }
        continue
      }
      const clip = target && !span && selected(target, clips)
      if (!clip) return { plan, blocked: `第 ${index + 1} 条没有唯一对应的镜头，请用“第几镜”或直接选镜。` }
      if (!list.includes(clip.id)) list.push(clip.id)
    }
    if (list.length > 500) return { plan, blocked: '一次最多指定 500 镜，请缩小范围。' }
  }
  if (plan.forbid?.some((id) => plan.freeze?.includes(id) || plan.keep?.includes(id)))
    return { plan, blocked: '同一镜头不能同时要求保留和排除。' }
  return parts.length ? { plan } : { plan, blocked: '请说明希望怎样剪辑。' }
}
