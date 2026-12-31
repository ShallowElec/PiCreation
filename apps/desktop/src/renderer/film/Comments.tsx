/**
 * 「批注」 beside the cut: what others say of it and one's own notes to 小派, in one list, newest first. A note to 小派 is
 * its author's alone, and says so; what is for everyone is in the project, with who it is for and how far it is.
 */
import { useLayoutEffect, useMemo, useState } from 'react'
import type { Episode, Review } from '@picreation/kernel/shared/film'
import type { Worded } from '@picreation/kernel/shared/reason'
import { reviewFrame, reviewPlace, withReview, withReviewStatus } from '@picreation/kernel/shared/reviews'
import type { Cut, StoredCut } from '@picreation/kernel/shared/timeline'
import { wordsOf } from '../../shared/failure'
import { randomId } from '../bridge'
import { SidePanel } from '../chrome/SidePanel'
import { useUnsent } from '../panels'
import { Said } from '../said'
import { holds, useStore } from '../store'
import { timecode } from './assemble'
import { NO_NOTE, Notes, noteDraft, type NoteDraft, type NotesView, type NoteTab } from './DirectorReview'
import { EventReview } from './EventReview'

interface Props extends NotesView {
  /** Whose private notes these are; unset for someone who may only read the cut. */
  reviewer: string | undefined
  /** A cut of the episode with what its clips play. */
  seen(cut: StoredCut): Cut
  author: string
  onChange(episode: Episode): Promise<boolean>
  /** Opens the version a comment is of at its picture; one the checks found, in 质检. */
  onReview(review: Review, cut: Cut): void
  /** Whether what is written now is for everyone, which has no box. */
  onAudience(everyone: boolean): void
  onClose(): void
}

interface CommentDraft extends Pick<Review, 'text' | 'time' | 'clip'> {
  /** The picture of a note to 小派 changed since it was written, and has to be chosen again. */
  lost?: true
}
const NO_COMMENT: CommentDraft = { text: '', time: 0 }
const statuses: Record<Review['status'], string> = { open: '待修改', changed: '待复核', approved: '已通过' }
/** What a comment can become from where it is. */
const steps: Record<Review['status'], [Review['status'], string][]> = {
  open: [
    ['changed', '已修改'],
    ['approved', '通过'],
  ],
  changed: [
    ['open', '复核'],
    ['approved', '通过'],
  ],
  approved: [['open', '重开']],
}
const formatDate = (value: number) =>
  new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

export function Comments({ seen, author, onChange, onReview, onAudience, onClose, ...view }: Props) {
  const { store, editor, episode, cut, frame, readOnly, boxing, reviewer } = view
  const own = useStore(store, (s) => holds(s, 'own'))
  const online = useStore(store, (s) => s.online && !s.paused && !s.closed && !s.signedOut)
  const rev = useStore(store, (s) => s.rev)
  const [note, setNote] = useUnsent<NoteDraft | null>(store, noteDraft(reviewer), NO_NOTE)
  /** A comment stays at the picture its words were begun at, wherever the playhead goes while they are written. */
  const [comment, setComment] = useUnsent(store, `comment ${episode.id}`, NO_COMMENT)
  const [assignee, setAssignee] = useUnsent(store, `assignee ${episode.id}`, '')
  const [tab, select] = useState<NoteTab>('批注')
  const [everyone, address] = useState(!reviewer || (!note && !!comment.text))
  const [unboxing, unbox] = useState(false)
  if (unboxing && !note?.box) unbox(false)
  const ticks = useState<string[]>([])
  const paging = useState(0)
  const [scope, setScope] = useState<'current' | 'all'>('current')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<Worded>()
  if ((boxing || !reviewer || (!own && tab === '工程检查')) && tab !== '批注') select('批注')
  const blocked = !online
    ? '未连接，恢复连接后可查看自己的批注'
    : readOnly
      ? '当前剪辑无法读取'
      : editor.status !== 'saved'
        ? '剪辑保存后可查看自己的批注'
        : ''
  const cuts = useMemo(() => new Map(episode.cuts.map((stored) => [stored.id, seen(stored)])), [seen, episode.cuts])
  const at = useMemo(() => (comment.text ? reviewFrame(comment, cut, episode) : undefined), [comment, cut, episode]) ?? frame

  const save = async (next: Episode) => {
    if (readOnly || saving) return false
    setSaving(true)
    try {
      const done = await onChange(next)
      setError(done ? undefined : { message: '保存失败，请重试' })
      return done
    } catch (reason) {
      setError(wordsOf(reason, '保存失败，请重试'))
      return false
    } finally {
      setSaving(false)
    }
  }
  const add = async () => {
    const { text, lost: _, ...place } = comment
    if (await save(withReview(episode, { id: randomId(), cutId: cut.id, created: Date.now(), ...place, text, author, assignee })))
      setComment(NO_COMMENT)
  }
  /** The words go along to the new audience, unless some were begun there. */
  const addressTo = (all: boolean) => {
    if (all === everyone) return
    if (all && note && !comment.text) {
      const lost = note.rev !== rev || note.frame >= view.length
      setComment({ text: note.text, ...reviewPlace(cut, lost ? frame : note.frame), ...(lost && { lost }) })
      setNote(NO_NOTE)
    } else if (!all && comment.text && !note) {
      setNote({ rev: comment.lost ? -1 : rev, fps: cut.fps, frame: at, text: comment.text })
      setComment(NO_COMMENT)
    }
    unbox(false)
    address(all)
  }
  useLayoutEffect(() => {
    onAudience(everyone)
    return () => onAudience(false)
  }, [onAudience, everyone])
  // A box begun at another panel.
  useLayoutEffect(() => {
    if (boxing && everyone) view.onBox?.()
  })

  const shared = episode.reviews
    .filter((review) => scope === 'all' || review.cutId === cut.id)
    .map((review) => {
      const of = cuts.get(review.cutId)
      const time = of && timecode(reviewFrame(review, of, episode), of.fps)
      const where = of ? `${of.name} · ${time}` : '原版本已删除'
      const { finding } = review
      return {
        id: review.id,
        at: review.created,
        row: (
          <>
            <button
              type="button"
              className="studio-point"
              aria-label={`定位批注 ${where}`}
              disabled={!of}
              onClick={() => of && onReview(review, of)}
            >
              <time>{of?.id === cut.id ? time : where}</time>
              {review.text}
            </button>
            <div className="review-meta">
              <b data-status={review.status}>{finding?.ignored ? '已忽略' : statuses[review.status]}</b>
              <small>
                {review.author}
                {review.assignee ? ` → ${review.assignee}` : ''} {formatDate(review.created)}
              </small>
              {finding && of && (
                <button type="button" onClick={() => onReview(review, of)}>
                  在质检中查看
                </button>
              )}
              {!finding &&
                !readOnly &&
                steps[review.status].map(([status, name]) => (
                  <button
                    type="button"
                    key={status}
                    disabled={saving}
                    onClick={() => void save(withReviewStatus(episode, review.id, status))}
                  >
                    {name}
                  </button>
                ))}
            </div>
          </>
        ),
      }
    })

  return (
    <SidePanel label="批注" name="批注" close={onClose}>
      <div className="film-studio film-director-review">
        {reviewer && (
          <div className="studio-tabs" role="group" aria-label="批注工具">
            {(['批注', '只看改动', '工程检查'] as const).map((name) => {
              const check = name === '工程检查'
              if (check && !own) return null
              return (
                <button
                  key={name}
                  type="button"
                  aria-label={name === '批注' ? '全部批注' : name}
                  aria-pressed={tab === name}
                  {...(check && { 'aria-expanded': tab === name })}
                  onClick={() => {
                    if (boxing) view.onBox?.()
                    select(check && tab === name ? '批注' : name)
                  }}
                >
                  {name}
                </button>
              )
            })}
          </div>
        )}
        {tab === '批注' && (
          <>
            {reviewer && (
              <div className="studio-row" role="group" aria-label="谁能看到">
                <button type="button" aria-pressed={!everyone} onClick={() => addressTo(false)}>
                  给小派
                </button>
                <button
                  type="button"
                  aria-pressed={everyone}
                  onClick={() => {
                    if (boxing) view.onBox?.()
                    if (note?.box && !comment.text) unbox(true)
                    else addressTo(true)
                  }}
                >
                  给所有人
                </button>
              </div>
            )}
            {unboxing && (
              <div className="studio-row" role="alert">
                <span>给所有人的批注不能带选框。</span>
                <button type="button" onClick={() => unbox(false)}>
                  取消
                </button>
                <button type="button" onClick={() => addressTo(true)}>
                  去掉选框
                </button>
              </div>
            )}
            {everyone && !readOnly && (
              <section className="studio-section" aria-label="添加批注">
                <textarea
                  aria-label="批注内容"
                  rows={2}
                  value={comment.text}
                  disabled={saving}
                  placeholder={`在 ${timecode(frame, cut.fps)} 添加批注`}
                  onChange={(event) => {
                    const text = event.currentTarget.value
                    setComment(text ? { ...(comment.text ? comment : reviewPlace(cut, frame)), text } : NO_COMMENT)
                  }}
                />
                <input
                  aria-label="指派"
                  value={assignee}
                  disabled={saving}
                  placeholder="指派给（可选）"
                  onChange={(event) => setAssignee(event.currentTarget.value)}
                />
                {comment.lost && <p className="studio-warning">原位置已变化，请在当前版本重新选帧。</p>}
                <div className="studio-row">
                  {!comment.lost && <time>{timecode(at, cut.fps)}</time>}
                  {(comment.lost || at !== frame) && (
                    <button type="button" disabled={saving} onClick={() => setComment({ text: comment.text, ...reviewPlace(cut, frame) })}>
                      改到当前帧
                    </button>
                  )}
                  <button
                    type="button"
                    className="review-add"
                    disabled={saving || comment.lost || !comment.text.trim()}
                    onClick={() => void add()}
                  >
                    添加批注
                  </button>
                </div>
              </section>
            )}
          </>
        )}
        {error && (
          <div role="alert">
            {error.message}
            <Said text={error.detail} />
          </div>
        )}
        {tab !== '批注' && blocked ? (
          <p role="status">{blocked}</p>
        ) : tab === '工程检查' ? (
          <EventReview store={store} episode={episode} cut={cut} onSeek={view.onSeek} />
        ) : (
          <Notes
            key={`${rev}:${own}:${store.cuts}:${!!blocked}`}
            view={view}
            tab={tab}
            own={own}
            rev={rev}
            reviewer={blocked ? undefined : reviewer}
            waits={reviewer ? blocked : ''}
            composing={!everyone}
            shared={shared}
            ticks={ticks}
            paging={paging}
            scope={
              <select
                aria-label="批注范围"
                value={scope}
                onChange={(event) => setScope(event.currentTarget.value === 'all' ? 'all' : 'current')}
              >
                <option value="current">当前版本</option>
                <option value="all">全部版本</option>
              </select>
            }
            write={() => {
              address(false)
              select('批注')
            }}
          />
        )}
      </div>
    </SidePanel>
  )
}
