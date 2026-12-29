/** A batch can have effects before its answer grows too large for the model. Never ask it to repeat those effects. */
import { withoutSecrets } from '../said'
import { MAX_TEXT } from './dispatcher'
import type { Overwrites } from './fresh'
import type { ActionAnswer } from './general'
import { publicResult } from './readApp'
import { storeSnapshot } from './readPlumbing'
import type { ToolContext, ToolResult } from './registry'

/** A long tail of skipped lines can by itself overflow the answer. Keep consecutive statuses as inclusive line ranges. */
function overview(answers: ActionAnswer[], handle: string, failedLine: number, reason: string | undefined): string {
  const info = {
    handle,
    total: answers.length,
    ...(failedLine && { failedLine, reason }),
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

export function batchResults(
  ctx: ToolContext,
  answers: (ActionAnswer & { id: string })[],
  failedLine: number,
  conflict?: Overwrites,
): ToolResult {
  // Filter before taking a snapshot or cutting a page: a fragment of a key may not be recognisable as one.
  for (const answer of answers) {
    if (answer.result !== undefined) answer.result = publicResult(answer.status === 'check' ? 'check' : answer.id, answer.result)
    if (answer.reason) answer.reason = withoutSecrets(answer.reason)
    answer.id = withoutSecrets(answer.id)
  }
  // A saved page or a redacted value is not a read of the person's edit.
  const failure = answers[failedLine - 1]
  const complete = conflict?.error.detail && failure?.reason?.endsWith(conflict.error.detail)
  const reread = 'Not changed: read the affected records with read_app before retrying.'
  if (conflict && failure && !complete) failure.reason = `${conflict.error.message}: ${reread}`
  const json = JSON.stringify(answers)
  const paged = json.length > MAX_TEXT
  const reason = failure?.reason
  const clipped = paged && reason && reason.length > 512
  const shown = clipped ? (conflict ? reread : reason.slice(0, 512)) : reason
  const text = paged ? overview(answers, storeSnapshot(ctx, 'batch', json), failedLine, shown) : json
  if (complete && !clipped && !ctx.signal.aborted) conflict.tell()
  return { text, ...(failedLine && { isError: true }) }
}
