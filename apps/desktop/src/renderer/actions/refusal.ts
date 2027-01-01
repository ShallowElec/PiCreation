/** What the kernel's refusals say to the user. */
import type { Outcome } from '@picreation/core'
import type { Declined } from '@picreation/kernel/shared/calls/document'
import { stepName } from './stepName'

/**
 * The kernel's refusals of what a write leaves that are worded for the user, by their opening: a node's params, named
 * by its type (`invalidParams`), and a picture's steps' settings (`invalidSettings`).
 */
const WORDED = /^[^：]*(参数|设置)无效：/

/** Why 撤销 on a notice took nothing back: the step it names is no longer the one undo would take back. */
export const STEP_BY_STEP = '之后又改过项目，请用工具栏的「撤销」逐步撤销'
/** The same of 重做. */
export const NOT_REDONE = '之后又改过项目，未重做'

/** Whether a command made of the project at revision `rev` was refused though it may fit what the project is by now. */
export const isOutdated = (outcome: { code: string; rev: number }, rev: number): boolean =>
  outcome.code === 'stale' || (outcome.code === 'failed' && outcome.rev > rev)

/** A failure in words for the user, of `travel` where it differs; the core's own messages are for developers and stay in the log. */
export function explain(outcome: Extract<Outcome | Declined, { ok: false }>, travel: '撤销' | '重做' = '撤销'): string {
  if (outcome.code === 'invalid_args' && WORDED.test(outcome.message)) return outcome.message
  // A command of the app that refuses says why in the user's words, such as of a version that is gone by now.
  if (outcome.code === 'failed' && /\p{Script=Han}/u.test(outcome.message)) return outcome.message
  if (outcome.code === 'stale') return '项目刚被改过，请再试一次'
  if (outcome.code === 'other_step') return travel === '撤销' ? STEP_BY_STEP : NOT_REDONE
  if (outcome.code === 'conflict') {
    const step = stepName(outcome.label ?? '')
    return outcome.held ? `没有撤销${step}：卡片有生成的图片或正在生成，已保留` : `无法${travel}${step}：之后有人改过同一处`
  }
  if (outcome.code === 'denied') return `没有权限：${outcome.message}`
  // The call itself failed, which `send` has put into words.
  if (outcome.rev < 0) return outcome.message
  console.warn('[command]', outcome.code, outcome.message)
  return '操作未生效，请重试'
}
