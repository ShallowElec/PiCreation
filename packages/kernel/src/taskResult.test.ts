import { expect, it } from 'vitest'
import { exportIntentKey, exportIntentWarnings } from './shared/exportIntent'
import type { FilmExport } from './shared/film'
import { exportCheck, inspectionIssue, reviewedResult, taskResult } from './taskResult'

const tail = { code: 'black', start: 49.25, end: 49.5, message: '检测到黑场，请确认是否为创作意图' } as const
const record: FilmExport = {
  id: 'delivery',
  name: '雨夜',
  cutId: 'final',
  created: 1,
  video: { kind: 'video', asset: 'a'.repeat(64) + '.mp4', name: '雨夜' },
  frames: 1188,
  fps: 24,
  audio: true,
  stills: [],
  black: [{ start: tail.start, end: tail.end }],
  warnings: [tail],
}
const accepted = new Set([exportIntentKey('first', record, tail)!])
const review = (output = record, episode = 'first') => inspectionIssue(exportCheck(episode, output), accepted)

it('recognizes the six-frame fade in the same file, not another interval, episode, version, asset or clock', () => {
  expect(exportIntentWarnings(record)).toEqual([tail])
  expect(review({ ...record, name: '再导一次', id: 'again', warnings: [] })).toBeUndefined()
  expect(review({ ...record, black: [], warnings: [{ ...tail, start: 49.249 }] })).toContain('黑场')
  expect(review(record, 'second')).toContain('黑场')
  expect(review({ ...record, cutId: 'draft' })).toContain('黑场')
  expect(review({ ...record, video: { ...record.video, asset: 'b'.repeat(64) + '.mp4' } })).toContain('黑场')
  expect(review({ ...record, fps: 48, frames: 2376 })).toContain('黑场')
  expect(review({ ...record, range: { start: 24, end: 1212 } })).toContain('黑场')
})

it('keeps what else was noted at the end of a turn when the person decides on its film', () => {
  const check = {
    ...exportCheck('first', record),
    issue: '转场偏快',
    program: { episodeId: 'first', cutId: 'final', whole: true, stamp: '1' },
  }
  const evidence = { summary: { text: '改好了', tools: [] }, checks: new Map([['film', check]]), notes: ['旧的提醒'] }
  const { notes } = reviewedResult(evidence, true, accepted, ['旧的提醒', '没有执行「生成」'])
  expect(notes).toEqual(['没有执行「生成」'])
})

it('preserves distinct edges on the same frames and filters only findings inside the reviewed segment', () => {
  const side = { code: 'black-border', start: 1, end: 2, message: '左侧黑边' } as const
  const other = { ...side, message: '右侧黑边' }
  const output = { ...record, range: { start: 96, end: 1284 }, warnings: [side, other, tail] }
  const both = new Set([exportIntentKey('first', output, side)!, exportIntentKey('first', output, tail)!])
  const issue = (start: number, end: number) => inspectionIssue(exportCheck('first', output, { start, end }), both)
  expect(issue(120, 121)).toContain('右侧黑边')
  expect(issue(144, 1284)).toBeUndefined()
  expect(issue(96, 120)).toBeUndefined()
  expect(inspectionIssue(exportCheck('first', output), both)).toContain('右侧黑边')
})

it('surfaces the next unresolved finding without changing the measured export or forgiving incomplete checks', () => {
  const silence = { code: 'silence', start: 1, end: 3, message: '长静音' } as const
  const drift = { code: 'duration-drift', message: '时长不符' } as const
  const check = exportCheck('first', { ...record, warnings: [tail, silence, drift] })
  const answers = new Set(accepted)
  expect(inspectionIssue(check, answers)).toContain('长静音')
  answers.add(exportIntentKey('first', record, silence)!)
  expect(inspectionIssue(check, answers)).toContain('时长不符')
  answers.clear()
  expect(inspectionIssue(check, answers)).toContain('黑场')
})

it.each(['duration-drift', 'incomplete-media', 'visual-unchecked', 'caption-size', 'caption-height'] as const)(
  'does not convert %s into a creative choice even when a project gives it the accepted message and interval',
  (code) => {
    const warning = { ...tail, code }
    expect(exportIntentKey('first', record, warning)).toBeUndefined()
    expect(review({ ...record, warnings: [tail, warning] })).toBeDefined()
  },
)

it('reports an intentional-looking transition as a draft note, never as evidence of an export', () => {
  const points = [{ frame: 204, reason: '请确认色彩变化', transition: 'colour' as const }]
  const program = { episodeId: 'first', cutId: 'final', whole: true, stamp: 'rough', points }
  const check = { scope: 'programme', issue: '第 205 帧：请确认色彩变化', program }
  const checks = new Map([[check.scope, check]])
  expect(taskResult({ text: '初剪已保存。', tools: [] }, true, checks)).toMatchObject({
    outcome: 'done',
    reply: '初剪已保存。',
    notes: [expect.stringContaining(check.issue)],
  })
  expect(taskResult({ text: '已导出。', tools: [] }, true, checks).outcome).toBe('unverified')
  expect(taskResult({ text: '已检查。', tools: [] }, false, checks).outcome).toBe('unverified')
})

it('does not excuse an independent review concern when the owner confirms the colour change', () => {
  const check = { scope: 'cut', exportId: 'movie', reviewPoints: [{ frame: 5, reason: '冷暖变化', intentKey: 'key' }] }
  const checks = new Map([[check.scope, check]])
  const result = (text: string) => taskResult({ text, tools: [] }, true, checks, new Set(['key']))
  expect(result('[unverified] 第 6 帧：冷暖变化').outcome).toBe('done')
  expect(result('[unverified] 第 6 帧：冷暖变化，结尾没有画面').outcome).toBe('unverified')
})

it('reopens an earlier cut on revocation and never forgets a measurement that is still missing', () => {
  const check = exportCheck('first', record)
  check.reviewPoints = [
    { frame: 7, reason: '亮度变化', intentKey: 'early' },
    { frame: 50, reason: '色彩变化', intentKey: 'late' },
  ]
  check.reviewBlocker = '未实测'
  const answers = new Set(accepted)
  const result = () => taskResult({ text: '已导出', tools: [] }, true, new Map([[check.scope, check]]), answers)
  answers.add('early')
  expect(result().message).toContain('第 51 帧')
  answers.add('late')
  expect(result()).toMatchObject({ outcome: 'unverified', message: '未实测' })
  answers.delete('early')
  expect(result().message).toContain('第 8 帧')
  answers.clear()
  expect(result().message).toContain('黑场')
})

it('reconciles only a prior echo of the confirmed finding and restores it on revocation', () => {
  const check = exportCheck('first', record)
  const checks = new Map([[check.scope, check]])
  const result = (text: string) => taskResult({ text, tools: [] }, true, checks, accepted)
  expect(result(`[unverified] ${inspectionIssue(check)}`).outcome).toBe('done')
  const text = '[unverified] 已导出，最后6帧为确认过的淡黑。'
  expect(result(text).outcome).toBe('done')
  expect(taskResult({ text, tools: [] }, true, checks, new Set())).toMatchObject({ outcome: 'unverified', exportId: record.id })
  expect(result('[unverified] 最后7帧为确认过的淡黑').outcome).toBe('unverified')
  expect(result('[unverified] 片尾黑场，开场对白仍未核对。').outcome).toBe('unverified')
  expect(result('[partial] 片尾黑场').outcome).toBe('partial')
  expect(result('[waiting] 片尾黑场').outcome).toBe('waiting')
  const failure = { name: 'handoff_cut', label: '交付', isError: true }
  expect(taskResult({ text, tools: [failure] }, true, checks, accepted).outcome).toBe('partial')
  checks.set('review', { ...check, scope: 'review', issue: '尚未获准查看画面' })
  expect(result(text)).toMatchObject({ outcome: 'unverified', message: '尚未获准查看画面' })
})
