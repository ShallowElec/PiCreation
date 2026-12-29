import { privateText, refOf } from '../shared/creationMedia'
import { editCut, finishEdit } from '../shared/editCut'
import type { ProductionResult } from '../shared/production'
import { reworkReport, type ReworkOp, type ReworkReport } from '../shared/rework'
import { KernelError } from '../shared/rpc'
import { shotVersions } from '../shared/shots'
import { endOf, inPointIn, playedCut, type Caption } from '../shared/timeline'
import type { ProductionInput } from './productionInput'

const statuses = { linked: '关联', check: '需核对', stale: '待更新', locked: '锁定' }
const kinds = {
  script: '剧本',
  shot: '分镜',
  card: '素材卡',
  version: '版本',
  clip: '画面',
  caption: '字幕',
  voice: '声音',
  review: '批注',
  export: '导出',
}
const changed = () => new KernelError('conflict', '所选内容已变化、锁定或不在本次影响范围内，请重新核对')

function inspect(report: ReworkReport, active: string): ProductionResult {
  const { targets, captions, cues, replacements } = report
  const points: ProductionResult['points'] = []
  const notices = [
    `关联 ${targets.length} 项；当前剪辑可更新 ${captions.length} 句字幕、核对 ${cues.length} 句配音、替换 ${replacements.length} 处画面。未修改项目或生成素材。`,
  ]
  for (const target of targets) {
    const label = `${kinds[target.kind]} · ${statuses[target.status]} · ${target.label}：${target.detail}`
    if (target.cutId === active && target.frame !== undefined) points.push({ frame: target.frame, item: target.item, label })
    else notices.push(label)
  }
  return { points, notices, dependencies: report }
}

function selected<T extends { id: string }>(available: T[], ids: string[]) {
  const wanted = new Set(ids)
  const rows = available.filter(({ id }) => wanted.has(id))
  if (!rows.length || rows.length !== ids.length || new Set(rows.map(({ id }) => id)).size !== ids.length) throw changed()
  return rows
}

function captions(input: ProductionInput, report: ReworkReport, ids: string[]): ProductionResult {
  const { cut } = input
  const rows = selected(report.captions, ids)
  const updates = new Map<string, Caption>()
  const added: Caption[] = []
  const points: ProductionResult['points'] = []
  const moving = new Set(rows.flatMap((row) => (row.existing ? row.id : [])))
  const present = playedCut(cut).captions.filter((caption) => !caption.lane && !moving.has(caption.id))
  const occupied = new Set(
    [...cut.clips, ...(cut.overlays ?? []), ...cut.sounds, ...cut.captions, ...(cut.adjustments ?? [])].map(({ id }) => id),
  )
  for (const { id, existing, text, frame, frames, reason } of rows) {
    if (present.some((cue) => cue.start < frame + frames && endOf(cue) > frame))
      throw new KernelError('conflict', '重新估算的时间与已有字幕重叠，请先核对相邻字幕')
    const next = { start: frame, frames, text, review: true }
    const item = existing ? id : `board:${input.newId()}`
    if (existing) updates.set(id, { ...cut.captions.find((cue) => cue.id === id)!, ...next })
    else {
      if (occupied.has(item)) throw changed()
      occupied.add(item)
      added.push({ id: item, ...next })
    }
    points.push({ frame, end: frame + frames, item, label: `${reason} · ${privateText.test(text) ? '对白' : text.slice(0, 56)}` })
  }
  const captions = [...cut.captions.map((cue) => updates.get(cue.id) ?? cue), ...added]
  return {
    cut: finishEdit(cut, { ...cut, captions }),
    points,
    notices: [`仅补入 ${added.length} 句、重估 ${updates.size} 句字幕。时间来自分镜，需试听校对；原有配音、其他台词和剪辑未改动。`],
  }
}

async function replace(input: ProductionInput, report: ReworkReport, picks: { id: string; ref: string }[]): Promise<ProductionResult> {
  const { doc, signal } = input
  let { cut } = input
  const points: ProductionResult['points'] = []
  const comparisons: NonNullable<ProductionResult['comparisons']> = []
  const choices = new Map(picks.map(({ id, ref }) => [id, ref]))
  const rows = selected(
    report.replacements,
    picks.map(({ id }) => id),
  )
  const replacements = rows.map(({ id, frame, options }) => {
    const option = options.find(({ ref }) => ref === choices.get(id))
    const clip = cut.clips.find((item) => item.id === id)
    if (!clip?.shotId || !option) throw changed()
    const take = shotVersions(doc, clip.shotId).find(({ source }) => refOf(source.asset) === option.ref)
    if (!take) throw changed()
    return { clip, frame, source: take.source, label: option.label }
  })
  const checked = new Set<string>()
  for (const { clip, frame, source, label } of replacements) {
    signal.throwIfAborted()
    if (!checked.has(source.asset)) {
      if (!(await input.resolve(source.asset))) throw new KernelError('not-found', '备选版本的素材文件不可用，请重新选择')
      checked.add(source.asset)
      signal.throwIfAborted()
    }
    cut = editCut(cut, { type: 'replaceTake', clip: clip.id, source, inFrame: inPointIn(clip, source, cut.fps) })
    if (clip.source) comparisons.push({ frame, before: clip.source, after: source })
    points.push({ frame, end: frame + clip.frames, item: clip.id, label: `仅此处改用「${label}」，原剪点和时长不变` })
  }
  return {
    cut,
    points,
    comparisons,
    notices: [`只固定所选 ${points.length} 处的已有版本，不切换画布与其他剪辑。请复核原声、关联批注及受影响的导出。`],
  }
}

/** Re-resolve handles against this snapshot; neither the model nor the page supplies sources or replacement text. */
export async function rework(input: ProductionInput, op: ReworkOp): Promise<ProductionResult> {
  const { doc, episode, cut, offering, signal } = input
  signal.throwIfAborted()
  const report = reworkReport(doc, episode, cut, offering, op.root)
  switch (op.action) {
    case 'inspect':
      return inspect(report, cut.id)
    case 'replace':
      return replace(input, report, op.picks)
    case 'captions':
      return captions(input, report, op.ids)
    case 'voice': {
      const lines = selected(report.cues, op.ids)
      const points = lines.map(({ id, speaker, text, start, frames }) => ({
        frame: start,
        end: start + frames,
        ...(cut.captions.some((item) => item.id === id) && { item: id }),
        label: `${privateText.test(speaker) ? '角色' : speaker} · ${privateText.test(text) ? '对白' : text.slice(0, 56)} · ${frames} 帧`,
      }))
      return {
        points,
        notices: [
          `已核对 ${lines.length} 句待配台词。下一步仅为所选台词准备配音候选，按角色设定核对方案与费用后再生成；未发送、计费或覆盖录音。`,
        ],
      }
    }
  }
}
