import { equal } from '@picreation/core'
import {
  LEARNING_LIMIT,
  learningItemSchema,
  type LearningChange,
  type LearningEntry,
  type LearningItem,
} from '@picreation/kernel/shared/learning'
import { useState } from 'react'
import { countsOf, MemoryScope, MemorySuggestion, SCOPE } from '../../agent/Memory'
import { useLearning } from '../../agent/useLearning'
import { isEnter } from '../../keys'
import { dateTime } from '../../labels'
import { useStay } from '../../modal'
import { useBackTo } from '../../places/stepIn'
import { type Store } from '../../store'
import { toast } from '../../toast'
import { Switch } from '../../ui/inputs'
import { Chip } from '../../ui/labels'
import { Row } from './primitives'
import './learning.css'

const RESET = '会清空旧对话上下文，保留消息和回执，不会撤回已发给模型的内容。'
const KIND = { memory: '记忆', skill: '技能' }
const ENABLE = '在此项目使用记忆与技能'
const OBSERVE = '小派会留意你标记的「喜欢」和手动调整，同一偏好出现至少 5 次才会问你，点「记住」才保存。'

function sourceOf(entry: LearningEntry) {
  if (entry.via === 'chat') return '你在对话中说的'
  if (entry.via === 'suggestion') return '你确认的偏好'
  return entry.source === 'agent' ? '小派保存的' : '你保存的'
}

type Draft = LearningItem | LearningEntry

function itemOf(entry: Draft): LearningItem {
  const { kind, text } = entry
  return kind === 'memory'
    ? { kind, text, scope: entry.scope ?? 'project' }
    : { kind, text, name: entry.name, description: entry.description }
}

/** The draft stays separate from incoming snapshots, even when the entry has disappeared. */
function Editor({
  initial,
  current,
  counts,
  disabled,
  saving,
  error,
  cancel,
  save,
}: {
  initial: Draft
  current: LearningEntry | undefined
  counts: ReturnType<typeof countsOf>
  disabled: boolean
  saving: boolean
  error: string | undefined
  cancel(): void
  save(change: LearningChange): void
}) {
  const [item, setItem] = useState(() => itemOf(initial))
  const [invalid, setInvalid] = useState<string>()
  const changed = 'id' in initial && !equal(initial, current)
  const scope = item.kind === 'memory' ? (item.scope ?? 'project') : 'skill'
  const full = counts[scope] >= LEARNING_LIMIT && (!current || (current.kind === 'memory' && (current.scope ?? 'project') !== scope))
  const keep = () => {
    if (saving || !equal(itemOf(initial), item)) toast('请先保存或取消编辑')
    else cancel()
  }
  useStay(keep)
  useBackTo('learning', keep)
  const submit = () => {
    if (disabled || full) return
    const parsed = learningItemSchema.safeParse(item)
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0]
      setInvalid(
        field === 'name'
          ? '技能名称限 1–40 个汉字、英文字母、数字、下划线或连字符'
          : field === 'description'
            ? '请用一句话写明使用场景，最多 120 字'
            : item.kind === 'memory'
              ? '记忆只写一行，长度为 1–160 字'
              : '请输入技能正文，最多 3000 字',
      )
      return
    }
    setInvalid(undefined)
    save({ op: 'save', ...(current && { id: current.id }), item: parsed.data })
  }
  const name = KIND[item.kind]
  return (
    <div className="pref learning-editor" role="group" aria-label={`${'id' in initial ? '修改' : '添加'}${name}`}>
      {item.kind === 'skill' && (
        <>
          <label>
            技能名称
            <input
              autoFocus
              autoComplete="off"
              disabled={saving}
              aria-label="技能名称"
              placeholder="最多 40 字，可用汉字、字母、数字、下划线和连字符"
              value={item.name}
              onChange={(e) => setItem({ ...item, name: e.target.value })}
            />
          </label>
          <label>
            使用场景
            <input
              autoComplete="off"
              disabled={saving}
              aria-label="使用场景"
              placeholder="用一句话说明何时使用，最多 120 字"
              value={item.description}
              onChange={(e) => setItem({ ...item, description: e.target.value })}
            />
          </label>
        </>
      )}
      <label>
        {item.kind === 'memory' ? '记忆内容' : '技能正文'}
        <textarea
          autoFocus={item.kind === 'memory'}
          autoComplete="off"
          disabled={saving}
          rows={item.kind === 'memory' ? 2 : 6}
          aria-label={item.kind === 'memory' ? '记忆内容' : '技能正文'}
          placeholder={item.kind === 'memory' ? '写一条创作偏好，单行最多 160 字' : '写下验证过的做法，最多 3000 字'}
          value={item.text}
          onChange={(e) => setItem({ ...item, text: e.target.value })}
          onKeyDown={(e) => {
            if (item.kind !== 'memory' || !isEnter(e) || e.nativeEvent.keyCode === 229) return
            e.preventDefault()
            if (!e.repeat && !changed) submit()
          }}
        />
      </label>
      {item.kind === 'memory' && (
        <MemoryScope value={item.scope ?? 'project'} disabled={saving} pick={(scope) => setItem({ ...item, scope })} />
      )}
      {full && (
        <small role="status">{item.kind === 'skill' ? '技能已满，请先删除一条。' : '这个范围的记忆已满，请换个范围或先删除一条。'}</small>
      )}
      {changed && (
        <div role="alert">
          {current ? (
            <>
              这条{name}已更新。请核对最新内容，再决定是否用草稿覆盖：
              {current.kind === 'skill' ? (
                <div>
                  {current.name}：{current.description}
                </div>
              ) : (
                <Chip>{SCOPE[current.scope ?? 'project']}</Chip>
              )}
              <div className="learning-body">{current.text}</div>
            </>
          ) : (
            `原${name}已被忘记，草稿可另存为新${name}。`
          )}
        </div>
      )}
      <small>{current ? `修改${RESET}` : '请勿填写密钥、授权信息或聊天原文。'}</small>
      {(invalid || error) && (
        <span role="alert" className="bad">
          {invalid || error}
        </span>
      )}
      <div className="pref-control">
        <button className="link quiet-link" disabled={saving} onClick={cancel}>
          取消
        </button>
        <button className={disabled || full ? 'btn' : 'btn primary'} disabled={disabled || full} onClick={submit}>
          {saving ? '正在保存…' : changed ? (current ? '确认覆盖' : `另存为新${name}`) : `保存${name}`}
        </button>
      </div>
    </div>
  )
}

export function Learning({ store }: { store: Store }) {
  const { state, online, reading, readError, notice, saving, disabled, refresh, change, error, clearError } = useLearning(store)
  const [editing, edit] = useState<Draft>()
  const [forget, ask] = useState<{ id: string; revision: number }>()
  const save = async (request: LearningChange) => {
    if (await change(request)) {
      edit(undefined)
      ask(undefined)
    }
  }
  const status = !online ? (
    <Row label="连接已断开，重新连接后可管理记忆与技能。" />
  ) : notice ? (
    <Row label={readError ? '读取记忆与技能失败' : '记忆与技能暂时只读'} note={<span role="alert">{notice}</span>}>
      <button className="link" disabled={reading} onClick={refresh}>
        重新读取
      </button>
    </Row>
  ) : null
  if (!state) return status ?? <Row label="正在读取记忆与技能…" />
  const counts = countsOf(state)
  const full = counts.personal >= LEARNING_LIMIT && counts.project >= LEARNING_LIMIT
  const locked = disabled || !!editing
  const remove = forget?.revision === state.revision ? forget.id : undefined
  const begin = (initial?: Draft) => {
    clearError()
    ask(undefined)
    edit(initial)
  }
  const confirm = (id: string) => {
    clearError()
    ask({ id, revision: state.revision })
  }
  const enable = (enabled: boolean) => {
    ask(undefined)
    void save({ op: 'enable', enabled })
  }
  return (
    <>
      {status}
      <Row
        label={ENABLE}
        note={
          state.projectOnly
            ? '当前仅使用项目记忆和技能，相关内容会随提问发给所选模型平台。不会发送个人记忆，也不会观察你的偏好。'
            : `开启后，小派可以使用个人记忆、项目记忆和技能，相关内容会随提问发给所选模型平台。${OBSERVE}`
        }
        detail={
          <>
            <small>关闭后不再观察或发送记忆。你仍可在这里管理，也能说「记住，…」直接保存为个人记忆。</small>
            <details>
              <summary>关闭或修改后会怎样？</summary>
              <small>关闭、修改或删除{RESET}任务正在使用记忆时，请先停止小派或等任务完成。</small>
            </details>
          </>
        }
        className="learning-use"
      >
        <Switch checked={state.enabled} label={ENABLE} disabled={locked} onChange={enable} />
      </Row>
      {state.projectOnly && (
        <Row label="使用个人记忆并观察偏好" note={`同意后，相关个人记忆也会随提问发给所选模型平台。${OBSERVE}`}>
          <button type="button" className="btn small" disabled={locked} onClick={() => enable(true)}>
            同意并开启
          </button>
        </Row>
      )}
      {error && !editing && !remove && <Row label="请核对记忆与技能" note={<span role="alert">{error}</span>} />}
      {state.enabled &&
        !state.projectOnly &&
        state.suggestions?.map((suggestion) => (
          <div className="pref learning-ask" key={suggestion.id}>
            <MemorySuggestion suggestion={suggestion} counts={counts} disabled={locked} save={(request) => void save(request)} />
          </div>
        ))}
      <Row
        label={state.entries.length ? '已保存' : '还没有记忆或技能'}
        note={
          <span className="learning-counts">
            <Chip>
              个人记忆 {counts.personal}/{LEARNING_LIMIT}
            </Chip>
            <Chip>
              项目记忆 {counts.project}/{LEARNING_LIMIT}
            </Chip>
            <Chip>
              技能 {counts.skill}/{LEARNING_LIMIT}
            </Chip>
          </span>
        }
      >
        <button className="link" disabled={locked || full} onClick={() => begin({ kind: 'memory', scope: 'personal', text: '' })}>
          添加记忆
        </button>
        <button
          className="link"
          disabled={locked || counts.skill >= LEARNING_LIMIT}
          onClick={() => begin({ kind: 'skill', name: '', description: '', text: '' })}
        >
          添加技能
        </button>
      </Row>
      {editing && (
        <Editor
          initial={editing}
          counts={counts}
          current={'id' in editing ? state.entries.find((entry) => entry.id === editing.id) : undefined}
          disabled={disabled}
          saving={saving}
          error={error}
          cancel={() => begin()}
          save={(request) => void save(request)}
        />
      )}
      {state.entries.map((entry) => (
        <Row
          key={entry.id}
          className="learning-entry"
          label={entry.kind === 'memory' ? entry.text : entry.name}
          note={`${sourceOf(entry)}，${dateTime(entry.updatedAt)} 更新`}
          detail={
            (entry.kind === 'skill' || remove === entry.id) && (
              <>
                {entry.kind === 'skill' && (
                  <>
                    <span>{entry.description}</span>
                    <details>
                      <summary>查看技能正文</summary>
                      <code>private:{entry.name}</code>
                      <div className="learning-body">{entry.text}</div>
                    </details>
                  </>
                )}
                {remove === entry.id && <small role="alert">{error ?? `删除后无法恢复，且${RESET}`}</small>}
              </>
            )
          }
        >
          <Chip>{entry.kind === 'memory' ? SCOPE[entry.scope ?? 'project'] : '项目技能'}</Chip>
          {remove === entry.id ? (
            <>
              <button className="link quiet-link" disabled={saving} onClick={() => begin()}>
                取消
              </button>
              <button className="link bad" disabled={locked} onClick={() => void save({ op: 'forget', id: entry.id })}>
                确认删除
              </button>
            </>
          ) : (
            <>
              <button className="link" disabled={locked} onClick={() => begin(entry)}>
                修改
              </button>
              <button className="link quiet-link" disabled={locked} onClick={() => confirm(entry.id)}>
                删除
              </button>
            </>
          )}
        </Row>
      ))}
    </>
  )
}
