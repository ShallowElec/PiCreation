/** Every attempt starts from the last verified edit. A proposal is never written to the live timeline here. */
import { equal } from '@picreation/core'
import { changedLock, editCut } from '../shared/editCut'
import type { Episode } from '../shared/film'
import type { Finding } from '../shared/finish'
import { money } from '../shared/image'
import type { ProductionResult } from '../shared/production'
import { saying } from '../shared/reason'
import { repairSchedule, type RepairLoopOp, type RepairTask as Task } from '../shared/repairLoop'
import { KernelError } from '../shared/rpc'
import { playedCut, shortBy, type Cut, type FilmSource, type PlayedClip } from '../shared/timeline'
import { inspectProgram } from './auditProgram'
import { enhance } from './enhance'
import { finishCut } from './finish'
import type { ProductionInput } from './productionInput'
import { hasGain, probe } from './render'
import { analysisRuntime } from './visualAnalysis'

type Action = Task['attempts'][number]
type Inspection = Awaited<ReturnType<typeof inspectProgram>>
const minutes = 20

export function repairPlanFor(episode: Episode, cut: Cut, op: RepairLoopOp): { steps: string[]; warnings: string[]; generate: string[] } {
  const { tasks, warnings, generate } = repairSchedule(episode, cut, op)
  const steps = tasks.map(
    ({ name, label, range, attempts }) => `${name}：${label}复核第 ${range.start + 1}–${range.end} 帧，最多 ${attempts.length} 轮。`,
  )
  steps.unshift(
    `本版 ${tasks.length} 项，每项最多 ${op.rounds} 轮；${minutes} 分钟后不再开始新尝试。${generate.length ? `生成上限 ${money(op.cap!)}，每个镜头至多一次，未采用的候选也可能计费。` : '仅本机处理，不调用生成模型。'}`,
  )
  if (tasks.length)
    steps.push(
      '每轮以最近通过的剪辑为准，本机渲染修复前后同一区段。目标消失、可复核项通过率提高且无新增问题才保留，否则回退。本机不判定人物或剧情等语义问题已修复。',
    )
  return { steps, warnings, generate }
}

const matches = (task: Task, finding: Finding) =>
  finding.code === task.code &&
  finding.item === task.item &&
  finding.reference === task.reference &&
  ((task.code !== 'motion' && task.code !== 'flicker') || finding.frame === task.frame)

/** Each distinct risk is one check. Credit a clean category once, not once per frame of a long shot. */
function compare(task: Task, before: Inspection, after: Inspection) {
  const checks = [...before.checked].filter((code) => after.checked.has(code))
  const seen = new Set<Finding['code']>()
  const failures = ({ findings }: Inspection) =>
    new Set(
      findings.map(({ code, item, reference, frame }) => {
        seen.add(code)
        return JSON.stringify([code, item, reference, frame])
      }),
    )
  const was = failures(before)
  const now = failures(after)
  const count = new Set([...was, ...now]).size + checks.filter((code) => !seen.has(code)).length
  const score = (n: number) => Math.round((100 * (count - n)) / count)
  const reason =
    task.comparisonOnly || !checks.includes(task.code) || checks.length !== before.checked.size
      ? '缺少同条件复核证据'
      : [...now].some((key) => !was.has(key))
        ? '复核发现新问题'
        : after.findings.some((finding) => matches(task, finding)) || now.size >= was.size
          ? '复核未消除问题'
          : task.code !== 'audio' && before.image.asset === after.image.asset
            ? '目标帧没有可见变化'
            : undefined
  return { reason, ...(count && { score: { before: score(was.size), after: score(now.size) } }) }
}

async function locally(input: ProductionInput, task: Task, action: Exclude<Action, 'generate'>, round: number, notices: string[]) {
  if (action === 'deflicker' || action === 'stabilize') {
    const result = await enhance(input, { type: 'enhance', action, id: task.item, strength: 3 + round })
    notices.push(...result.notices)
    return result.cut
  }
  const result = await finishCut(input, { type: 'repair', ids: [task.id] })
  notices.push(...result.notices)
  if (!result.repaired.includes(task.id)) return
  if (action !== 'mix') return result.cut
  // The existing master measures all audible channels. Retain only the approved pair's proposed masters.
  const apply = <T extends { id: string }>(items: T[], proposed: T[]) =>
    items.map((item, i) => (item.id === task.item || item.id === task.reference ? proposed[i]! : item))
  const { cut } = input
  return {
    ...cut,
    clips: apply(cut.clips, result.cut.clips),
    sounds: apply(cut.sounds, result.cut.sounds),
    ...(cut.overlays && { overlays: apply(cut.overlays, result.cut.overlays!) }),
  }
}

async function video(input: ProductionInput, source: FilmSource) {
  const path = await input.resolve(source.asset)
  const file = path && (await probe(analysisRuntime(await input.runtime()), path, input.signal, true))
  if (!file || !file.width || !file.frames || !file.fps) throw new KernelError('invalid', '无法核实视频画面和时长')
  return file
}

async function replacement(input: ProductionInput, clip: PlayedClip, source: FilmSource) {
  if (source.kind !== clip.source?.kind || source.asset === clip.source.asset || source.kind === 'audio')
    throw new KernelError('invalid', '候选类型不符或仍是原素材')
  if (source.kind === 'video') {
    const file = await video(input, source)
    if (file.audio && hasGain(clip)) throw new KernelError('invalid', '候选会引入未经核准的原声')
    source = { ...source, duration: Math.min(source.duration ?? Infinity, file.pictureEnd || file.frames / file.fps) }
  }
  const next = editCut(input.cut, { type: 'replaceTake', clip: clip.id, source })
  if (
    shortBy(
      next.clips.find((c) => c.id === clip.id)!,
      next.fps,
    )
  )
    throw new KernelError('invalid', '候选不足以覆盖原镜头')
  return next
}

export async function repairLoop(input: ProductionInput, op: RepairLoopOp): Promise<ProductionResult> {
  const { tasks, warnings, generate } = repairSchedule(input.episode, input.cut, op)
  if (generate.length && !input.generate) throw new KernelError('refused', '候选生成未授权，请重新确认修复计划')
  const notices = [...warnings]
  const resolved = new Set<string>()
  const current = (task: Task) => {
    const review = input.episode.reviews.find((r) => r.id === task.id)
    const finding = review?.finding
    if (
      !review ||
      review.cutId !== input.cut.id ||
      review.status !== 'open' ||
      !finding ||
      finding.ignored ||
      finding.code !== task.code ||
      finding.item !== task.item ||
      finding.reference !== task.reference
    )
      throw new KernelError('conflict', '审片意见已变更，请重新确认修复计划')
  }
  const points: ProductionResult['points'] = []
  const scores: NonNullable<ProductionResult['scores']> = []
  const comparisons: NonNullable<ProductionResult['comparisons']> = []
  const deadline = Date.now() + minutes * 60_000
  let spent = 0
  let cut = input.cut
  const check = () => {
    input.signal.throwIfAborted()
    if (Date.now() >= deadline) throw new KernelError('refused', '已达到修复时限，未提交剪辑，请核对已生成的候选。')
  }
  for (const [index, task] of tasks.entries()) {
    if (resolved.has(task.id)) continue
    check()
    current(task)
    const { frame, name, item, attempts } = task
    const point = (label: string) => points.push({ frame, item, label: `${name}：${label}` })
    const job = { ...input, cut, progress: (n: number) => input.progress((index + n / (1 + 2 * attempts.length)) / tasks.length) }
    let submitting = false
    try {
      const before = await inspectProgram(job, task.range, frame)
      notices.push(...before.notices)
      if (!task.comparisonOnly && (!before.checked.has(task.code) || !before.findings.some((f) => matches(task, f)))) {
        point('未能在当前画面或声音中复现，保留原意见。')
        continue
      }
      for (const [round, action] of attempts.entries()) {
        check()
        const at = (stage: number) => (n: number) => job.progress(2 * round + stage + n)
        const work = { ...job, progress: at(1) }
        let candidate: Cut | undefined
        if (action === 'generate') {
          const cap = op.cap!
          if (cap.amount > 0 && spent >= cap.amount) {
            point('生成预算已用完，不再提交。')
            break
          }
          const clip = playedCut(cut).clips.find((c) => c.id === item)!
          if (clip.source?.kind === 'video' && hasGain(clip) && (await video(job, clip.source)).audio) {
            point('替换会改变当前原声，未提交生成。')
            break
          }
          // A rejection can mean an uncertain charge. It must abort the whole loop, never become a retry.
          check()
          current(task)
          submitting = true
          const { source, spent: debits } = await input.generate!(item, { currency: cap.currency, amount: cap.amount - spent })
          for (const debit of debits) {
            if (debit.currency !== cap.currency || !Number.isFinite(debit.amount) || debit.amount < 0 || debit.amount > cap.amount - spent)
              throw new KernelError('refused', '生成返回的费用与本次预算不符，已停止，请核对账单。')
            spent += debit.amount
          }
          submitting = false
          notices.push(`${name}：生成累计计入预算 ${money({ ...cap, amount: spent })}，未采用也不退回预算。`)
          input.signal.throwIfAborted()
          current(task)
          candidate = await replacement(work, clip, source)
        } else candidate = await locally(work, task, action, round, notices)
        if (!candidate || equal(candidate, cut)) {
          point('没有可复核的改动，保留原剪辑。')
          continue
        }
        if (candidate.id !== cut.id || changedLock(cut, candidate))
          throw new KernelError('conflict', '版本、锁定或保护状态已变化，请重新审片')
        const after = await inspectProgram({ ...job, cut: candidate, progress: at(2) }, task.range, frame)
        notices.push(...after.notices)
        const { reason, score } = compare(task, before, after)
        if (score) scores.push({ frame, name: `${name} · 第 ${round + 1} 轮通过率 %`, ...score, accepted: !reason })
        comparisons.push({ frame, before: before.image, after: after.image })
        if (reason) {
          point(`第 ${round + 1} 轮${reason}，已回退。`)
          continue
        }
        cut = candidate
        resolved.add(task.id)
        // One grade can clear both light and colour at the same cut. Never infer the second pass from the first.
        if (action === 'grade') {
          for (const other of tasks) {
            if (
              other.action === 'grade' &&
              other.frame === frame &&
              other.item === item &&
              other.reference === task.reference &&
              before.checked.has(other.code) &&
              after.checked.has(other.code) &&
              before.findings.some((f) => matches(other, f)) &&
              !after.findings.some((f) => matches(other, f))
            )
              resolved.add(other.id)
          }
        }
        point(`第 ${round + 1} 轮复核通过，保留在预览中。`)
        break
      }
    } catch (error) {
      input.signal.throwIfAborted()
      if (submitting || !(error instanceof KernelError) || !['invalid', 'not-found', 'unavailable'].includes(error.code)) throw error
      point(saying('未能验证，保留原剪辑', error))
    }
  }
  input.signal.throwIfAborted()
  for (const task of tasks) if (resolved.has(task.id)) current(task)
  input.progress(1)
  notices.unshift(`${resolved.size}/${op.ids.length} 条通过本地复核，其余保持原状。分数为同一区段检查项的通过率，不代表人物或剧情判断。`)
  return { ...(resolved.size && { cut }), resolved: [...resolved], notices: [...new Set(notices)], points, scores, comparisons }
}
