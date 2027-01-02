import { equal } from '@picreation/core'
import {
  LEARNING_LIMIT,
  learningItemSchema,
  type LearningChange,
  type LearningEntry,
  type LearningItem,
  type LearningState,
} from '@picreation/kernel/shared/learning'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { useCallback, useEffect, useState } from 'react'
import { wordsOf } from '../../../shared/failure'
import { api } from '../../bridge'
import { isEnter } from '../../keys'
import { dateTime } from '../../labels'
import { useStay } from '../../modal'
import { useBackTo } from '../../places/stepIn'
import { useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { Switch } from '../../ui/inputs'
import { Row } from './primitives'
import './learning.css'

const RESET = '会清空旧对话上下文，保留消息和回执，不会撤回已发给模型的内容。'
const KIND = { memory: '记忆', skill: '技能' }

type Draft = LearningItem | LearningEntry

function itemOf(entry: Draft): LearningItem {
  const { kind, text } = entry
  return kind === 'memory' ? { kind, text } : { kind, text, name: entry.name, description: entry.description }
}

/** The draft stays separate from incoming snapshots, even when the entry has disappeared. */
function Editor({
  initial,
  current,
  disabled,
  saving,
  error,
  cancel,
  save,
}: {
  initial: Draft
  current: LearningEntry | undefined
  disabled: boolean
  saving: boolean
  error: string | undefined
  cancel(): void
  save(change: LearningChange): void
}) {
  const [item, setItem] = useState(() => itemOf(initial))
  const [invalid, setInvalid] = useState<string>()
  const changed = 'id' in initial && !equal(initial, current)
  const keep = () => {
    if (saving || !equal(itemOf(initial), item)) toast('请先保存或取消编辑')
    else cancel()
  }
  useStay(keep)
  useBackTo('learning', keep)
  const submit = () => {
    if (disabled) return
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
      {changed && (
        <div role="alert">
          {current ? (
            <>
              这条{name}已更新。请核对最新内容，再决定是否用草稿覆盖：
              {current.kind === 'skill' && (
                <div>
                  {current.name} · {current.description}
                </div>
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
        <button className={disabled ? 'btn' : 'btn primary'} disabled={disabled} onClick={submit}>
          {saving ? '正在保存…' : changed ? (current ? '确认覆盖' : `另存为新${name}`) : `保存${name}`}
        </button>
      </div>
    </div>
  )
}

/** Only this project and principal's settings page holds the private text. No shared activity event carries it. */
export function Learning({ store, documentId }: { store: Store; documentId: string }) {
  const [state, setState] = useState<LearningState>()
  const [reading, setReading] = useState(true)
  const [readError, setReadError] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()
  const [editing, edit] = useState<Draft>()
  const [forget, ask] = useState<{ id: string; revision: number }>()
  const [reload, setReload] = useState(0)
  const refresh = useCallback(() => setReload((n) => n + 1), [])
  const online = useStore(store, (s) => s.online)
  const ended = useStore(store, (s) => s.agent?.receipts[0]?.turn)
  // A focus or end-of-turn refresh can race a save. Never show its earlier revision over the result.
  const receive = (next: LearningState) => setState((last) => (last && last.revision > next.revision ? last : next))
  useEffect(() => {
    if (!online) return
    let active = true
    setReading(true)
    window.addEventListener('focus', refresh)
    void api.agentLearning(documentId).then(
      (next) => {
        if (!active) return
        receive(next)
        setReadError(undefined)
        setReading(false)
      },
      (cause: unknown) => {
        if (!active) return
        setReadError(wordsOf(cause, '无法读取记忆与技能').message)
        setReading(false)
      },
    )
    return () => {
      active = false
      window.removeEventListener('focus', refresh)
    }
  }, [documentId, online, ended, reload, refresh])

  const notice = readError ?? state?.warning
  const disabled = !online || reading || !!notice || saving
  const change = async (request: LearningChange) => {
    if (!state || disabled) return
    setSaving(true)
    setError(undefined)
    try {
      receive(await api.agentLearn(documentId, state.revision, request))
      edit(undefined)
      ask(undefined)
    } catch (cause) {
      setError(wordsOf(cause, '未能保存，请重试').message)
      if (cause instanceof KernelError && cause.code === 'conflict') refresh()
    } finally {
      setSaving(false)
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
  const memories = state.entries.filter((entry) => entry.kind === 'memory').length
  const skills = state.entries.length - memories
  const locked = disabled || !!editing
  const remove = forget?.revision === state.revision ? forget.id : undefined
  const begin = (initial?: Draft) => {
    setError(undefined)
    ask(undefined)
    edit(initial)
  }
  const confirm = (id: string) => {
    setError(undefined)
    ask({ id, revision: state.revision })
  }
  return (
    <>
      {status}
      <Row
        label="允许小派学习"
        note="开启后，小派会记住你在此项目中的偏好和验证过的做法，对话时会把相关内容发给所选模型。开启不代表永久授权。"
        detail={<small>关闭、修改或忘记{RESET}任务正在使用记忆时，请先停止小派或等任务完成。</small>}
      >
        <Switch
          checked={state.enabled}
          label="允许小派学习"
          disabled={locked}
          onChange={(enabled) => {
            ask(undefined)
            void change({ op: 'enable', enabled })
          }}
        />
      </Row>
      {error && !editing && !remove && <Row label="未能保存" note={<span role="alert">{error}</span>} />}
      <Row
        label={state.entries.length ? '已保存' : '还没有记忆或技能'}
        note={`记忆 ${memories}/${LEARNING_LIMIT} · 技能 ${skills}/${LEARNING_LIMIT}${state.enabled ? '' : ' · 关闭后仍可管理'}`}
      >
        <button className="link" disabled={locked || memories >= LEARNING_LIMIT} onClick={() => begin({ kind: 'memory', text: '' })}>
          添加记忆
        </button>
        <button
          className="link"
          disabled={locked || skills >= LEARNING_LIMIT}
          onClick={() => begin({ kind: 'skill', name: '', description: '', text: '' })}
        >
          添加技能
        </button>
      </Row>
      {editing && (
        <Editor
          initial={editing}
          current={'id' in editing ? state.entries.find((entry) => entry.id === editing.id) : undefined}
          disabled={disabled}
          saving={saving}
          error={error}
          cancel={() => begin()}
          save={(request) => void change(request)}
        />
      )}
      {state.entries.map((entry) => (
        <Row
          key={entry.id}
          className="learning-entry"
          label={entry.kind === 'memory' ? entry.text : entry.name}
          note={`${KIND[entry.kind]} · ${entry.source === 'agent' ? '小派学习' : '手动保存'} · ${dateTime(entry.updatedAt)}`}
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
                {remove === entry.id && <small role="alert">{error ?? `忘记后无法恢复，且${RESET}`}</small>}
              </>
            )
          }
        >
          {remove === entry.id ? (
            <>
              <button className="link quiet-link" disabled={saving} onClick={() => begin()}>
                取消
              </button>
              <button className="link bad" disabled={locked} onClick={() => void change({ op: 'forget', id: entry.id })}>
                确认忘记
              </button>
            </>
          ) : (
            <>
              <button className="link" disabled={locked} onClick={() => begin(entry)}>
                修改
              </button>
              <button className="link quiet-link" disabled={locked} onClick={() => confirm(entry.id)}>
                忘记
              </button>
            </>
          )}
        </Row>
      ))}
    </>
  )
}
