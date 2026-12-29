import { equal } from '@picreation/core'
import { chooseCut } from '@picreation/kernel/shared/cutChanges'
import type { CutGroup, CutPreview, CutVisit } from '@picreation/kernel/shared/cutDesk'
import type { Box } from '@picreation/kernel/shared/finish'
import { money } from '@picreation/kernel/shared/image'
import {
  reviewPrompt,
  type ReviewHistory,
  type ReviewNote,
  type ReviewNoteAction,
  type ReviewRecord,
  type ReviewTarget,
} from '@picreation/kernel/shared/reviewArchive'
import { playedCut } from '@picreation/kernel/shared/timeline'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { wordsOf } from '../../shared/failure'
import { api } from '../bridge'
import { SidePanel } from '../chrome/SidePanel'
import { Area, Eye, Trash } from '../icons'
import { closesOnEscape } from '../modal'
import { useUnsent } from '../panels'
import { holds, useStore } from '../store'
import { timecode } from './assemble'
import { ChangePlayer } from './ChangePlayer'
import { modelBlock } from './creationJob'
import { toggleChoice } from './DeliveryChoices'
import { EventReview } from './EventReview'
import { finishModel, sendReview, type FinishView } from './finishJob'
import './directorReview.css'

interface Props extends Pick<FinishView, 'store' | 'editor' | 'episode' | 'cut' | 'frame' | 'box' | 'readOnly'> {
  reviewer: string
  length: number
  playing: boolean
  boxing: boolean
  onPause(): void
  onBox?(): void
  onSeek(frame: number, box?: Box): void
  onClose(): void
}

const tabs = ['我的批注', '只看改动', '工程检查'] as const
type Tab = (typeof tabs)[number]
type Draft = Pick<ReviewNote, 'frame' | 'box' | 'text'> & { rev: number; fps: number }

export function DirectorReview(view: Props) {
  const { store, editor, cut, boxing } = view
  const own = useStore(store, (s) => holds(s, 'own'))
  const online = useStore(store, (s) => s.online && !s.paused && !s.closed && !s.signedOut)
  const rev = useStore(store, (s) => s.rev)
  const [tab, select] = useState<Tab>('我的批注')
  if ((boxing || (!own && tab === '工程检查')) && tab !== '我的批注') select('我的批注')
  const blocked = !online
    ? '重新连接后可继续审片。'
    : view.readOnly
      ? '当前剪辑无法读取。'
      : editor.status !== 'saved'
        ? '请先保存剪辑，再查看审片记录。'
        : ''
  return (
    <SidePanel label="审片" name={`审片 · ${cut.name}`} icon={<Eye />} close={view.onClose}>
      <div className="film-studio film-director-review">
        <div className="studio-tabs" role="group" aria-label="审片工具">
          {tabs.map((name) => {
            const check = name === '工程检查'
            if (check && !own) return null
            return (
              <button
                key={name}
                type="button"
                aria-pressed={tab === name}
                {...(check && { 'aria-expanded': tab === name })}
                onClick={() => {
                  if (boxing) view.onBox?.()
                  select(check && tab === name ? '我的批注' : name)
                }}
              >
                {name}
              </button>
            )
          })}
        </div>
        {blocked ? (
          <p role="status">{blocked}</p>
        ) : (
          <Session key={`${rev}:${own}:${store.cuts}`} view={view} tab={tab} own={own} rev={rev} write={() => select('我的批注')} />
        )}
      </div>
    </SidePanel>
  )
}

/** Changing versions or accounts drops the loaded history and any consent. Unsent words stay with their author and cut. */
function Session({ view, tab, own, rev, write }: { view: Props; tab: Tab; own: boolean; rev: number; write(): void }) {
  const { store, reviewer, editor, episode, cut, length, frame, box, boxing, onSeek } = view
  const [target] = useState(() => ({ documentId: store.state.documentId, episodeId: episode.id, cutId: cut.id }))
  const [draft, compose] = useUnsent<Draft | null>(store, `review ${reviewer}`, null)
  const [history, show] = useState<ReviewHistory>()
  const loading = useRef<symbol | undefined>(undefined)
  const written = (result: ReviewHistory) => {
    // An older receipt refresh must not put a deleted or already sent note back in the queue.
    loading.current = undefined
    show(result)
  }
  const [attempt, retry] = useState(0)
  const [error, fail] = useState('')
  const [busy, save] = useState(false)
  const [checked, choose] = useState<string[]>([])
  const [page, turn] = useState(0)
  const { pages, pageIndex, rows } = useMemo(() => {
    const notes = history?.notes ?? []
    const size = 12
    const pages = Math.ceil(notes.length / size)
    const pageIndex = Math.max(0, Math.min(page, pages - 1))
    const end = notes.length - pageIndex * size
    return { pages, pageIndex, rows: notes.slice(Math.max(0, end - size), end).reverse() }
  }, [history, page])
  const { selected, pending, batch } = useMemo(() => {
    const selected = new Set(checked)
    const pending = history?.notes.filter((note) => !note.sent && !note.stale) ?? []
    return { selected, pending, batch: pending.filter((note) => selected.has(note.id)) }
  }, [checked, history])
  const [removing, remove] = useState<string>()
  const [preview, confirm] = useState(false)
  const [notice, tell] = useState('')
  const field = useRef<HTMLTextAreaElement>(null)
  const focusDraft = useRef(false)
  const drawing = useRef(false)
  const receipt = useStore(store, (s) => s.agent?.receipts[0]?.turn)
  const blocked = useStore(store, (s) => (own && !!pending.length ? modelBlock(s) : ''))
  const { principal } = store.state
  const connection = store.cuts
  const current = () => {
    const s = store.state
    return (
      s.online &&
      !s.closed &&
      !s.signedOut &&
      !s.paused &&
      !s.home &&
      s.place.place === 'canvas' &&
      s.workspace === 'edit' &&
      store.cuts === connection &&
      s.documentId === target.documentId &&
      s.rev === rev &&
      principal.id === s.principal.id &&
      principal.account === s.principal.account &&
      holds(s, 'edit') &&
      editor.isCurrent(editor.film)
    )
  }
  useEffect(() => {
    const request = Symbol()
    loading.current = request
    void api.agentReviewHistory(target).then(
      (result) => {
        if (loading.current === request) show(result)
      },
      (reason: unknown) => {
        if (loading.current === request) fail(wordsOf(reason, '未能读取审片记录').message)
      },
    )
    return () => {
      loading.current = undefined
    }
  }, [target, attempt, receipt])

  const here = (text: string): Draft => ({ rev, fps: cut.fps, frame, ...(box && { box }), text })
  useLayoutEffect(() => {
    if (drawing.current && box && !boxing) {
      if (draft?.frame === frame && draft.rev === rev) compose({ ...draft, box })
      focusDraft.current = true
    }
    drawing.current = boxing
    if (focusDraft.current && field.current) {
      field.current.focus()
      focusDraft.current = false
    }
  })
  if ((tab !== '我的批注' || boxing) && preview) confirm(false)
  if (tab === '工程检查') return <EventReview store={store} episode={episode} cut={cut} onSeek={onSeek} />
  if (!history)
    return error ? (
      <div role="alert">
        {error}{' '}
        <button
          type="button"
          onClick={() => {
            fail('')
            retry(attempt + 1)
          }}
        >
          重试读取
        </button>
      </div>
    ) : (
      <p role="status">正在读取审片记录…</p>
    )

  const rework = (group: CutGroup) => {
    const played = playedCut(cut)
    const tracks = { picture: played.clips, overlay: played.overlays, sound: played.sounds, captions: played.captions, cut: undefined }
    let at: number | undefined
    for (const mark of group.marks) {
      at = tracks[mark.track]?.find((item) => item.id === mark.item)?.start
      if (at !== undefined) break
    }
    // The old time may now show an unrelated neighbour. Require a new anchor for removed items.
    if (at !== undefined) onSeek(at)
    compose({ rev: at === undefined ? -1 : rev, fps: cut.fps, frame: at ?? frame, text: `再改「${group.label}」：` })
    focusDraft.current = true
    tell('')
    write()
  }
  if (tab === '只看改动')
    return history.records.length ? (
      <Changes records={history.records} view={view} target={target} drafting={!!draft || busy} onRework={rework} />
    ) : (
      <p>小派的剪辑改动和你的取舍会保存在这里。</p>
    )

  const update = async (action: ReviewNoteAction) => {
    if (busy) return
    fail('')
    tell('')
    save(true)
    try {
      if (!current()) throw new Error('剪辑已变更，请重新确认')
      const result = await api.agentReviewNote(action)
      if (!current()) return
      written(result)
      remove(undefined)
      if (action.action === 'add') {
        compose((value) => (value === draft ? null : value))
        turn(0)
        tell('已记下批注')
      } else choose(checked.filter((id) => !action.ids.includes(id)))
    } catch (reason) {
      fail(wordsOf(reason, '未能保存批注，请重试').message)
    } finally {
      save(false)
    }
  }
  if (preview)
    return (
      <SendNotes
        view={view}
        target={target}
        rev={rev}
        notes={batch}
        current={current}
        onBack={() => confirm(false)}
        onSent={(result) => {
          written(result)
          confirm(false)
          choose([])
          tell('已发送给小派')
        }}
      />
    )
  const anchor = draft ?? here('')
  const stale = anchor.rev !== rev || anchor.frame >= length
  const moved = stale || frame !== anchor.frame || !equal(anchor.box, box)
  const stamp = timecode(anchor.frame, anchor.fps)
  return (
    <>
      <section className="studio-section" aria-label="添加批注">
        <div className="studio-row">
          <strong>仅自己可见</strong>
          {!!length && (
            <time>
              {stamp}
              {anchor.box ? ' · 局部' : ''}
            </time>
          )}
          {view.onBox && (
            <button type="button" aria-pressed={boxing} className="review-box" onClick={view.onBox}>
              <Area />
              {boxing ? '取消框选' : '框选批注'}
            </button>
          )}
        </div>
        {length ? (
          <>
            <textarea
              ref={field}
              aria-label="审片批注"
              rows={2}
              maxLength={4000}
              placeholder={anchor.box ? '框中的地方要怎么改？' : '这处画面或声音要怎么改？'}
              disabled={busy}
              value={anchor.text}
              onFocus={view.onPause}
              onChange={(e) => {
                const text = e.currentTarget.value
                compose(text ? { ...anchor, text } : null)
                tell('')
              }}
            />
            {stale && <p className="studio-warning">原位置已变化，请在当前版本重新选帧。</p>}
            <div className="studio-row">
              {moved && (
                <button type="button" disabled={busy} onClick={() => compose(here(anchor.text))}>
                  {box ? '改用当前选框' : '改到当前帧'}
                </button>
              )}
              {notice && <span role="status">{notice}</span>}
              <button
                type="button"
                className="review-add"
                disabled={busy || boxing || stale || !anchor.text.trim()}
                onClick={() =>
                  void update({
                    ...target,
                    rev,
                    action: 'add',
                    frame: anchor.frame,
                    text: anchor.text.trim(),
                    ...(anchor.box && { box: anchor.box }),
                  })
                }
              >
                记下批注
              </button>
            </div>
          </>
        ) : (
          <p>请先在时间线上添加片段。</p>
        )}
        {error && <p role="alert">{error}</p>}
      </section>
      {!!history.notes.length && (
        <section className="studio-section">
          <div className="studio-row">
            <h4>批注 · {history.notes.length}</h4>
            {own && !!pending.length && (
              <button
                type="button"
                className="link"
                disabled={busy}
                onClick={() => choose(batch.length === pending.length ? [] : pending.map((note) => note.id))}
              >
                {batch.length === pending.length ? '清空选择' : '全选待发送'}
              </button>
            )}
          </div>
          <ol className="studio-list" aria-label="我的批注" key={pageIndex}>
            {rows.map((note) => {
              const time = timecode(note.frame, cut.fps)
              const label = `${time} ${note.text}`
              return (
                <li key={note.id}>
                  <div className="review-note">
                    {own && !note.sent && !note.stale && (
                      <input
                        type="checkbox"
                        aria-label={`选择批注 ${label}`}
                        checked={selected.has(note.id)}
                        disabled={busy}
                        onChange={() => choose(toggleChoice(checked, note.id))}
                      />
                    )}
                    <button
                      className="studio-point"
                      type="button"
                      aria-label={`定位批注 ${label}`}
                      disabled={note.stale}
                      onClick={() => onSeek(note.frame, note.box)}
                    >
                      <time>
                        {note.stale ? `原位置失效 · 第 ${note.frame} 帧` : time}
                        {note.box ? ' · 框选' : ''}
                        {note.sent ? ' · 已发送' : ''}
                      </time>
                      {note.text}
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`删除批注 ${label}`}
                      disabled={busy}
                      onClick={() => remove(note.id)}
                    >
                      <Trash />
                    </button>
                  </div>
                  {removing === note.id && (
                    <div className="studio-row" onKeyDown={closesOnEscape(() => remove(undefined))}>
                      <span>删除这条批注？</span>
                      <button type="button" disabled={busy} onClick={() => remove(undefined)}>
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void update({ ...target, rev, action: 'remove', ids: [note.id] })}
                      >
                        确认删除
                      </button>
                    </div>
                  )}
                </li>
              )
            })}
          </ol>
          {pages > 1 && (
            <div className="review-step">
              <button type="button" disabled={!pageIndex} onClick={() => turn(pageIndex - 1)}>
                上一页
              </button>
              <span>
                {pageIndex + 1} / {pages}
              </span>
              <button type="button" disabled={pageIndex + 1 === pages} onClick={() => turn(pageIndex + 1)}>
                下一页
              </button>
            </div>
          )}
          {own && !!pending.length && (
            <>
              {blocked && <p>{blocked}</p>}
              <div className="studio-row studio-apply">
                <strong>已选 {batch.length} 条</strong>
                <button
                  type="button"
                  className="studio-primary"
                  disabled={busy || !!blocked || !batch.length}
                  onClick={() => {
                    view.onPause()
                    fail('')
                    confirm(true)
                  }}
                >
                  预览发送
                </button>
              </div>
            </>
          )}
        </section>
      )}
    </>
  )
}

function SendNotes({
  view,
  target,
  rev,
  notes,
  current,
  onBack,
  onSent,
}: {
  view: Props
  target: ReviewTarget
  rev: number
  notes: ReviewNote[]
  current(): boolean
  onBack(): void
  onSent(result: ReviewHistory): void
}) {
  const { store, cut } = view
  const [plan] = useState(() => ({
    text: reviewPrompt(target, rev, cut.fps, notes),
    model: finishModel(store.state),
    notes,
    opened: store.state.opened,
  }))
  const { model, text } = plan
  const [original, showOriginal] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, fail] = useState('')
  const heading = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => {
    heading.current?.focus()
  }, [])
  const invalid = () =>
    !model || !holds(store.state, 'own') || store.state.opened !== plan.opened || !equal(model, finishModel(store.state))
  const changed = useStore(store, invalid) || !equal(notes, plan.notes)
  const blocked = useStore(store, modelBlock)
  const reason = changed
    ? '剪辑、批注或模型已变更，请返回后重新确认。'
    : text.length > 4000
      ? '请求超过 4000 字，请返回后分批发送或缩短批注。'
      : blocked
  const send = async () => {
    const check = () => {
      if (!heading.current || !current() || invalid()) throw new Error('剪辑或模型已变更，请重新确认')
    }
    if (!model || busy || reason) return
    setBusy(true)
    fail('')
    try {
      const { provider, model: name, cap, billing } = model
      const ids = plan.notes.map(({ id }) => id)
      const result = await sendReview(store, { ...target, rev, ids, text, provider, model: name, cap, billing }, check)
      if (current()) onSent(result)
    } catch (error) {
      fail(wordsOf(error, '未能发送批注，请重试').message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="studio-section review-send" aria-label="确认批注请求" onKeyDown={closesOnEscape(onBack)}>
      <div className="review-send-body">
        <div className="studio-row">
          <h3 ref={heading} tabIndex={-1}>
            发送 {plan.notes.length} 条批注给小派
          </h3>
          <button type="button" className="link" aria-expanded={original} onClick={() => showOriginal(!original)}>
            {original ? '收起发送原文' : '查看发送原文'}
          </button>
        </div>
        {model && (
          <p>
            {model.name} · {model.model} · {model.billing === 'plan' ? '使用账号套餐' : '按模型用量计费'}，本轮上限 {money(model.cap)}。
          </p>
        )}
        <p>联网发送批注和定位，沿用对话上下文，允许读取工程信息。发送画面需另行确认。</p>
        {original ? (
          <div className="review-words studio-prompt" tabIndex={0} aria-label="发送原文">
            {text}
          </div>
        ) : (
          <ol className="review-words" aria-label="待发送批注" tabIndex={0}>
            {plan.notes.map(({ id, frame, box, text }) => (
              <li key={id}>
                <div>
                  <time>{timecode(frame, cut.fps)}</time>
                  <span>{box ? `框选 · ${box.map((n, index) => `${'左上右下'[index]}${Math.round(n * 100)}%`).join(' ')}` : '全画面'}</span>
                </div>
                {text}
              </li>
            ))}
          </ol>
        )}
        {problem && <p role="alert">{problem}</p>}
        {!busy && reason && <p role="status">{reason}</p>}
      </div>
      <div className="studio-actions">
        <button type="button" disabled={busy} onClick={onBack}>
          返回批注
        </button>
        <button type="button" className="studio-primary" disabled={busy || !!reason} onClick={() => void send()}>
          {busy ? '正在发送…' : '发送给小派'}
        </button>
      </div>
    </section>
  )
}

const date = (value: number) =>
  new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const status = (visit: CutVisit) =>
  visit.state === 'skipped' ? '保留原版' : !visit.applied.length ? '已还原' : `已采用 ${visit.applied.length}/${visit.groups.length} 组`

function Changes({
  records,
  target,
  view,
  drafting,
  onRework,
}: {
  records: ReviewRecord[]
  target: ReviewTarget
  view: Props
  drafting: boolean
  onRework(group: CutGroup): void
}) {
  const [position, select] = useState({ record: records[0]!.id, index: 0 })
  const [preview, play] = useState(false)
  const ri = Math.max(
    0,
    records.findIndex((record) => record.id === position.record),
  )
  const record = records[ri]!
  const { visit, decision } = record
  const { groups, applied } = visit
  const adopted = useMemo(() => new Set(applied), [applied])
  const titles = useMemo(
    () =>
      records.map(({ id, visit, at }) => (
        <option key={id} value={id}>
          {date(at)} · {visit.title} · {status(visit)}
        </option>
      )),
    [records],
  )
  const options = useMemo(
    () =>
      groups.length > 1 &&
      groups.map((one, i) => (
        <option key={one.id} value={i}>
          {i + 1}. {one.label} · {adopted.has(one.id) ? '已采用' : '未采用的提案'}
        </option>
      )),
    [adopted, groups],
  )
  const index = Math.min(position.index, groups.length - 1)
  const group = groups[index]
  const go = (record: ReviewRecord, index: number) => select({ record: record.id, index })
  const previous = records[ri - 1]
  const next = records[ri + 1]
  return (
    <section className="studio-section" aria-label="小派的改动">
      <select aria-label="审片记录" value={record.id} onChange={(event) => select({ record: event.currentTarget.value, index: 0 })}>
        {titles}
      </select>
      <h3>
        {visit.title} · {status(visit)}
      </h3>
      {visit.reason && visit.reason !== visit.title && <p>小派：{visit.reason}</p>}
      {decision && <p className="review-reason">我的理由：{decision}</p>}
      {group && (
        <>
          <div className="review-step">
            <button
              type="button"
              disabled={!index && !previous}
              onClick={() => (index ? go(record, index - 1) : previous && go(previous, previous.visit.groups.length - 1))}
            >
              上一处
            </button>
            <span>
              {index + 1} / {groups.length}
            </span>
            <button
              type="button"
              disabled={index === groups.length - 1 && !next}
              onClick={() => (index + 1 < groups.length ? go(record, index + 1) : next && go(next, 0))}
            >
              下一处
            </button>
          </div>
          {groups.length > 1 ? (
            <select aria-label="改动位置" value={index} onChange={(event) => go(record, Number(event.currentTarget.value))}>
              {options}
            </select>
          ) : (
            <strong>
              {group.label} · {applied.includes(group.id) ? '已采用' : '未采用的提案'}
            </strong>
          )}
          <div className="studio-actions">
            <button type="button" aria-expanded={preview} onClick={() => play(!preview)}>
              {preview ? '收起回放' : '回放改动'}
            </button>
            <button type="button" disabled={drafting || !view.length} onClick={() => onRework(group)}>
              再改一次
            </button>
          </div>
          {drafting && <p>请先记下正在写的批注。</p>}
          {preview && (
            <Playback key={record.id} target={target} record={record} group={group} playing={view.playing} onPause={view.onPause} />
          )}
          <ol className="studio-list" aria-label="改动明细">
            {group.marks.map((mark) => (
              <li key={mark.track + mark.item}>
                {mark.name} · {mark.detail}
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  )
}

/** Historical playback never applies an old edit to the current cut. A partial decision plays the subset actually adopted. */
function Playback({
  target,
  record,
  group,
  playing,
  onPause,
}: Pick<Props, 'playing' | 'onPause'> & {
  target: ReviewTarget
  record: ReviewRecord
  group: CutGroup
}) {
  const [pair, show] = useState<CutPreview>()
  const [error, fail] = useState('')
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let here = true
    void api.agentReviewPreview(target, record.id).then(
      (result) => {
        if (here) show(result)
      },
      (reason: unknown) => {
        if (here) fail(wordsOf(reason, '未能载入回放').message)
      },
    )
    return () => {
      here = false
    }
  }, [target, record.id, attempt])
  const { visit } = record
  const screen = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (pair) screen.current?.scrollIntoView({ block: 'nearest' })
  }, [pair, group.id])
  const preview = useMemo(() => {
    if (!pair) return
    const { applied, groups, atomic } = visit
    if (atomic || !applied.length || applied.length === groups.length) return pair
    try {
      const ids = applied.includes(group.id) ? applied : [group.id]
      return { before: pair.before, after: chooseCut(pair.before, pair.after, ids) }
    } catch (error) {
      return wordsOf(error, '无法还原当时的改动').message
    }
  }, [pair, visit, group.id])
  if (error)
    return (
      <div role="alert">
        {error}{' '}
        <button
          type="button"
          onClick={() => {
            fail('')
            retry(attempt + 1)
          }}
        >
          重试回放
        </button>
      </div>
    )
  if (!preview) return <p role="status">正在载入回放…</p>
  if (typeof preview === 'string') return <p role="alert">{preview}</p>
  return (
    <div ref={screen}>
      <ChangePlayer key={group.id} preview={preview} group={group} playing={playing} onPause={onPause} />
    </div>
  )
}
