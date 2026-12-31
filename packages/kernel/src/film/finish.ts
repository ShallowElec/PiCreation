import { equal } from '@picreation/core'
import { changedLock, lockText } from '../shared/editCut'
import type { Entity, Episode } from '../shared/film'
import { exportMedia } from '../shared/filmExport'
import { localFindings, localRepair, repairPlan } from '../shared/filmReview'
import { protectedChange, type FinishOp, type FinishResult } from '../shared/finish'
import { KernelError } from '../shared/rpc'
import { cutSchema, filmLength, playedCut, type Cut } from '../shared/timeline'
import { mixCut } from './master'
import type { FilmRuntime } from './render'
import { gradeCut, inspectLight, reframeCut } from './visualAnalysis'

export interface FinishInput {
  cut: Cut
  episode: Episode
  entities?: readonly Entity[]
  resolve(asset: string): Promise<string | undefined>
  runtime(): Promise<FilmRuntime>
  dir: string
  signal: AbortSignal
  room(bytes?: number): Promise<void>
}

async function inspect(input: FinishInput, op: Extract<FinishOp, { type: 'audit' }>) {
  const { cut, episode, signal } = input
  const playing = playedCut(cut)
  const end = filmLength(playing)
  const range = op.range ?? { start: 0, end }
  if (!end || range.end > end) throw new KernelError('invalid', '请在剪辑内选择审片范围')
  const findings = localFindings(cut, episode, range, input.entities)
  const { pictures, sounds } = exportMedia(playing, range)
  const known = new Set(findings.filter((f) => f.code === 'missing').map((f) => f.item))
  const files = new Map<string, string | undefined>()
  const resolve = async (asset: string) => {
    signal.throwIfAborted()
    if (!files.has(asset)) files.set(asset, await input.resolve(asset))
    return files.get(asset)
  }
  for (const item of [...pictures, ...sounds]) {
    if (!item.source || known.has(item.id) || (await resolve(item.source.asset))) continue
    findings.push({
      code: 'missing',
      item: item.id,
      frame: Math.max(item.start, range.start),
      text: `找不到「${item.source.name}」的素材文件`,
    })
  }
  const measured = await inspectLight({ ...input, resolve }, range)
  findings.push(...measured.findings)
  findings.sort((a, b) => a.frame - b.frame)
  return { cut, findings, notices: measured.notices, repaired: [] }
}

/** A repair is computed on a private snapshot. Nothing is committed if a later operation fails. */
async function repair(input: FinishInput, ids: string[]): Promise<FinishResult> {
  const plan = repairPlan(input.episode, input.cut, ids)
  if (plan.length !== ids.length) throw new KernelError('conflict', '审片问题已变化，请重新查看修复计划')
  let { cut } = input
  const notices: string[] = []
  const repaired: string[] = []
  const grades = new Map<string, Set<string>>()
  const mix = plan.filter((step) => step.action === 'mix')
  for (const step of plan) {
    input.signal.throwIfAborted()
    if (step.action === 'grade' && step.item && step.reference) {
      const clips = grades.get(step.reference) ?? new Set<string>()
      clips.add(step.item)
      grades.set(step.reference, clips)
    } else if (step.action === 'local') {
      const edited = localRepair(cut, step)
      if (!equal(edited, cut)) repaired.push(step.id)
      cut = edited
    } else if (step.action !== 'mix') notices.push(step.label)
  }
  // Match each group to the reference the user saw, not one already changed by the same plan.
  const changes = new Map<string, NonNullable<Cut['clips'][number]['grade']>>()
  for (const [reference, items] of grades) {
    const result = await gradeCut(input, { type: 'grade', ids: [...items], reference })
    notices.push(...result.notices)
    for (const track of ['clips', 'overlays'] as const) {
      const before = input.cut[track]
      result.cut[track]?.forEach((clip, i) => {
        if (items.has(clip.id) && clip.grade && !equal(clip.grade, before?.[i]?.grade)) changes.set(clip.id, clip.grade)
      })
    }
  }
  if (changes.size) {
    const match = <T extends Cut['clips'][number]>(clip: T) => (changes.has(clip.id) ? { ...clip, grade: changes.get(clip.id)! } : clip)
    cut = { ...cut, clips: cut.clips.map(match), ...(cut.overlays && { overlays: cut.overlays.map(match) }) }
    for (const step of plan) if (step.action === 'grade' && step.item && changes.has(step.item)) repaired.push(step.id)
  }
  if (mix.length) {
    const result = await mixCut({ ...input, cut })
    notices.push(...result.notices)
    const changed = new Set<string>()
    for (const track of ['clips', 'overlays', 'sounds'] as const) {
      const before = cut[track]
      result.cut[track]?.forEach((item, i) => {
        if (!equal(item.master, before?.[i]?.master)) changed.add(item.id)
      })
    }
    for (const step of mix) {
      if ((step.item && changed.has(step.item)) || (step.reference && changed.has(step.reference))) repaired.push(step.id)
    }
    cut = result.cut
  }
  return { cut, repaired, findings: [], notices: [...new Set(notices)] }
}

export async function finishCut(input: FinishInput, operation: FinishOp): Promise<FinishResult> {
  input.signal.throwIfAborted()
  if (operation.type === 'audit') return inspect(input, operation)
  const result = async () => {
    switch (operation.type) {
      case 'repair':
        return repair(input, operation.ids)
      case 'grade':
        return gradeCut(input, operation)
      case 'mix':
        return mixCut(input)
      case 'reframe':
        return reframeCut(input, operation)
    }
  }
  const proposal = await result()
  input.signal.throwIfAborted()
  const { cut } = proposal
  if (!cutSchema.safeParse(cut).success) throw new KernelError('invalid', '调整结果包含无效的剪辑参数')
  const protectedName = protectedChange(input.cut, cut)
  if (protectedName) throw new KernelError('refused', `这次调整会改动已保护的镜头「${protectedName}」`)
  const locked = changedLock(input.cut, cut)
  if (locked) throw new KernelError('refused', lockText(locked))
  return { findings: [], repaired: [], ...proposal }
}
