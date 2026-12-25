import { useEffect, useMemo, useState } from 'react'
import { laidOut, type Cut, type DrawnSound, type FilmClip, type StoredCut } from '@picreation/kernel/shared/timeline'
import type { Episode, Review } from '@picreation/kernel/shared/film'
import { storedCut } from '@picreation/kernel/shared/followCut'
import type { Worded } from '@picreation/kernel/shared/reason'
import { reviewFrame, reviewPlace } from '@picreation/kernel/shared/reviews'
import { wordsOf } from '../../shared/failure'
import { randomId } from '../bridge'
import { SidePanel } from '../chrome/SidePanel'
import { useForms, useUnsent } from '../panels'
import { Said } from '../said'
import type { Store } from '../store'
import { timecode } from './assemble'
import { soundName } from './clipProperties'
import './versions.css'

type Difference = { kind: '剪辑' | '画面' | '声音' | '字幕'; frame: number; text: string }
type ReviewScope = 'current' | 'all'

type Change = { kind: Difference['kind']; text: string }

const sameItems = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((item) => right.includes(item))

const clipChanges = (left: FilmClip, right: FilmClip): Change[] => [
  ...(left.source?.asset !== right.source?.asset ? [{ kind: '画面' as const, text: '素材不同' }] : []),
  ...(left.inFrame !== right.inFrame || left.frames !== right.frames || left.speed !== right.speed
    ? [{ kind: '剪辑' as const, text: '剪辑点不同' }]
    : []),
  ...(left.fit !== right.fit || (left.zoom ?? 1) !== (right.zoom ?? 1) || left.panX !== right.panX || left.panY !== right.panY
    ? [{ kind: '画面' as const, text: '适配或构图不同' }]
    : []),
  ...(left.volume !== right.volume ? [{ kind: '声音' as const, text: '源音量不同' }] : []),
  ...(left.excluded !== right.excluded ? [{ kind: '剪辑' as const, text: left.excluded ? 'A 已排除' : 'B 已排除' }] : []),
  ...(left.transition !== right.transition || left.transitionFrames !== right.transitionFrames
    ? [{ kind: '剪辑' as const, text: '转场不同' }]
    : []),
]

const soundChanges = (left: DrawnSound, right: DrawnSound) => [
  ...(left.source?.asset !== right.source?.asset ? ['素材不同'] : []),
  ...(left.start !== right.start || left.inFrame !== right.inFrame || left.frames !== right.frames || left.speed !== right.speed
    ? ['时间不同']
    : []),
  ...(left.track !== right.track || left.volume !== right.volume || left.fadeIn !== right.fadeIn || left.fadeOut !== right.fadeOut
    ? ['混音不同']
    : []),
]

const atRate = (frame: number, from: number, to: number) => Math.round((frame * to) / from)

/** Compares stable clip ids first, then falls back to their visible order for independently assembled cuts. */
export function compareCuts(left: Cut, right: Cut): Difference[] {
  const differences: Difference[] = []
  if (left.width !== right.width || left.height !== right.height) differences.push({ kind: '画面', frame: 0, text: '画幅不同' })
  if (left.fps !== right.fps) differences.push({ kind: '剪辑', frame: 0, text: '帧率不同' })
  if (left.captionSize !== right.captionSize || left.captionHeight !== right.captionHeight)
    differences.push({ kind: '字幕', frame: 0, text: '字幕样式不同' })
  if (!sameItems(left.muted, right.muted)) differences.push({ kind: '声音', frame: 0, text: '静音不同' })
  const [mine, theirs] = [laidOut(left), laidOut(right)]
  const starts = [...mine.clips.values()].map((clip) => clip.start)
  const max = Math.max(left.clips.length, right.clips.length)
  for (let index = 0; index < max; index++) {
    const a = left.clips[index],
      b = right.clips[index]
    const frame = starts[index] ?? starts.at(-1) ?? 0
    if (!a || !b) differences.push({ kind: '剪辑', frame, text: a ? 'A 多出镜头' : 'B 多出镜头' })
    else for (const change of clipChanges(a, b)) differences.push({ kind: change.kind, frame, text: `${a.name}：${change.text}` })
  }
  const { sounds, captions } = theirs
  for (const { drawn: sound } of mine.sounds.values()) {
    const match = sounds.get(sound.id)?.drawn
    if (!match) differences.push({ kind: '声音', frame: sound.start, text: `${soundName(sound)}：B 缺少声音` })
    else {
      for (const change of soundChanges(sound, match))
        differences.push({ kind: '声音', frame: sound.start, text: `${soundName(sound)}：${change}` })
      sounds.delete(sound.id)
    }
  }
  for (const { drawn: sound } of sounds.values())
    differences.push({ kind: '声音', frame: atRate(sound.start, right.fps, left.fps), text: `${soundName(sound)}：B 新增声音` })
  for (const { drawn: caption } of mine.captions.values()) {
    const match = captions.get(caption.id)?.drawn
    if (!match || match.start !== caption.start || match.frames !== caption.frames || match.text !== caption.text)
      differences.push({
        kind: '字幕',
        frame: caption.start,
        text: `${caption.text || '字幕'}：${match ? '文字或时间不同' : 'B 缺少字幕'}`,
      })
    captions.delete(caption.id)
  }
  for (const { drawn: caption } of captions.values())
    differences.push({ kind: '字幕', frame: atRate(caption.start, right.fps, left.fps), text: `${caption.text || '字幕'}：B 新增字幕` })
  return differences.sort((a, b) => a.frame - b.frame)
}

const formatDate = (value: number) =>
  new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const reviewLabel: Record<Review['status'], string> = { open: '待修改', changed: '待复核', approved: '已通过' }

const NO_COMMENT: Pick<Review, 'text' | 'time' | 'clip'> = { text: '', time: 0 }

export function Versions({
  store,
  episode,
  seen,
  frame,
  author,
  readOnly,
  onChange,
  onSeek,
  onReview,
  onClose,
}: {
  store: Store
  episode: Episode
  /** A cut of the episode with what its clips play. */
  seen(cut: StoredCut): Cut
  frame: number
  author: string
  readOnly: boolean
  onChange(episode: Episode): Promise<boolean>
  onSeek(frame: number): void
  /** Lets the editor open the version the review is of before it seeks to the review's time. */
  onReview?(review: Review, cut: Cut): void
  onClose(): void
}) {
  const active = episode.cuts.find((cut) => cut.id === episode.activeCut)!
  const names = useForms<{ name: string; language: string }>(store, `cut names ${episode.id}`)
  const [compareId, setCompareId] = useState(() => episode.cuts.find((cut) => cut.id !== active.id)?.id ?? active.id)
  const [scope, setScope] = useState<ReviewScope>('current')
  /** A comment stays at the picture its words were begun at, wherever the playhead goes while they are written. */
  const [comment, setComment] = useUnsent(store, `comment ${episode.id}`, NO_COMMENT)
  const [assignee, setAssignee] = useUnsent(store, `assignee ${episode.id}`, '')
  const [saving, setSaving] = useState(false)
  const [error, setProblem] = useState<Worded | null>(null)
  const setError = (message: string) => setProblem(message ? { message } : null)
  const named = { name: active.name, language: active.language ?? '' }
  const draft = names.filled(active.id, named)
  const cuts = useMemo(() => new Map(episode.cuts.map((cut) => [cut.id, seen(cut)])), [seen, episode.cuts])
  const shown = cuts.get(active.id)!
  const here = reviewPlace(shown, frame)
  const at = comment.text ? reviewFrame(comment, shown, episode) : frame

  useEffect(() => {
    if (!episode.cuts.some((cut) => cut.id === compareId)) setCompareId(episode.cuts.find((cut) => cut.id !== active.id)?.id ?? active.id)
  }, [active.id, compareId, episode.cuts])

  const changeDraft = (next: Partial<typeof named>) => names.fill(active.id, named, next)

  const save = async (next: Episode) => {
    if (readOnly || saving) return false
    setSaving(true)
    try {
      const done = await onChange(next)
      if (!done) setError('保存失败，请重试')
      else setError('')
      return done
    } catch (reason) {
      setProblem(wordsOf(reason, '保存失败，请重试'))
      return false
    } finally {
      setSaving(false)
    }
  }
  const switchCut = async (id: string) => {
    if (id === active.id || !episode.cuts.some((cut) => cut.id === id)) return false
    const previous = active.id
    const changed = await onChange({ ...episode, activeCut: id })
    if (changed) setCompareId(previous)
    return changed
  }
  const duplicate = async () => {
    const trimmed = draft.name.trim()
    if (!trimmed) return setError('请输入版本名称')
    const language = draft.language.trim()
    const copy = storedCut({ ...shown, id: randomId(), name: trimmed, ...(language && { language }) })
    if (await save({ ...episode, cuts: [...episode.cuts, copy], activeCut: copy.id })) {
      names.drop(active.id)
      setCompareId(active.id)
    }
  }
  const rename = async () => {
    const trimmed = draft.name.trim()
    if (!trimmed) return setError('请输入版本名称')
    if (
      await save({
        ...episode,
        cuts: episode.cuts.map((cut) =>
          cut.id === active.id
            ? { ...cut, name: trimmed, ...(draft.language.trim() ? { language: draft.language.trim() } : { language: undefined }) }
            : cut,
        ),
      })
    )
      names.drop(active.id)
  }
  const compare = episode.cuts.find((cut) => cut.id === compareId) ?? active
  const differences = useMemo(() => compareCuts(cuts.get(active.id)!, cuts.get(compare.id)!), [cuts, active, compare])
  const reviews = episode.reviews.filter((review) => scope === 'all' || review.cutId === active.id)
  const addReview = async () => {
    const { text: words, ...place } = comment
    const text = words.trim()
    if (!text) return setError('请输入审阅意见')
    const review: Review = {
      id: randomId(),
      cutId: active.id,
      created: Date.now(),
      ...place,
      text,
      author,
      assignee: assignee.trim(),
      status: 'open',
    }
    if (await save({ ...episode, reviews: [...episode.reviews, review] })) setComment(NO_COMMENT)
  }
  const updateReview = async (review: Review, status: Review['status']) => {
    await save({ ...episode, reviews: episode.reviews.map((item) => (item.id === review.id ? { ...item, status } : item)) })
  }
  const openReview = async (review: Review) => {
    const cut = cuts.get(review.cutId)
    if (!cut) return setError('原版本已删除')
    if (onReview) return onReview(review, cut)
    if (cut.id === active.id || (await switchCut(cut.id))) onSeek(reviewFrame(review, cut, episode))
  }
  return (
    <SidePanel label="版本与审阅" name="版本与审阅" close={onClose}>
      <div className="film-versions">
        <section className="film-versions-section">
          <label>
            当前版本
            <select
              aria-label="当前版本"
              value={active.id}
              disabled={saving}
              onChange={(event) => void switchCut(event.currentTarget.value)}
            >
              {episode.cuts.map((cut) => (
                <option value={cut.id} key={cut.id}>
                  {cut.name}
                  {cut.language ? ` · ${cut.language}` : ''}
                </option>
              ))}
            </select>
          </label>
          <label>
            名称
            <input
              aria-label="版本名称"
              value={draft.name}
              disabled={readOnly || saving}
              onChange={(event) => changeDraft({ name: event.currentTarget.value })}
            />
          </label>
          <label>
            语言
            <input
              aria-label="语言"
              value={draft.language}
              disabled={readOnly || saving}
              placeholder="例如 国语配音"
              onChange={(event) => changeDraft({ language: event.currentTarget.value })}
            />
          </label>
          <div className="film-versions-actions">
            <button type="button" disabled={readOnly || saving} onClick={() => void rename()}>
              保存名称
            </button>
            <button type="button" disabled={readOnly || saving} onClick={() => void duplicate()}>
              复制为新版本
            </button>
          </div>
        </section>
        <section className="film-versions-section">
          <h3>对比</h3>
          <label>
            A
            <select aria-label="A 版本" value={active.id} disabled={saving} onChange={(event) => void switchCut(event.currentTarget.value)}>
              {episode.cuts.map((cut) => (
                <option value={cut.id} key={cut.id}>
                  {cut.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            B
            <select
              aria-label="B 版本"
              value={compare.id}
              disabled={episode.cuts.length < 2}
              onChange={(event) => setCompareId(event.currentTarget.value)}
            >
              {episode.cuts.map((cut) => (
                <option value={cut.id} key={cut.id}>
                  {cut.name}
                </option>
              ))}
            </select>
          </label>
          <div className="film-versions-switch">
            <button type="button" disabled={saving || compare.id === active.id} onClick={() => void switchCut(compare.id)}>
              切到 B
            </button>
            <span>播放头保持 {timecode(frame, active.fps)}</span>
          </div>
          {differences.length === 0 ? (
            <p className="film-versions-empty">没有差异</p>
          ) : (
            <ol className="film-versions-differences">
              {differences.map((item, index) => (
                <li key={`${item.kind}-${item.frame}-${index}`}>
                  <button type="button" aria-label={`定位 ${timecode(item.frame, active.fps)}`} onClick={() => onSeek(item.frame)}>
                    <time>{timecode(item.frame, active.fps)}</time>
                    <b>{item.kind}</b>
                    <span>{item.text}</span>
                  </button>
                </li>
              ))}
            </ol>
          )}
        </section>
        <section className="film-versions-section">
          <div className="film-versions-section-head">
            <h3>审阅</h3>
            <select aria-label="审阅范围" value={scope} onChange={(event) => setScope(event.currentTarget.value as ReviewScope)}>
              <option value="current">当前版本</option>
              <option value="all">全部版本</option>
            </select>
          </div>
          <textarea
            aria-label="审阅意见"
            value={comment.text}
            disabled={readOnly || saving}
            placeholder={`在 ${timecode(frame, active.fps)} 添加意见`}
            onChange={(event) => {
              const text = event.currentTarget.value
              setComment(text ? { ...(comment.text ? comment : here), text } : NO_COMMENT)
            }}
          />
          <label>
            指派
            <input
              aria-label="指派"
              value={assignee}
              disabled={readOnly || saving}
              placeholder="可选"
              onChange={(event) => setAssignee(event.currentTarget.value)}
            />
          </label>
          <div className="film-versions-actions">
            <button type="button" disabled={readOnly || saving || !comment.text.trim()} onClick={() => void addReview()}>
              在 {timecode(at, active.fps)} 请求修改
            </button>
            {at !== frame && (
              <button type="button" disabled={readOnly || saving} onClick={() => setComment({ text: comment.text, ...here })}>
                改到 {timecode(frame, active.fps)}
              </button>
            )}
          </div>
          {reviews.length === 0 ? (
            <p className="film-versions-empty">还没有审阅意见</p>
          ) : (
            <ol className="film-versions-reviews">
              {reviews.map((review) => {
                const cut = cuts.get(review.cutId)
                const time = cut && timecode(reviewFrame(review, cut, episode), cut.fps)
                const label = cut ? `${cut.name} · ${time}` : '原版本已删除'
                return (
                  <li key={review.id}>
                    <button
                      type="button"
                      className="film-versions-review-main"
                      aria-label={`定位审阅 ${label}`}
                      onClick={() => void openReview(review)}
                    >
                      <time>{time ?? '—'}</time>
                      <span>{review.text}</span>
                    </button>
                    <small>
                      {label} · {review.author}
                      {review.assignee ? ` → ${review.assignee}` : ''} · {formatDate(review.created)}
                    </small>
                    <div>
                      <b data-status={review.status}>{reviewLabel[review.status]}</b>
                      {!readOnly && review.status === 'open' && (
                        <button type="button" onClick={() => void updateReview(review, 'changed')}>
                          已修改
                        </button>
                      )}
                      {!readOnly && review.status === 'changed' && (
                        <button type="button" onClick={() => void updateReview(review, 'open')}>
                          复核
                        </button>
                      )}
                      {!readOnly && review.status !== 'approved' && (
                        <button type="button" onClick={() => void updateReview(review, 'approved')}>
                          通过
                        </button>
                      )}
                      {!readOnly && review.status === 'approved' && (
                        <button type="button" onClick={() => void updateReview(review, 'open')}>
                          重开
                        </button>
                      )}
                    </div>
                  </li>
                )
              })}
            </ol>
          )}
        </section>
        {error && (
          <div className="film-versions-error" role="alert">
            {error.message}
            <Said text={error.detail} />
          </div>
        )}
      </div>
    </SidePanel>
  )
}
