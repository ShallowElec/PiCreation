import { useMemo, useState } from 'react'
import { makeVariants } from '@picreation/kernel/shared/cutVariants'
import { lockText } from '@picreation/kernel/shared/editCut'
import type { Variant } from '@picreation/kernel/shared/finish'
import { filmLength, playedCut, type Cut, type StoredCut } from '@picreation/kernel/shared/timeline'
import type { Episode, Review } from '@picreation/kernel/shared/film'
import { storedCut } from '@picreation/kernel/shared/followCut'
import type { Worded } from '@picreation/kernel/shared/reason'
import { reviewFrame, reviewPlace, withReview, withReviewStatus } from '@picreation/kernel/shared/reviews'
import { wordsOf } from '../../shared/failure'
import { randomId } from '../bridge'
import { SidePanel } from '../chrome/SidePanel'
import { useForms, useUnsent } from '../panels'
import { Said } from '../said'
import type { Store } from '../store'
import { changeRate, copyCut, renameCut } from '@picreation/kernel/shared/assemble'
import { timecode } from './assemble'
import { restored, versionDifferences, type Difference } from './restoreVersion'
import './versions.css'

type ReviewScope = 'current' | 'all'

export interface Comparison {
  left: string
  right: string
  mode: 'split' | 'wipe'
}

const styles: Variant[] = [
  { pace: 'calm', name: '舒缓版' },
  { pace: 'brisk', name: '紧凑版' },
  { pace: 'commercial', name: '广告版' },
]

function namedVariants(episode: Episode, cut: Cut, paces: Variant['pace'][]): Variant[] {
  const used = new Set(episode.cuts.map(({ name }) => name))
  return styles
    .filter(({ pace }) => paces.includes(pace))
    .map(({ name, pace }) => {
      let title = `${name} · ${cut.name}`.slice(0, 128)
      for (let n = 2; used.has(title); n++) title = `${name} ${n} · ${cut.name}`.slice(0, 128)
      return { name: title, pace }
    })
}

/** Compare on A's timebase. Converting a read-only copy of B neither edits nor unlocks the source version. */
export function compareCuts(left: Cut, right: Cut): Difference[] {
  if (left.fps === right.fps) return versionDifferences(left, right)
  const differences = versionDifferences(left, changeRate({ ...right, locked: [] }, left.fps))
  differences.unshift({ kind: '剪辑', frame: 0, text: '帧率不同', locked: left.locked[0], restore: () => changeRate(left, right.fps) })
  return differences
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
  compare,
  onCompare,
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
  compare?: Comparison
  onCompare?(comparison: Comparison | undefined): void
  /** Lets the editor open the version the review is of before it seeks to the review's time. */
  onReview?(review: Review, cut: Cut): void
  onClose(): void
}) {
  const active = episode.cuts.find((cut) => cut.id === episode.activeCut)!
  const names = useForms<{ name: string; language: string }>(store, `cut names ${episode.id}`)
  const [compareId, setCompareId] = useState(compare?.right)
  const [paces, setPaces] = useState<Variant['pace'][]>(['calm', 'brisk'])
  const [scope, setScope] = useState<ReviewScope>('current')
  /** A comment stays at the picture its words were begun at, wherever the playhead goes while they are written. */
  const [comment, setComment] = useUnsent(store, `comment ${episode.id}`, NO_COMMENT)
  const [assignee, setAssignee] = useUnsent(store, `assignee ${episode.id}`, '')
  const [saving, setSaving] = useState(false)
  const [removing, setRemoving] = useState<Difference>()
  const [error, setProblem] = useState<Worded | null>(null)
  const setError = (message: string) => setProblem(message ? { message } : null)
  const named = { name: active.name, language: active.language ?? '' }
  const draft = names.filled(active.id, named)
  const cuts = useMemo(() => new Map(episode.cuts.map((cut) => [cut.id, seen(cut)])), [seen, episode.cuts])
  const shown = cuts.get(active.id)!
  const at = useMemo(() => (comment.text ? reviewFrame(comment, shown, episode) : undefined), [comment, shown, episode]) ?? frame
  const others = useMemo(() => episode.cuts.filter((cut) => cut.id !== active.id), [episode.cuts, active.id])
  const watching = compare?.left === active.id ? compare : undefined
  const donor = others.find((cut) => cut.id === (watching?.right ?? compareId)) ?? others[0]
  const mode = watching?.right === donor?.id ? watching?.mode : undefined
  const right = donor && cuts.get(donor.id)
  const longer = useMemo(() => right && filmLength(playedCut(right)) * shown.fps > filmLength(playedCut(shown)) * right.fps, [shown, right])
  const selectB = (id: string, display = mode) => {
    setCompareId(id)
    if (display) onCompare?.({ left: active.id, right: id, mode: display })
  }

  const changeDraft = (next: Partial<typeof named>) => names.fill(active.id, named, next)

  const change = async (next: Episode) => {
    if (saving) return false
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
  const save = (next: Episode) => !readOnly && change(next)
  const switchCut = async (id: string) => {
    if (id === active.id || !episode.cuts.some((cut) => cut.id === id)) return false
    const previous = active.id
    const changed = await change({ ...episode, activeCut: id })
    if (changed) setCompareId(previous)
    return changed
  }
  const duplicate = async () => {
    const trimmed = draft.name.trim()
    if (!trimmed) return setError('请输入版本名称')
    const copy = storedCut(copyCut(shown, randomId(), trimmed, draft.language))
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
        cuts: episode.cuts.map((cut) => (cut.id === active.id ? renameCut(cut, trimmed, draft.language) : cut)),
      })
    )
      names.drop(active.id)
  }
  const generate = async () => {
    if (readOnly || saving || !paces.length) return
    try {
      const next = makeVariants(episode, shown, namedVariants(episode, shown, paces), randomId)
      if (await save(next)) selectB(next.cuts[episode.cuts.length]!.id, mode ?? 'split')
    } catch (reason) {
      setProblem(wordsOf(reason, '无法生成备选剪辑，请检查画面和素材时长'))
    }
  }
  const { differences, problem } = useMemo(() => {
    try {
      return { differences: right && compareCuts(shown, right) }
    } catch (reason) {
      return { problem: wordsOf(reason, '无法对比，请检查两个版本的帧率和时长') }
    }
  }, [shown, right])
  const restore = async (item: Difference) => {
    if (readOnly || saving || item.locked || item.protected) return
    try {
      const next = storedCut(restored(shown, item))
      if (await save({ ...episode, cuts: episode.cuts.map((cut) => (cut.id === active.id ? next : cut)) })) setRemoving(undefined)
    } catch (reason) {
      setProblem(wordsOf(reason, '无法恢复，请检查关联片段'))
    }
  }
  const reviews = useMemo(
    () =>
      episode.reviews
        .filter((review) => scope === 'all' || review.cutId === active.id)
        .map((review) => {
          const cut = cuts.get(review.cutId)
          const time = cut && timecode(reviewFrame(review, cut, episode), cut.fps)
          return { review, time, label: cut ? `${cut.name} · ${time}` : '原版本已删除' }
        }),
    [active.id, cuts, episode, scope],
  )
  const addReview = async () => {
    const { text: words, ...place } = comment
    const text = words.trim()
    if (!text) return setError('请输入审阅意见')
    const next = withReview(episode, { id: randomId(), cutId: active.id, created: Date.now(), ...place, text, author, assignee })
    if (await save(next)) setComment(NO_COMMENT)
  }
  const updateReview = async (review: Review, status: Review['status']) => {
    if (review.finding) return
    await save(withReviewStatus(episode, review.id, status))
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
          {!readOnly && (
            <div className="film-versions-variants">
              <h3>备选剪辑 · 可多选</h3>
              <div className="film-versions-actions" role="group" aria-label="剪辑节奏">
                {styles.map(({ pace, name }) => (
                  <button
                    key={pace}
                    type="button"
                    aria-pressed={paces.includes(pace)}
                    disabled={saving}
                    onClick={() => setPaces(paces.includes(pace) ? paces.filter((item) => item !== pace) : [...paces, pace])}
                  >
                    {name}
                  </button>
                ))}
                <button type="button" aria-label="生成备选剪辑" disabled={saving || !paces.length} onClick={() => void generate()}>
                  {paces.length ? `生成 ${paces.length} 版` : '生成备选'}
                </button>
              </div>
            </div>
          )}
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
              value={donor?.id ?? ''}
              disabled={saving || !donor}
              onChange={(event) => selectB(event.currentTarget.value)}
            >
              {!donor && <option value="">尚无其他版本</option>}
              {others.map((cut) => (
                <option value={cut.id} key={cut.id}>
                  {cut.name}
                </option>
              ))}
            </select>
          </label>
          {donor && (
            <div className="film-versions-switch">
              {onCompare && (
                <>
                  <button type="button" aria-pressed={mode === 'split'} disabled={saving} onClick={() => selectB(donor.id, 'split')}>
                    分屏对比
                  </button>
                  <button type="button" aria-pressed={mode === 'wipe'} disabled={saving} onClick={() => selectB(donor.id, 'wipe')}>
                    滑动对比
                  </button>
                  {mode && (
                    <button type="button" onClick={() => onCompare(undefined)}>
                      退出对比
                    </button>
                  )}
                </>
              )}
              <button type="button" disabled={saving} onClick={() => void switchCut(donor.id)}>
                切到 B
              </button>
              <span>
                {mode ? '在画面下方切换 A / B 声音' : `播放头保持 ${timecode(frame, active.fps)}`}
                {longer && ' · 切到 B 查看较长的尾段'}
              </span>
            </div>
          )}
          {!donor ? (
            <p className="film-versions-empty">{readOnly ? '还没有可对比的版本' : '复制或生成新版本后即可对比'}</p>
          ) : problem ? (
            <p className="film-versions-error" role="alert">
              {problem.message}
              <Said text={problem.detail} />
            </p>
          ) : !differences?.length ? (
            <p className="film-versions-empty">没有差异</p>
          ) : (
            <>
              {!readOnly && <p className="film-versions-empty">从 B 恢复单项或采用整段，关联片段随时间调整。</p>}
              <ol className="film-versions-differences">
                {differences.map((item, index) => (
                  <li key={`${item.kind}-${item.frame}-${index}`}>
                    <button type="button" aria-label={`定位 ${timecode(item.frame, active.fps)}`} onClick={() => onSeek(item.frame)}>
                      <time>{timecode(item.frame, active.fps)}</time>
                      <b>{item.kind}</b>
                      <span>{item.text}</span>
                    </button>
                    {!readOnly && (
                      <div className="film-versions-take">
                        <button
                          type="button"
                          className="film-versions-restore"
                          disabled={saving || !!item.locked || item.protected}
                          data-tip={item.protected ? '请先在检视器中解除镜头保护' : item.locked && lockText(item.locked)}
                          aria-label={`${item.remove ? '从 A 移除' : '从 B 恢复'} ${item.text}`}
                          onClick={() => (item.remove ? setRemoving(item) : void restore(item))}
                        >
                          {item.protected ? '已保护' : item.locked ? '已锁定' : item.remove ? '移除' : '恢复'}
                        </button>
                        {item.whole && !item.locked && (
                          <button
                            type="button"
                            className="film-versions-restore"
                            disabled={saving}
                            aria-label={`从 B 采用整段 ${item.whole.name}`}
                            onClick={() => void restore({ ...item, restore: item.whole!.restore })}
                          >
                            采用整段
                          </button>
                        )}
                      </div>
                    )}
                    {!readOnly && removing === item && (
                      <div className="film-versions-actions">
                        <span>从 A 移除此片段及依附内容？</span>
                        <button type="button" disabled={saving} onClick={() => void restore(item)}>
                          确认移除
                        </button>
                        <button type="button" disabled={saving} onClick={() => setRemoving(undefined)}>
                          取消
                        </button>
                      </div>
                    )}
                  </li>
                ))}
              </ol>
            </>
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
              setComment(text ? { ...(comment.text ? comment : reviewPlace(shown, frame)), text } : NO_COMMENT)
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
              <button
                type="button"
                disabled={readOnly || saving}
                onClick={() => setComment({ text: comment.text, ...reviewPlace(shown, frame) })}
              >
                改到 {timecode(frame, active.fps)}
              </button>
            )}
          </div>
          {reviews.length === 0 ? (
            <p className="film-versions-empty">还没有审阅意见</p>
          ) : (
            <ol className="film-versions-reviews">
              {reviews.map(({ review, time, label }) => {
                const manual = !readOnly && !review.finding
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
                      <b data-status={review.status}>{review.finding?.ignored ? '已忽略' : reviewLabel[review.status]}</b>
                      {review.finding &&
                        (onReview && time ? (
                          <button type="button" disabled={saving} onClick={() => void openReview(review)}>
                            在精修中查看
                          </button>
                        ) : (
                          <span>精修检查</span>
                        ))}
                      {manual && review.status === 'open' && (
                        <button type="button" onClick={() => void updateReview(review, 'changed')}>
                          已修改
                        </button>
                      )}
                      {manual && review.status === 'changed' && (
                        <button type="button" onClick={() => void updateReview(review, 'open')}>
                          复核
                        </button>
                      )}
                      {manual && review.status !== 'approved' && (
                        <button type="button" onClick={() => void updateReview(review, 'approved')}>
                          通过
                        </button>
                      )}
                      {manual && review.status === 'approved' && (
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
