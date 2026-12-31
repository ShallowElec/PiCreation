import { z } from 'zod'
import { alignWordsSchema } from './alignWords'
import { auditProgramSchema } from './auditProgram'
import { breakdownSchema } from './breakdown'
import { chaptersSchema } from './chapters'
import type { CreationPoint } from './filmCreation'
import { directionPlanSchema } from './directionPlan'
import { directorSchema } from './director'
import { enhanceSchema } from './enhance'
import { exchangeSchema } from './exchange'
import type { Finding } from './finish'
import { foleySchema } from './foley'
import { followMotionSchema } from './followMotion'
import { frameFilesSchema } from './frameFiles'
import { lipSyncSchema } from './lipSync'
import { matchStyleSchema } from './matchStyle'
import { matteSchema } from './matte'
import { performanceVoiceSchema } from './performanceVoice'
import { repairLoopSchema } from './repairLoop'
import { reworkSchema, type ReworkReport } from './rework'
import { selectTakesSchema } from './selectTakes'
import { separateSchema } from './separate'
import { soundSyncSchema } from './soundSync'
import type { StoryDraft } from './story'
import { templatesSchema } from './templates'
import type { WorkedOn } from './takes'
import type { Cut, FilmSource } from './timeline'
import type { HandoffResult } from './workprint'

export const productionSchemas = {
  director: directorSchema,
  directionPlan: directionPlanSchema,
  rework: reworkSchema,
  selectTakes: selectTakesSchema,
  matchStyle: matchStyleSchema,
  breakdown: breakdownSchema,
  auditProgram: auditProgramSchema,
  repairLoop: repairLoopSchema,
  enhance: enhanceSchema,
  matte: matteSchema,
  followMotion: followMotionSchema,
  lipSync: lipSyncSchema,
  performanceVoice: performanceVoiceSchema,
  alignWords: alignWordsSchema,
  soundSync: soundSyncSchema,
  separate: separateSchema,
  foley: foleySchema,
  chapters: chaptersSchema,
  templates: templatesSchema,
  exchange: exchangeSchema,
  frameFiles: frameFilesSchema,
}
export const productionSchema = z.union(Object.values(productionSchemas))
export type ProductionOp = z.infer<typeof productionSchema>

export const productionLabel: Record<ProductionOp['type'], string> = {
  director: '导演方案',
  directionPlan: '导演剪辑计划',
  rework: '局部重做',
  selectTakes: '选片',
  matchStyle: '参考片分析与匹配',
  breakdown: '拆片',
  auditProgram: '整片审查',
  repairLoop: '修复与复查',
  enhance: '画面增强',
  matte: '局部修复与抠像',
  followMotion: '运动跟踪',
  lipSync: '口型同步',
  performanceVoice: '角色配音',
  alignWords: '逐字字幕',
  soundSync: '录音同步与空间声音',
  separate: '分离声音',
  foley: '拟音与环境声',
  chapters: '章节与标记',
  templates: '联动模板',
  exchange: '导入时间线',
  frameFiles: '序列与分段交付',
}

export function productionNeedsRun(op: ProductionOp): boolean {
  return (
    op.type === 'repairLoop' ||
    op.type === 'enhance' ||
    op.type === 'matte' ||
    op.type === 'lipSync' ||
    (op.type === 'separate' && op.action === 'split') ||
    (op.type === 'performanceVoice' && op.action === 'phrase') ||
    (op.type === 'alignWords' && op.action === 'whisper') ||
    (op.type === 'foley' && op.action === 'ambience')
  )
}

export interface ProductionPlan {
  steps: string[]
  warnings: string[]
  approval?: string
}
export interface Derived {
  asset: string
  from: string[]
}
export interface ProductionResult {
  notices: string[]
  points: CreationPoint[]
  dependencies?: ReworkReport
  cut?: Cut
  versions?: Cut[]
  story?: StoryDraft
  otherCuts?: { episodeId: string; cut: Cut }[]
  findings?: Finding[]
  /** The cut `findings` were made in, where a shot of it shows another picture by now. */
  seen?: Cut
  resolved?: string[]
  scores?: { name: string; before: number; after: number; accepted: boolean; frame: number }[]
  comparisons?: { frame: number; before: FilmSource; after: FilmSource }[]
  delivery?: HandoffResult
  materials?: FilmSource[]
  /** The files it made on this machine, each with those it was made from. What a generation ordered is none of them. */
  derived?: Derived[]
  /** A generation can commit new canvas cards, but never an unreviewed change to the edit. */
  basedOn?: number
  workedOn?: WorkedOn
}

/** Choosing only part of these proposals could desynchronise the mix, invalidate the verification or break a story constraint. */
export function productionAtomic(result: ProductionResult, operation?: ProductionOp): string | undefined {
  if (!result.cut) return
  if (operation?.type === 'separate' && operation.action === 'split') return '分离轨道和原声静音需一起应用，避免重复播放。'
  const linked = [
    (operation?.type === 'repairLoop' || result.resolved?.length || result.findings?.length) && '审片问题',
    result.story && '分镜',
    (result.versions?.length || result.otherCuts?.length) && '其他版本',
    (result.materials?.length || result.basedOn !== undefined) && '候选素材',
    result.delivery && '交付文件',
  ].filter(Boolean)
  if (linked.length) return `本版与${linked.join('、')}属于同一方案，需一起应用。`
  if (
    operation?.type === 'director' &&
    operation.action === 'direct' &&
    operation.timing &&
    ((operation.music && result.cut.sounds.some((sound) => sound.track === 'music' && sound.keyframes?.length)) ||
      operation.cues?.some((cue) => cue.insert))
  )
    return '配乐或插镜的时间取决于调整后的剪点，需一起应用。'
  if (
    operation?.type === 'directionPlan' &&
    (operation.forbid ||
      operation.revealAfter !== undefined ||
      operation.strategy ||
      operation.intent ||
      (operation.pace && operation.audio))
  )
    return '导演方案按整组镜头核对顺序和约束，请在方案中调整范围。'
}
