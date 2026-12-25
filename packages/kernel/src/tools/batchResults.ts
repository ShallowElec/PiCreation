/** A batch can have effects before its answer grows too large for the model. Never ask it to repeat those effects. */
import { withoutSecrets } from '../said'
import { MAX_TEXT } from './dispatcher'
import type { ActionAnswer } from './general'
import { publicResult } from './readApp'
import { storeSnapshot } from './readPlumbing'
import type { ToolContext, ToolResult } from './registry'

/** A long tail of skipped lines can by itself overflow the answer. Keep consecutive statuses as inclusive line ranges. */
function overview(answers: ActionAnswer[], handle: string, failedLine: number): string {
  const info = {
    handle,
    total: answers.length,
    ...(failedLine && { failedLine, reason: answers[failedLine - 1]!.reason?.slice(0, 512) }),
    read_app: { reads: [{ id: 'batch', args: { handle } }] },
  }
  const text = JSON.stringify({ ...info, statuses: answers.map(({ status }) => status) })
  if (text.length <= MAX_TEXT) return text

  const statusRuns: { status: ActionAnswer['status']; throughLine: number }[] = []
  let room = MAX_TEXT - JSON.stringify(info).length - 64
  let shown = 0
  while (shown < answers.length) {
    const status = answers[shown]!.status
    let throughLine = shown + 1
    while (answers[throughLine]?.status === status) throughLine++
    const run = { status, throughLine }
    room -= JSON.stringify(run).length + 1
    if (room < 0) break
    statusRuns.push(run)
    shown = throughLine
  }
  return JSON.stringify({ ...info, statusRuns, ...(shown < answers.length && { moreStatuses: answers.length - shown }) })
}

export function batchResults(ctx: ToolContext, answers: (ActionAnswer & { id: string })[]): ToolResult {
  // Filter before taking a snapshot or cutting a page: a fragment of a key may not be recognisable as one.
  for (const answer of answers) {
    if (answer.result !== undefined) answer.result = publicResult(answer.status === 'check' ? 'check' : answer.id, answer.result)
    if (answer.reason) answer.reason = withoutSecrets(answer.reason)
    answer.id = withoutSecrets(answer.id)
  }
  const failedLine = answers.findIndex(({ status }) => status === 'failed') + 1
  const json = JSON.stringify(answers)
  return {
    text: json.length <= MAX_TEXT ? json : overview(answers, storeSnapshot(ctx, 'batch', json), failedLine),
    ...(failedLine && { isError: true }),
  }
}
