import type { EditReview } from '@picreation/kernel/shared/editReview'
import type { Episode } from '@picreation/kernel/shared/film'
import { filmUnderWay } from '@picreation/kernel/shared/filmExport'
import { findingLabels } from '@picreation/kernel/shared/filmReview'
import { plotOf, shapeOf, updatedNote } from '@picreation/kernel/shared/takes'
import type { Cut } from '@picreation/kernel/shared/timeline'
import { memo, useEffect, useMemo, useState } from 'react'
import { wordsOf } from '../../shared/failure'
import { failed } from '../actions'
import { api, randomId } from '../bridge'
import { holds, useStore, type Store } from '../store'
import { Meter } from '../ui/meters'
import { timecode } from './assemble'
import { useFilm, useSeen } from './project'

interface Props {
  store: Store
  episode: Episode
  cut: Cut
  onSeek(frame: number): void
}

const names: Record<EditReview['events'][number]['kind'], string> = {
  shot: '镜头',
  cut: '切点',
  transition: '转场',
  motion: '运动',
  caption: '字幕',
  dialogue: '对白',
  sound: '声音',
  overlay: '叠加',
  character: '人物',
  marker: '标记',
}
const pageSize = 12

function Results({ report, fps, onSeek }: { report: EditReview; fps: number; onSeek: Props['onSeek'] }) {
  const { events, ranges, findings, notices, reused, checked, pending } = report
  const [list, select] = useState(findings.length ? '疑点' : events.length ? '工程事件' : '待查范围')
  const [page, turn] = useState(0)
  const sizes = { 工程事件: events.length, 疑点: findings.length, 待查范围: ranges.length }
  const start = page * pageSize
  const end = start + pageSize
  const pages = Math.ceil((list === '疑点' ? findings : list === '工程事件' ? events : ranges).length / pageSize)
  const row = (key: string | number, frame: number, title: string, text: string) => {
    const time = timecode(frame, fps)
    return (
      <li key={key}>
        <button className="studio-point" type="button" aria-label={`定位${title} ${time} ${text}`} onClick={() => onSeek(frame)}>
          <time>
            {time} · {title}
          </time>
          {text}
        </button>
      </li>
    )
  }
  return (
    <>
      <p role="status">
        {[checked && `本次检查 ${checked} 段`, reused && `复用 ${reused} 段`, pending && `待查 ${pending} 段`]
          .filter(Boolean)
          .join(' · ') || '暂无可检查的区段。'}
      </p>
      {!!notices.length && (
        <div className="studio-list" tabIndex={0} aria-label="检查提示">
          {notices.map((text, i) => (
            <p key={i} className="studio-warning">
              {text}
            </p>
          ))}
        </div>
      )}
      <div className="studio-row" role="group" aria-label="检查结果">
        {Object.entries(sizes).map(([label, count]) => (
          <button
            key={label}
            type="button"
            aria-pressed={label === list}
            disabled={!count}
            onClick={() => {
              select(label)
              turn(0)
            }}
          >
            {label} {count}
          </button>
        ))}
      </div>
      {pages > 0 && (
        <ol key={list + page} className="studio-list" aria-label={list}>
          {list === '疑点'
            ? findings.slice(start, end).map(({ frame, code, text }, i) => row(i, frame, findingLabels[code], text))
            : list === '工程事件'
              ? events
                  .slice(start, end)
                  .map(({ id, label, kind, frame, pending }) => row(id, frame, names[kind] + (pending ? ' · 待查' : ''), label))
              : ranges.slice(start, end).map(({ start, end }) => row(start, start, '待查范围', `至 ${timecode(end - 1, fps)}`))}
        </ol>
      )}
      {pages > 1 && (
        <div className="studio-row">
          <button type="button" disabled={!page} onClick={() => turn(page - 1)}>
            上一页
          </button>
          <span>
            {page + 1} / {pages}
          </span>
          <button type="button" disabled={page + 1 === pages} onClick={() => turn(page + 1)}>
            下一页
          </button>
        </div>
      )}
    </>
  )
}

export const EventReview = memo(function EventReview(props: Props) {
  const { store, episode, cut } = props
  const { status, film } = useFilm(store)
  const seen = useSeen(plotOf(film), shapeOf(cut))
  const key = useStore(store, (s) =>
    s.online && !s.paused && !s.signedOut && !s.closed && holds(s, 'own') && holds(s, 'edit')
      ? JSON.stringify([s.principal.account, s.principal.id, s.documentId, episode.id, cut.id, seen, store.cuts])
      : undefined,
  )
  if (!key || status !== 'saved') return <p>请先保存剪辑，并确认账号有本地检查权限。</p>
  return <Inspection key={key} {...props} />
})

/** Opening this section only reads coverage. Rendering starts with the explicit scan action. */
function Inspection({ store, episode, cut, onSeek }: Props) {
  const [target] = useState(() => ({ documentId: store.state.documentId, episodeId: episode.id, cutId: cut.id }))
  const [{ request, of }, load] = useState<{ request: { job?: string }; of: Cut }>({ request: {}, of: cut })
  const job = useStore(store, (s) => (s.filmJob?.id === request.job ? s.filmJob : undefined))
  const [result, show] = useState<{ report: EditReview; of: Cut; job?: string }>()
  const [problem, fail] = useState('')
  const [busy, setBusy] = useState(true)
  useEffect(() => {
    let here = true
    let running = true
    void api.agentEditReview({ ...target, rev: store.state.rev, ...request }).then(
      async (reply) => {
        if (!here) return
        running = false
        if (reply.workedOn && reply.workedOn.rev > store.state.rev) await store.received(target.documentId, reply.workedOn.rev)
        if (!here) return
        setBusy(false)
        show({ report: reply, of: reply.workedOn?.cut ?? of, ...request })
      },
      (error: unknown) => {
        if (!here) return
        running = false
        setBusy(false)
        fail(wordsOf(error, request.job ? '未能复查改动' : '未能读取工程检查结果').message)
      },
    )
    return () => {
      here = false
      if (running && request.job) void api.cancelFilm(request.job).catch(failed)
    }
  }, [request, of, store, target])
  const updated = useMemo(() => {
    if (!result || result.of === cut) return ''
    // The report covers the programme, not excluded shots or another card showing the same file.
    const ids = result.of.clips.flatMap(({ id, follows, excluded, source }, i) =>
      follows && !excluded && source?.asset !== cut.clips[i]?.source?.asset ? [id] : [],
    )
    return ids.length ? updatedNote(result.of, cut, episode, { ids }) : ''
  }, [result, cut, episode])
  const run = (scan: boolean) => {
    fail('')
    setBusy(true)
    load({ request: scan ? { job: randomId() } : {}, of: cut })
  }
  return (
    <section className="studio-section" aria-label="工程检查">
      <div className="studio-row">
        <h3>本地检查</h3>
        {busy ? (
          <>
            {filmUnderWay(job) ? (
              <Meter
                progress
                label={job.state === 'queued' ? '排队中' : '正在复查'}
                value={job.progress}
                max={100}
                valueText={`${job.progress}%`}
              />
            ) : (
              <span role="status">{request.job ? '正在复查…' : '正在读取…'}</span>
            )}
            {request.job && (
              <button type="button" onClick={() => run(false)}>
                停止复查
              </button>
            )}
          </>
        ) : result ? (
          <button type="button" className="studio-primary" disabled={!result.report.pending && !updated} onClick={() => run(true)}>
            复查改动
          </button>
        ) : (
          <button type="button" onClick={() => run(false)}>
            重试检查
          </button>
        )}
      </div>
      {!result?.report.notices.length && <p>只检查技术疑点，不判断表演和剪辑效果。</p>}
      {updated && <p role="status">{updated}</p>}
      {problem && <p role="alert">{problem}</p>}
      {result && <Results key={result.job} report={result.report} fps={cut.fps} onSeek={onSeek} />}
    </section>
  )
}
