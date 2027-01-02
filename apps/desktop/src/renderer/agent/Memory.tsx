import { LEARNING_LIMIT, type LearningChange, type LearningState } from '@picreation/kernel/shared/learning'
import { useState } from 'react'
import { Choice } from '../canvas/controls'
import './memory.css'

type Scope = Extract<LearningChange, { op: 'accept' }>['scope']
export type MemoryDecision = Extract<LearningChange, { op: 'accept' | 'dismiss' }>
type Suggestion = NonNullable<LearningState['suggestions']>[number]

export const SCOPE = { personal: '个人（跨项目）', project: '仅此项目' }
const scopes = [
  { value: 'personal', label: SCOPE.personal },
  { value: 'project', label: SCOPE.project },
]

export function countsOf({ entries }: LearningState) {
  const counts = { personal: 0, project: 0, skill: 0 }
  for (const entry of entries) counts[entry.kind === 'skill' ? 'skill' : (entry.scope ?? 'project')]++
  return counts
}

export function MemoryScope({ value, disabled, pick }: { value: Scope; disabled: boolean; pick(scope: Scope): void }) {
  return (
    <fieldset className="memory-scope" disabled={disabled}>
      <Choice label="记忆范围" options={scopes} value={value} onChange={(scope) => pick(scope === 'personal' ? 'personal' : 'project')} />
    </fieldset>
  )
}

/** This is a local question, not a message to a model or an answer to one of its tool approvals. */
export function MemorySuggestion({
  suggestion,
  counts,
  disabled,
  save,
}: {
  suggestion: Suggestion
  counts: ReturnType<typeof countsOf>
  disabled: boolean
  save(change: MemoryDecision): void
}) {
  const [scope, pick] = useState<Scope>('personal')
  const full = counts[scope] >= LEARNING_LIMIT
  const { id, text, count } = suggestion
  return (
    <div className="memory-suggestion" role="group" aria-label="待确认的偏好">
      <div>
        <p>你好像{text}，要我记住吗？</p>
        <small>你有 {count} 次做了这样的选择。记住后，相关内容会随提问发给所选模型平台。</small>
      </div>
      <div className="memory-decision">
        <MemoryScope value={scope} disabled={disabled} pick={pick} />
        <button type="button" className="link quiet-link" disabled={disabled} onClick={() => save({ op: 'dismiss', id })}>
          不记
        </button>
        <button
          type="button"
          className={full || disabled ? 'btn small' : 'btn small primary'}
          disabled={disabled || full}
          onClick={() => save({ op: 'accept', id, scope })}
        >
          记住
        </button>
      </div>
      {full && <small role="status">这个范围的记忆已满，请换个范围或在设置里删除一条记忆。</small>}
    </div>
  )
}
