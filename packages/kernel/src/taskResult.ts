import type { TurnSummary } from '@picreation/agent'
import type { Receipt } from './shared/agent'
import type { FilmAssessment, FilmGoal } from './shared/creation'
import { exportIntentKey, exportIntentWarnings, exportWarningRange } from './shared/exportIntent'
import { visualRisk, type ExportWarning, type FilmExport } from './shared/film'
import type { FilmIssue } from './shared/filmExport'

interface Finding {
  code: ExportWarning['code']
  message: string
  range?: { start: number; end: number }
  key?: string
  blackTail?: number
}

type ReviewEvidence = Pick<NonNullable<FilmAssessment['delivery']>, 'reviewPoints' | 'reviewBlocker'>

/** Reported by the local tool, never inferred from the model's claim that a file was written. */
export interface Inspection extends ReviewEvidence {
  scope: string
  exportId?: string
  /** A failed check, not a creative choice. */
  issue?: string
  /** A local event review of this cut, not a finding about another version or a historical file. */
  program?: {
    episodeId: string
    cutId: string
    whole: boolean
    stamp: string
    points?: NonNullable<FilmGoal['review']>['findings'][number]['points']
  }
  /** The first blocker from a whole-timeline preflight, never a review of an export. */
  blockedCut?: { episode: string; cut: string; error: FilmIssue }
  name?: string
  findings?: Finding[]
}

export function inspectionIssue(check: Inspection, accepted?: ReadonlySet<string>): string | undefined {
  if (check.issue) return check.issue
  const finding = check.findings?.find(({ code, key }) => code !== 'encoder' && (!key || !accepted?.has(key)))
  if (finding) return `「${check.name}」${finding.message}`
  return reviewIssue(check, accepted)
}

export function reviewIssue(check: ReviewEvidence, accepted?: ReadonlySet<string>): string | undefined {
  const point = check.reviewPoints?.find((p) => !p.intentKey || !accepted?.has(p.intentKey))
  return point ? `第 ${point.frame + 1} 帧：${point.reason}` : check.reviewBlocker
}

/** Only another check of the same output can clear this finding. A clean trailer cannot clear a problem in the feature. */
export function exportCheck(episodeId: string, record: FilmExport, range?: { start: number; end: number }): Inspection {
  const { cutId, id: exportId, video, fps, frames } = record
  const origin = record.range?.start ?? 0
  const { start, end } = range ?? { start: origin, end: origin + frames }
  // Viewing an older, clean file is not the same as replacing the deliverable.
  const scope = JSON.stringify(
    range
      ? ['review', episodeId, exportId, start, end]
      : ['export', episodeId, cutId, start, end, fps, video.width, video.height, video.asset.split('.').at(-1)],
  )
  const findings: Finding[] = []
  const warnings = exportIntentWarnings(record)
  warnings.sort((a, b) => Number(visualRisk(b.code)) - Number(visualRisk(a.code)))
  for (const warning of warnings) {
    const measured = exportWarningRange(record, warning)
    if (measured && (measured.start >= end || measured.end <= start)) continue
    const key = exportIntentKey(episodeId, record, warning)
    findings.push({
      code: warning.code,
      message: warning.message || '成片有待核对的提示。',
      ...(measured && { range: measured }),
      ...(key && { key }),
      ...(warning.code === 'black' && measured?.end === origin + frames && { blackTail: measured.end - measured.start }),
    })
  }
  return { scope, exportId, ...(findings.length && { name: record.name, findings }) }
}

/** An earlier reply may just repeat needsReview. Any additional concern remains the model's own check. */
function echoesDecision(reply: string, checks?: ReadonlyMap<string, Inspection>, accepted?: ReadonlySet<string>): boolean {
  if (!checks || !accepted?.size) return false
  const text = reply
    .trim()
    .replace(/^已(?:经)?导出(?:成片|视频)?[，,。]\s*/u, '')
    .replace(/[。.!！]+$/u, '')
  const tail =
    /^(?:片尾|结尾|最后)(?:(\d+)帧)?(?:是|为|有)?(?:已?确认(?:过)?的)?(?:淡黑|黑场|黑屏|淡出至黑)(?:[，,]?(?:请确认(?:是否为创作意图)?|待确认|待复核))?$/u.exec(
      text.replace(/\s+/gu, ''),
    )
  for (const check of checks.values()) {
    for (const point of check.reviewPoints ?? []) {
      if (!point.intentKey || !accepted.has(point.intentKey)) continue
      const reason = point.reason.replace(/[。.!！]+$/u, '')
      if (text === reason || text === `第 ${point.frame + 1} 帧：${reason}`) return true
    }
    for (const finding of check.findings ?? []) {
      if (!finding.key || !accepted.has(finding.key)) continue
      const message = finding.message.replace(/[。.!！]+$/u, '')
      if (text === message || text === `「${check.name}」${message}`) return true
      if (tail && finding.blackTail && (!tail[1] || Number(tail[1]) === finding.blackTail)) return true
    }
  }
  return false
}

type Result = Pick<Receipt, 'outcome' | 'message' | 'notes' | 'reply' | 'exportId'>

/** A stopped model, a request for input and a delivered project are different events. */
export function taskResult(
  summary: Pick<TurnSummary, 'text' | 'tools'>,
  wrote: boolean,
  checks?: ReadonlyMap<string, Inspection>,
  accepted?: ReadonlySet<string>,
): Result {
  let inspection: Inspection | undefined
  let issue: string | undefined
  let draftNote: string | undefined
  if (checks)
    for (const check of checks.values()) {
      // A successful edit can leave an artistic choice for the person. It is not a failed export.
      if (wrote && check.issue && check.program?.points?.length && check.program.points.every((p) => p.transition)) {
        draftNote ??= check.issue
        continue
      }
      issue = inspectionIssue(check, accepted)
      if (check.exportId || issue) inspection = check
      if (issue) break
    }
  const marker = /^\[(waiting|partial|unverified)\]\s*/u.exec(summary.text.trimStart())
  const reply = marker ? summary.text.trimStart().slice(marker[0].length) : summary.text
  const stated = marker?.[1]
  const answer = { reply, ...(inspection?.exportId && { exportId: inspection.exportId }) }
  if (issue) return { ...answer, outcome: 'unverified', message: issue }
  if (draftNote && inspection?.exportId) return { ...answer, outcome: 'unverified', message: draftNote }
  if (stated === 'unverified' && !echoesDecision(reply, checks, accepted)) return { ...answer, outcome: 'unverified' }
  if (stated === 'waiting') return { ...answer, outcome: 'waiting' }
  if (stated === 'partial') return { ...answer, outcome: 'partial' }

  // Older models can ask a clarifying question without a status marker. A suggestion after a completed edit isn't a blocker.
  const needsInput =
    /(?:^|[。！!\n])\s*(?:请(?:把|将|提供|补充|上传|选择|告诉|粘贴|贴出|贴上|确认|发给)|能否提供|请问|(?:please (?:provide|send|paste|upload|specify|choose|confirm)|could you (?:provide|share|send|paste|upload))\b)/iu
  if (!wrote && !inspection?.exportId && (needsInput.test(reply) || /[?？]\s*$/u.test(reply))) return { ...answer, outcome: 'waiting' }

  // Reading back the project is not a successful retry of a refused write. A later success of that tool is.
  let failures: Map<string, string> | undefined
  for (const tool of summary.tools) {
    if (tool.isError) (failures ??= new Map()).set(tool.name, tool.label)
    else failures?.delete(tool.name)
  }
  const failed = failures?.values().next().value
  if (failed) {
    const kept = wrote || !!inspection?.exportId
    return {
      ...answer,
      outcome: kept ? 'partial' : 'error',
      message: `「${failed}」没做成${kept ? '，做好的部分已经保留。' : '。可以重试，或者换个说法再说一遍。'}`,
    }
  }
  if (
    !inspection?.exportId &&
    /(?:已(?:经)?(?:成功)?导出(?:了|完成|成片|视频|到|为|[，。！\s])|导出(?:成功|完成)|\b(?:successfully exported|export completed)\b)/iu.test(
      reply,
    )
  )
    return { ...answer, outcome: 'unverified', message: '它说导出了，但没有找到这次的成片。请看看导出结果。' }
  if (draftNote) return { ...answer, outcome: 'done', notes: [`剪辑里有一处要你看看：${draftNote}`] }
  return { ...answer, outcome: 'done' }
}

/** What a turn's result went by, and the notes it came with. */
export interface Evidence {
  summary: Pick<TurnSummary, 'text' | 'tools'>
  checks: ReadonlyMap<string, Inspection>
  notes: readonly string[] | undefined
}

/** The result by what the person has decided since, with those of the turn's `notes` that it did not come with. */
export function reviewedResult(
  { summary, checks, notes: came }: Evidence,
  wrote: boolean,
  accepted: ReadonlySet<string>,
  notes: readonly string[] = [],
) {
  const result = taskResult(summary, wrote, checks, accepted)
  const all = [...(result.notes ?? []), ...notes.filter((note) => !came?.includes(note))]
  return all.length ? { ...result, notes: all } : result
}
