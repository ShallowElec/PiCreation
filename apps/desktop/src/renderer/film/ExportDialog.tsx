/** FFmpeg export dialog: preflight first, then show only the inspection returned by the kernel. */
import { assetUrl } from '@picreation/kernel/shared/api'
import { activeCut, type Episode, type FilmExport } from '@picreation/kernel/shared/film'
import type { CaptionExport, ExportFormat, FilmPreflight } from '@picreation/kernel/shared/filmExport'
import { useEffect, useMemo, useRef, useState } from 'react'
import * as act from '../actions'
import { api, randomId } from '../bridge'
import { holds, type Store } from '../store'
import './exportDialog.css'

export interface ExportDialogProps {
  store: Store
  episode: Episode
  onClose(): void
  onSelect(id: string): void
}

type Output = { format: ExportFormat; captions: CaptionExport }

const formats: readonly { value: ExportFormat; label: string }[] = [
  { value: 'mp4', label: 'MP4' },
  { value: 'webm', label: 'WebM' },
]
const captionOptions: readonly { value: CaptionExport; label: string }[] = [
  { value: 'none', label: '不导出' },
  { value: 'srt', label: '单独 SRT' },
  { value: 'embedded', label: '内嵌字幕' },
  { value: 'burn', label: '烧录字幕' },
]

const duration = (frames: number, fps: number) => {
  const seconds = frames / fps
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`
}
const issueText = (preflight: FilmPreflight | null) => preflight?.errors.map((issue) => issue.message) ?? []
const errorText = (error: unknown) => (error instanceof Error ? error.message : '导出失败，请重试')

function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string
  value: T
  options: readonly { value: T; label: string }[]
  onChange(value: T): void
  disabled?: boolean
}) {
  return (
    <fieldset className="film-export-choice" disabled={disabled}>
      <legend>{label}</legend>
      <div>
        {options.map((option) => (
          <label key={option.value}>
            <input type="radio" name={label} checked={value === option.value} onChange={() => onChange(option.value)} />
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  )
}

function Inspection({ record, label }: { record: FilmExport; label: string }) {
  const saveSubtitles = () => {
    if (!record.subtitles) return
    const url = URL.createObjectURL(new Blob([record.subtitles], { type: 'text/plain;charset=utf-8' }))
    act.download(url, `${record.name}.srt`)
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }
  return (
    <section className="film-export-result" aria-label="导出验片">
      <video controls preload="metadata" src={assetUrl(record.video.asset)} poster={record.video.poster && assetUrl(record.video.poster)} />
      <div className="film-export-result-head">
        <div>
          <strong>{record.name}</strong>
          <small className="film-export-record-label">{label}</small>
          <span>
            {record.video.width} × {record.video.height} · {duration(record.frames, record.fps)} · {record.fps} fps ·{' '}
            {record.audio ? '有声音' : '无声音'}
          </span>
        </div>
        <div className="film-export-actions">
          <button
            type="button"
            className="pill"
            onClick={() => act.download(assetUrl(record.video.asset), `${record.name}.${record.video.asset.split('.').at(-1) ?? 'mp4'}`)}
          >
            下载视频
          </button>
          {record.subtitles && (
            <button type="button" className="pill" onClick={saveSubtitles}>
              下载 SRT
            </button>
          )}
        </div>
      </div>
      <section className="film-export-stills" aria-label="首中尾帧">
        {record.stills.map((still, index) => (
          <img key={index} src={assetUrl(still.asset)} alt={still.name} />
        ))}
      </section>
      {record.warnings?.map((warning, index) => (
        <p key={`${warning.code}:${warning.start ?? index}`} className="film-export-warning">
          {warning.message}
        </p>
      ))}
      {record.black.length > 0 ? (
        <p className="film-export-warning">检测到 {record.black.length} 段黑场，请核对。</p>
      ) : (
        <p className="film-export-ok">未检测到黑场。</p>
      )}
    </section>
  )
}

/** The modal never claims a file exists before `exportFilm` returns an inspected project asset. */
export function ExportDialog({ store, episode, onClose, onSelect }: ExportDialogProps) {
  const cut = activeCut(episode)
  const [output, setOutput] = useState<Output>({ format: 'mp4', captions: 'none' })
  const [preflight, setPreflight] = useState<FilmPreflight | null>(null)
  const [checking, setChecking] = useState(true)
  const [problem, setProblem] = useState<string | null>(null)
  const [job, setJob] = useState<string | null>(null)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [fresh, setFresh] = useState<{ episodeId: string; record: FilmExport } | null>(null)
  const [review, setReview] = useState<string | null>(null)
  const close = useRef<HTMLButtonElement>(null)
  const editable = holds(store.state, 'edit')
  const payload = useMemo(
    () => ({ documentId: store.state.documentId, episodeId: episode.id, cut, ...output }),
    [cut, episode.id, output, store.state.documentId],
  )
  const currentFresh = fresh?.episodeId === episode.id && fresh.record.cutId === cut.id ? fresh.record : undefined
  const history = useMemo(() => {
    const stored = episode.exports.filter((record) => record.cutId === cut.id)
    return currentFresh ? [currentFresh, ...stored.filter((record) => record.id !== currentFresh.id)] : stored
  }, [cut.id, currentFresh, episode.exports])
  const shown = review ? history.find((record) => record.id === review) : undefined

  useEffect(() => {
    close.current?.focus()
  }, [])
  useEffect(() => {
    setFresh(null)
    setReview(null)
  }, [episode.id, cut.id])
  useEffect(() => {
    let live = true
    setChecking(true)
    setProblem(null)
    void api.checkFilm(payload).then(
      (next) => {
        if (!live) return
        setPreflight(next)
        setChecking(false)
      },
      (error: unknown) => {
        if (!live) return
        setProblem(errorText(error))
        setPreflight(null)
        setChecking(false)
      },
    )
    return () => {
      live = false
    }
  }, [payload])

  const selectIssue = (id: string | undefined) => {
    if (!id) return
    onClose()
    onSelect(id)
  }
  const start = async () => {
    setProblem(null)
    setChecking(true)
    try {
      const latest = await api.checkFilm(payload)
      setPreflight(latest)
      if (latest.errors.length) return
      const nextJob = randomId()
      setJob(nextJob)
      setProgress({ done: 0, total: 100 })
      const stop = api.on('export', (event) => event.job === nextJob && setProgress({ done: event.done, total: event.total }))
      try {
        const record = await api.exportFilm(payload, nextJob)
        setFresh({ episodeId: episode.id, record })
        setReview(record.id)
      } finally {
        stop()
        setJob(null)
      }
    } catch (error) {
      setProblem(errorText(error))
    } finally {
      setChecking(false)
    }
  }
  const cancel = () => {
    if (!job) return
    void api.cancelFilm(job).catch((error: unknown) => setProblem(errorText(error)))
  }
  const issues = issueText(preflight)
  const blocked = checking || Boolean(job) || !editable || Boolean(preflight?.errors.length)

  return (
    <div className="film-export-backdrop" onPointerDown={(event) => event.target === event.currentTarget && !job && onClose()}>
      <section
        className="film-export-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="导出成片"
        onKeyDown={(event) => event.key === 'Escape' && !job && onClose()}
      >
        <header>
          <div>
            <h2>导出成片</h2>
            <span>
              {cut.width} × {cut.height} · {cut.fps} fps
            </span>
          </div>
          <button ref={close} type="button" className="icon-button" aria-label="关闭" disabled={Boolean(job)} onClick={onClose}>
            ×
          </button>
        </header>
        <div className="film-export-body">
          <div className="film-export-options">
            <Choice
              label="格式"
              value={output.format}
              options={formats}
              disabled={Boolean(job)}
              onChange={(format) => setOutput((current) => ({ ...current, format }))}
            />
            <Choice
              label="字幕"
              value={output.captions}
              options={captionOptions}
              disabled={Boolean(job)}
              onChange={(captions) => setOutput((current) => ({ ...current, captions }))}
            />
            {checking && <p className="film-export-note">正在检查媒体与导出条件…</p>}
            {issues.length > 0 && (
              <div className="film-export-errors" role="alert">
                {preflight?.errors.map((issue) => (
                  <button
                    key={`${issue.code}:${issue.item ?? ''}`}
                    type="button"
                    disabled={!issue.item}
                    onClick={() => selectIssue(issue.item)}
                  >
                    {issue.message}
                    {issue.item && ' · 定位'}
                  </button>
                ))}
              </div>
            )}
            {preflight?.warnings.map((warning) => (
              <p key={`${warning.code}:${warning.item ?? ''}`} className="film-export-warning">
                {warning.message}
              </p>
            ))}
            {problem && (
              <p className="film-export-errors" role="alert">
                {problem}
              </p>
            )}
            {job && <progress aria-label="导出进度" value={progress?.done ?? 0} max={progress?.total ?? 100} />}
          </div>
          {shown && <Inspection record={shown} label={shown.id === currentFresh?.id ? '刚导出' : '历史'} />}
        </div>
        <footer>
          {history.length > 0 && (
            <label className="film-export-history">
              记录
              <select aria-label="导出记录" value={shown?.id ?? ''} onChange={(event) => setReview(event.target.value || null)}>
                <option value="">不查看</option>
                {history.map((record) => (
                  <option key={record.id} value={record.id}>
                    {new Date(record.created).toLocaleString('zh-CN', { hour12: false })}
                  </option>
                ))}
              </select>
            </label>
          )}
          <span />
          {job ? (
            <button type="button" className="pill" onClick={cancel}>
              取消
            </button>
          ) : (
            <button type="button" className="pill primary" disabled={blocked} onClick={() => void start()}>
              导出
            </button>
          )}
        </footer>
      </section>
    </div>
  )
}
