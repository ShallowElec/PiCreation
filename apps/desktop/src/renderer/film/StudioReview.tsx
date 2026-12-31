import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { replaceEpisode, type Review } from '@picreation/kernel/shared/film'
import { findingLabels } from '@picreation/kernel/shared/filmReview'
import type { Worded } from '@picreation/kernel/shared/reason'
import { repairLoopSchema, repairSchedule } from '@picreation/kernel/shared/repairLoop'
import { reviewFrame } from '@picreation/kernel/shared/reviews'
import { plotOf, shapeOf } from '@picreation/kernel/shared/takes'
import { endOf, filmLength } from '@picreation/kernel/shared/timeline'
import { wordsOf } from '../../shared/failure'
import { Said } from '../said'
import { holds, useStore } from '../store'
import { timecode } from './assemble'
import { useCreateRange } from './CreateRhythm'
import { toggleChoice } from './DeliveryChoices'
import { finishJob, staleFinish, type FinishAction } from './finishJob'
import type { StudioTab } from './productionJob'
import { BudgetFields, parseCap } from './StudioBatch'
import { StudioDirectionConsent } from './StudioDirectionConsent'
import { useSeen } from './project'

const maxIssues = 24
const statuses = { open: '待修复', changed: '待复核', approved: '已通过', ignored: '已忽略' }
const decisions = {
  open: [['ignore', '忽略']],
  ignored: [['ignore', '恢复']],
  changed: [
    ['approved', '复核通过'],
    ['open', '重新打开'],
  ],
  approved: [['open', '重新打开']],
} as const

type Decision = Extract<FinishAction, { type: 'review' }>['status']

export function StudioReview(view: StudioTab) {
  const { editor, episode, propose } = view
  const [notice, tell] = useState<Worded & { saving?: boolean; error?: boolean }>()
  const current = notice?.saving ? { ...view, busy: true } : view
  const disabled = current.busy || view.readOnly || !!view.blocked
  const { played, chooser, scope, start, end } = useCreateRange(current)
  const length = useMemo(() => (scope.range ? filmLength(played) : end), [played, scope.range, end])
  const picture = useMemo(
    () => played.clips.some((clip) => clip.start < end && endOf(clip) > start && clip.source && clip.source.kind !== 'audio'),
    [played, start, end],
  )
  const invalid = !!scope.range && (start < 0 || start >= end || end > length)
  const empty = !length && !episode.story.shots.length && !episode.story.script.trim()
  const latest = useRef<StudioTab | undefined>(view)
  useLayoutEffect(() => {
    latest.current = view
    return () => {
      latest.current = undefined
    }
  })

  // Review decisions edit the saved finding, never the proposed cut or a copy of the report.
  const decide = async (review: Review, status: Decision) => {
    if (disabled) return
    tell({ message: '正在保存审片问题…', saving: true })
    try {
      const { next, notices } = await finishJob({ action: { type: 'review', review, status } }, view, () => latest.current)
      if (!(await editor.flush())) throw new Error('审片问题尚未保存，请检查保存状态后重试')
      if (next && !editor.isCurrent(replaceEpisode(editor.film, next))) throw new Error(staleFinish)
      tell({ message: notices.join(' ') })
    } catch (error) {
      tell({ ...wordsOf(error, '未能保存审片问题，请重试'), error: true })
    }
  }

  return (
    <>
      <section className="studio-section">
        <h4>审片</h4>
        {length ? chooser : <p>{empty ? '请先添加剧本、分镜或时间线素材。' : '时间线为空，仅核对剧本和分镜。'}</p>}
        {invalid ? (
          <p className="studio-error" role="alert">
            请重新标记入出点。
          </p>
        ) : (
          length > 0 && (
            <p className="studio-note">
              {scope.range ? '核对片段时长、接戏与字幕。' : '核对剧本、漏镜、时长、接戏与字幕。'}
              渲染检查黑场、定格、运动跳变、闪烁、色差和静音。
            </p>
          )
        )}
        <button
          type="button"
          className="studio-primary"
          disabled={disabled || invalid || empty}
          onClick={() => propose({ type: 'auditProgram', ...scope })}
        >
          本地审片
        </button>
        {!invalid && picture && (
          <>
            <p className="studio-note">核对人物、形体、视线和空间连续性，可另选分镜与台词。</p>
            <StudioDirectionConsent view={current} range={{ start, end }} />
          </>
        )}
        {!invalid && !picture && !!length && <p className="studio-note">范围内没有可供小派审看的主轨画面。</p>}
      </section>
      <section className="studio-section">
        {notice && (
          <div className={notice.error ? 'studio-error' : 'studio-note'} role={notice.error ? 'alert' : 'status'}>
            {notice.message}
            <Said text={notice.detail} />
          </div>
        )}
        <Report
          key={scope.range ? `${start}:${end}` : 'whole'}
          view={current}
          length={length}
          range={scope.range}
          disabled={disabled || invalid}
          decide={(review, status) => void decide(review, status)}
        />
      </section>
    </>
  )
}

function Report({
  view,
  length,
  range,
  disabled,
  decide,
}: {
  view: StudioTab
  length: number
  range: StudioTab['range']
  disabled: boolean
  decide(review: Review, status: Decision): void
}) {
  const { episode, cut, onSeek, onInspect, store } = view
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const [filter, setFilter] = useState('all')
  const [page, setPage] = useState(0)
  const [chosen, select] = useState<{ seen: number; ids: string[] }>()
  const seen = useSeen(plotOf(view.editor.film), shapeOf(cut))
  const setChosen = (ids: string[]) => select({ seen, ids })
  const issues = useMemo(() => {
    if (!episode.reviews.length) return []
    const items = new Set([cut.clips, cut.overlays ?? [], cut.sounds, cut.captions].flatMap((track) => track.map((item) => item.id)))
    return episode.reviews
      .flatMap((review) => {
        if (review.cutId !== cut.id || !review.finding) return []
        const frame = reviewFrame(review, cut, episode)
        if (range && (frame < range.start || frame >= range.end)) return []
        const { item, ignored, code } = review.finding
        const status = ignored ? ('ignored' as const) : review.status
        return [{ review, frame, status, code, inspect: item && items.has(item) ? item : undefined }]
      })
      .sort((a, b) => a.frame - b.frame)
  }, [episode, cut, range])
  const visible = useMemo(() => (filter === 'all' ? issues : issues.filter((issue) => issue.status === filter)), [issues, filter])
  const pending = useMemo(() => visible.filter(({ status }) => status === 'open'), [visible])
  const ids = useMemo(
    () => (chosen?.seen === seen ? pending.filter(({ review }) => chosen.ids.includes(review.id)).map(({ review }) => review.id) : []),
    [pending, chosen, seen],
  )
  const selectable = !view.readOnly && mayRun
  const pages = Math.ceil(visible.length / maxIssues)
  const current = Math.max(0, Math.min(page, pages - 1))
  const rows = pages > 1 ? visible.slice(current * maxIssues, (current + 1) * maxIssues) : visible
  const otherPages = pages > 1 && ids.length ? ids.length - rows.filter(({ review }) => ids.includes(review.id)).length : 0

  return (
    <>
      <div className="studio-row">
        <h4>
          {range ? '区间问题' : '审片报告'} · {issues.length}
        </h4>
        {!!issues.length && (
          <select
            aria-label="问题状态"
            value={filter}
            onChange={(e) => {
              setFilter(e.currentTarget.value)
              setPage(0)
              setChosen([])
            }}
          >
            <option value="all">全部状态</option>
            {Object.entries(statuses).map(([status, name]) => (
              <option key={status} value={status}>
                {name}
              </option>
            ))}
          </select>
        )}
      </div>
      {!visible.length ? (
        <p className="studio-note">{issues.length ? '没有符合此状态的问题。' : '保存审片结果后，可在这里定位和修复问题。'}</p>
      ) : (
        <ol key={current} className="studio-list" aria-label="审片问题">
          {rows.map(({ review, frame, status, code, inspect }) => {
            const time = timecode(frame, cut.fps)
            const label = `${time} ${review.text}`
            const checked = ids.includes(review.id)
            return (
              <li key={review.id}>
                <div className="studio-row">
                  {status === 'open' && selectable ? (
                    <label className="studio-check">
                      <input
                        type="checkbox"
                        aria-label={`选择 ${label}`}
                        checked={checked}
                        disabled={disabled || (!checked && ids.length >= maxIssues)}
                        onChange={() => setChosen(toggleChoice(ids, review.id))}
                      />
                      {findingLabels[code]}
                    </label>
                  ) : (
                    <strong>{findingLabels[code]}</strong>
                  )}
                  {frame < length && (
                    <button type="button" aria-label={`定位 ${label}`} onClick={() => onSeek(frame)}>
                      <time>{time}</time>
                    </button>
                  )}
                  <span>{statuses[status]}</span>
                </div>
                <p>{review.text}</p>
                <div className="studio-row">
                  {inspect && (
                    <button type="button" disabled={view.busy} aria-label={`检视 ${label}`} onClick={() => onInspect(inspect)}>
                      检视片段
                    </button>
                  )}
                  {!view.readOnly &&
                    decisions[status].map(([next, name]) => (
                      <button
                        key={next}
                        type="button"
                        disabled={disabled}
                        aria-label={`${name} ${label}`}
                        onClick={() => decide(review, next)}
                      >
                        {name}
                      </button>
                    ))}
                </div>
              </li>
            )
          })}
        </ol>
      )}
      {pages > 1 && (
        <div className="studio-row">
          <button type="button" disabled={!current} onClick={() => setPage(current - 1)}>
            上一页
          </button>
          <span>
            {current + 1} / {pages}
          </span>
          <button type="button" disabled={current === pages - 1} onClick={() => setPage(current + 1)}>
            下一页
          </button>
        </div>
      )}
      {!!pending.length &&
        !view.readOnly &&
        (mayRun ? (
          <div className="studio-row">
            <button
              type="button"
              disabled={disabled || (!ids.length && !rows.some(({ status }) => status === 'open'))}
              onClick={() => setChosen(ids.length ? [] : rows.flatMap(({ review, status }) => (status === 'open' ? review.id : [])))}
            >
              {ids.length ? '清空选择' : pages > 1 ? '全选本页待修复' : '全选待修复'}
            </button>
            <span role="status">
              已选 {ids.length} / {maxIssues} 项{otherPages > 0 && ` · 其中 ${otherPages} 项在其他页`}
            </span>
          </div>
        ) : (
          <p className="studio-note">迭代修复需要运行权限。</p>
        ))}
      {selectable && !!ids.length && <Repair key={JSON.stringify(ids)} view={view} ids={ids} disabled={disabled} />}
    </>
  )
}

function Repair({ view, ids, disabled }: { view: StudioTab; ids: string[]; disabled: boolean }) {
  const [rounds, setRounds] = useState(1)
  const [generate, setGenerate] = useState(false)
  const [currency, setCurrency] = useState(() => view.store.state.preferences.budget?.currency ?? 'CNY')
  const [amount, setAmount] = useState('0')
  // Ask the local scheduler which shots could use a recipe. No provider estimate or submission is made here.
  const eligible = useMemo(() => {
    const op = repairLoopSchema.safeParse({ type: 'repairLoop', ids, rounds, generate: true, cap: { amount: 0, currency: 'CNY' } })
    return op.success ? repairSchedule(view.episode, view.cut, op.data).generate.length : undefined
  }, [view.episode, view.cut, ids, rounds])
  if (eligible === undefined) return <p role="alert">审片问题无效，请重新选择。</p>
  const generating = generate && eligible > 0
  const cap = generating ? parseCap(amount, currency) : undefined
  const invalid = generating && !cap
  return (
    <>
      <div className="studio-row">
        <h4>迭代修复</h4>
        <select
          aria-label="修复轮数上限"
          value={rounds}
          disabled={disabled}
          onChange={(e) => {
            setRounds(Number(e.currentTarget.value))
            setGenerate(false)
          }}
        >
          {[1, 2, 3].map((n) => (
            <option key={n} value={n}>
              最多 {n} 轮
            </option>
          ))}
        </select>
      </div>
      <p className="studio-note">每轮本地复检，未改善的候选自动回退。确认计划后才执行，应用前可对比。</p>
      {eligible > 0 && (
        <label className="studio-check">
          <input
            type="checkbox"
            aria-label="允许重新生成"
            disabled={disabled}
            checked={generate}
            onChange={(e) => {
              setGenerate(e.currentTarget.checked)
              setAmount('0')
            }}
          />
          允许按原参数重新生成 · 最多 {eligible} 镜
        </label>
      )}
      {generating && (
        <>
          <BudgetFields currency={currency} amount={amount} onCurrency={setCurrency} onAmount={setAmount} disabled={disabled} />
          {invalid && (
            <p role="alert" className="studio-error">
              请输入币种和 0 至 10 亿的费用上限。
            </p>
          )}
          <p className="studio-note">上限为本次总额，0 仅允许免费生成。每个镜头最多生成一次，回退不会退还已产生的费用。</p>
        </>
      )}
      <button
        type="button"
        className="studio-primary"
        disabled={disabled || invalid}
        onClick={() => view.propose({ type: 'repairLoop', ids, rounds, ...(cap && { generate: true, cap }) })}
      >
        查看修复计划
      </button>
    </>
  )
}
