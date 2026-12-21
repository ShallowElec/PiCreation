import { useEffect, useMemo, useState } from 'react'
import type { Cut, FilmClip, SoundClip } from '@picreation/kernel/shared/timeline'
import type { Episode, Review } from '@picreation/kernel/shared/film'
import { randomId } from '../bridge'
import { timecode } from './assemble'
import './versions.css'

type Difference = { kind: '剪辑' | '画面' | '声音' | '字幕'; frame: number; text: string }
type ReviewScope = 'current' | 'all'

const clipStarts = (cut: Cut) => {
  let start = 0
  return cut.clips.map((clip) => {
    const value = start
    if (!clip.excluded) start += clip.frames
    return value
  })
}

const clipChanges = (left: FilmClip, right: FilmClip) => [
  ...(left.source?.asset !== right.source?.asset ? ['素材不同'] : []),
  ...(left.inFrame !== right.inFrame || left.frames !== right.frames || left.speed !== right.speed ? ['剪辑点不同'] : []),
  ...(left.excluded !== right.excluded ? [left.excluded ? 'A 已排除' : 'B 已排除'] : []),
  ...(left.transition !== right.transition || left.transitionFrames !== right.transitionFrames ? ['转场不同'] : []),
]

const soundChanges = (left: SoundClip, right: SoundClip) => [
  ...(left.source.asset !== right.source.asset ? ['素材不同'] : []),
  ...(left.start !== right.start || left.inFrame !== right.inFrame || left.frames !== right.frames ? ['时间不同'] : []),
  ...(left.track !== right.track || left.volume !== right.volume || left.fadeIn !== right.fadeIn || left.fadeOut !== right.fadeOut
    ? ['混音不同']
    : []),
]

/** Compares stable clip ids first, then falls back to their visible order for independently assembled cuts. */
export function compareCuts(left: Cut, right: Cut): Difference[] {
  const differences: Difference[] = []
  const starts = clipStarts(left)
  const max = Math.max(left.clips.length, right.clips.length)
  for (let index = 0; index < max; index++) {
    const a = left.clips[index],
      b = right.clips[index]
    const frame = starts[index] ?? starts.at(-1) ?? 0
    if (!a || !b) differences.push({ kind: '剪辑', frame, text: a ? 'A 多出镜头' : 'B 多出镜头' })
    else
      for (const change of clipChanges(a, b))
        differences.push({ kind: change === '素材不同' ? '画面' : '剪辑', frame, text: `${a.name}：${change}` })
  }
  const sounds = new Map(right.sounds.map((item) => [item.id, item]))
  for (const sound of left.sounds) {
    const match = sounds.get(sound.id)
    if (!match) differences.push({ kind: '声音', frame: sound.start, text: `${sound.source.name}：B 缺少声音` })
    else {
      for (const change of soundChanges(sound, match))
        differences.push({ kind: '声音', frame: sound.start, text: `${sound.source.name}：${change}` })
      sounds.delete(sound.id)
    }
  }
  for (const sound of sounds.values()) differences.push({ kind: '声音', frame: sound.start, text: `${sound.source.name}：B 新增声音` })
  const captions = new Map(right.captions.map((item) => [item.id, item]))
  for (const caption of left.captions) {
    const match = captions.get(caption.id)
    if (!match || match.start !== caption.start || match.frames !== caption.frames || match.text !== caption.text)
      differences.push({
        kind: '字幕',
        frame: caption.start,
        text: `${caption.text || '字幕'}：${match ? '文字或时间不同' : 'B 缺少字幕'}`,
      })
    captions.delete(caption.id)
  }
  for (const caption of captions.values())
    differences.push({ kind: '字幕', frame: caption.start, text: `${caption.text || '字幕'}：B 新增字幕` })
  return differences.sort((a, b) => a.frame - b.frame)
}

const formatDate = (value: number) =>
  new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const reviewLabel: Record<Review['status'], string> = { open: '待修改', changed: '待复核', approved: '已通过' }

export function Versions({
  episode,
  frame,
  author,
  readOnly,
  onChange,
  onSeek,
  onClose,
}: {
  episode: Episode
  frame: number
  author: string
  readOnly: boolean
  onChange(episode: Episode): Promise<boolean>
  onSeek(frame: number): void
  onClose(): void
}) {
  const active = episode.cuts.find((cut) => cut.id === episode.activeCut)!
  const [name, setName] = useState(active.name)
  const [language, setLanguage] = useState(active.language ?? '')
  const [compareId, setCompareId] = useState(() => episode.cuts.find((cut) => cut.id !== active.id)?.id ?? active.id)
  const [scope, setScope] = useState<ReviewScope>('current')
  const [comment, setComment] = useState('')
  const [assignee, setAssignee] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    setName(active.name)
    setLanguage(active.language ?? '')
    if (!episode.cuts.some((cut) => cut.id === compareId)) setCompareId(episode.cuts.find((cut) => cut.id !== active.id)?.id ?? active.id)
  }, [active.id, active.language, active.name, compareId, episode.cuts])

  const save = async (next: Episode) => {
    if (readOnly || saving) return false
    setSaving(true)
    try {
      const done = await onChange(next)
      if (!done) setError('保存失败，请重试')
      else setError('')
      return done
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '保存失败，请重试')
      return false
    } finally {
      setSaving(false)
    }
  }
  const switchCut = async (id: string) => {
    if (id === active.id || !episode.cuts.some((cut) => cut.id === id)) return
    await save({ ...episode, activeCut: id })
  }
  const duplicate = async () => {
    const trimmed = name.trim()
    if (!trimmed) return setError('请输入版本名称')
    const copy: Cut = { ...active, id: randomId(), name: trimmed, ...(language.trim() ? { language: language.trim() } : {}) }
    if (await save({ ...episode, cuts: [...episode.cuts, copy], activeCut: copy.id })) setCompareId(active.id)
  }
  const rename = async () => {
    const trimmed = name.trim()
    if (!trimmed) return setError('请输入版本名称')
    await save({
      ...episode,
      cuts: episode.cuts.map((cut) =>
        cut.id === active.id
          ? { ...cut, name: trimmed, ...(language.trim() ? { language: language.trim() } : { language: undefined }) }
          : cut,
      ),
    })
  }
  const compare = episode.cuts.find((cut) => cut.id === compareId) ?? active
  const differences = useMemo(() => compareCuts(active, compare), [active, compare])
  const reviews = episode.reviews.filter((review) => scope === 'all' || review.cutId === active.id)
  const addReview = async () => {
    const text = comment.trim()
    if (!text) return setError('请输入审阅意见')
    const review: Review = {
      id: randomId(),
      cutId: active.id,
      created: Date.now(),
      frame,
      text,
      author,
      assignee: assignee.trim(),
      status: 'open',
    }
    if (await save({ ...episode, reviews: [...episode.reviews, review] })) setComment('')
  }
  const updateReview = async (review: Review, status: Review['status']) => {
    await save({ ...episode, reviews: episode.reviews.map((item) => (item.id === review.id ? { ...item, status } : item)) })
  }
  return (
    <aside className="film-versions" aria-label="版本与审阅">
      <header>
        <strong>版本与审阅</strong>
        <button type="button" aria-label="关闭版本与审阅" onClick={onClose}>
          ×
        </button>
      </header>
      <div className="film-versions-body">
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
              value={name}
              disabled={readOnly || saving}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </label>
          <label>
            语言
            <input
              aria-label="语言"
              value={language}
              disabled={readOnly || saving}
              placeholder="例如 国语配音"
              onChange={(event) => setLanguage(event.currentTarget.value)}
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
            <select aria-label="A 版本" value={active.id} onChange={(event) => void switchCut(event.currentTarget.value)}>
              {episode.cuts.map((cut) => (
                <option value={cut.id} key={cut.id}>
                  {cut.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            B
            <select aria-label="B 版本" value={compare.id} onChange={(event) => setCompareId(event.currentTarget.value)}>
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
            value={comment}
            disabled={readOnly || saving}
            placeholder={`在 ${timecode(frame, active.fps)} 添加意见`}
            onChange={(event) => setComment(event.currentTarget.value)}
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
          <button
            type="button"
            className="film-versions-request"
            disabled={readOnly || saving || !comment.trim()}
            onClick={() => void addReview()}
          >
            请求修改
          </button>
          {reviews.length === 0 ? (
            <p className="film-versions-empty">还没有审阅意见</p>
          ) : (
            <ol className="film-versions-reviews">
              {reviews.map((review) => (
                <li key={review.id}>
                  <button type="button" className="film-versions-review-main" onClick={() => onSeek(review.frame)}>
                    <time>{timecode(review.frame, active.fps)}</time>
                    <span>{review.text}</span>
                  </button>
                  <small>
                    {review.author}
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
              ))}
            </ol>
          )}
        </section>
        {error && (
          <p className="film-versions-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </aside>
  )
}
