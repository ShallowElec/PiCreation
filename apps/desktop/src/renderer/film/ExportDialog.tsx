/** FFmpeg export dialog: preflight first, then show only the inspection returned by the kernel. */
import { assetUrl } from '@picreation/kernel/shared/api'
import { activeCut, type Episode, type FilmExport } from '@picreation/kernel/shared/film'
import type { CaptionExport, ExportFormat, FilmPreflight } from '@picreation/kernel/shared/filmExport'
import { audible, pictureLength, type Cut } from '@picreation/kernel/shared/timeline'
import { useEffect, useMemo, useRef, useState } from 'react'
import * as act from '../actions'
import { api, randomId } from '../bridge'
import { holds, type Store } from '../store'
import { Chip } from '../ui/labels'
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
            <input
              type="radio"
              name={label}
              aria-label={`${label} ${option.label}`}
              checked={value === option.value}
              onChange={() => onChange(option.value)}
            />
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  )
}

const captionSummary = (captions: CaptionExport, count: number) => {
  if (captions === 'none') return '不导出字幕'
  const label: Record<Exclude<CaptionExport, 'none'>, string> = { srt: 'SRT', embedded: '内嵌', burn: '烧录' }
  return `${label[captions]} ${count} 段`
}

const recordSummary = (record: FilmExport) => {
  const format = record.video.asset.split('.').at(-1)?.toUpperCase() ?? '视频'
  return `${format}${record.subtitles ? ' · SRT' : ''}`
}

function PreviewStrip({ cut }: { cut: Cut }) {
  const clips = cut.clips.filter((clip) => !clip.excluded)
  return (
    <section className="film-export-preview-strip" aria-label="镜头预览">
      {clips.length ? (
        clips.map((clip) => {
          const asset = clip.source?.kind === 'image' ? clip.source.asset : clip.source?.poster
          return asset ? <img key={clip.id} src={assetUrl(asset)} alt={clip.name} /> : <span key={clip.id}>{clip.name}</span>
        })
      ) : (
        <span>暂无画面</span>
      )}
    </section>
  )
}

function Preflight({
  cut,
  output,
  preflight,
  checking,
  problem,
  onSelectIssue,
}: {
  cut: Cut
  output: Output
  preflight: FilmPreflight | null
  checking: boolean
  problem: string | null
  onSelectIssue(id: string | undefined): void
}) {
  const clips = cut.clips.filter((clip) => !clip.excluded)
  const sounds = cut.sounds.filter((sound) => audible(cut, sound.track))
  const frames = preflight?.durationFrames ?? pictureLength(cut)
  const warnings = preflight?.warnings ?? []
  const errors = preflight?.errors ?? []
  return (
    <section className="film-export-preflight" aria-label="待导出预检">
      <div className="film-export-preflight-head">
        <div>
          <strong>待导出预检</strong>
          <small>{cut.name}</small>
        </div>
        <span>
          {formats.find((format) => format.value === output.format)?.label}
          {!checking && preflight?.codec && <Chip>{preflight.codec}</Chip>}
        </span>
      </div>
      <PreviewStrip cut={cut} />
      <p className="film-export-preflight-meta">
        {duration(frames, cut.fps)} · {clips.length} 个画面 · {sounds.length} 段音频 ·{' '}
        {captionSummary(output.captions, cut.captions.length)}
      </p>
      {checking ? (
        <p className="film-export-note">正在检查…</p>
      ) : problem ? (
        <p className="film-export-errors" role="alert">
          {problem}
        </p>
      ) : errors.length ? (
        <div className="film-export-errors" role="alert">
          {errors.map((issue) => (
            <button
              key={`${issue.code}:${issue.item ?? ''}`}
              type="button"
              disabled={!issue.item}
              onClick={() => onSelectIssue(issue.item)}
            >
              {issue.message}
              {issue.item && ' · 定位'}
            </button>
          ))}
        </div>
      ) : warnings.length ? (
        <div className="film-export-warnings">
          {warnings.map((warning) => (
            <button
              key={`${warning.code}:${warning.item ?? ''}`}
              type="button"
              disabled={!warning.item}
              onClick={() => onSelectIssue(warning.item)}
            >
              {warning.message}
              {warning.item && ' · 定位'}
            </button>
          ))}
        </div>
      ) : (
        <p className="film-export-ok">预检通过</p>
      )}
    </section>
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
          <small className="film-export-record-label">
            {label} · {recordSummary(record)}
          </small>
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
  const changeOutput = <K extends keyof Output>(key: K, value: Output[K]) => {
    setOutput((current) => ({ ...current, [key]: value }))
    setReview(null)
  }
  const start = async () => {
    setReview(null)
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
  const blocked = checking || Boolean(job) || !editable || !preflight || Boolean(preflight.errors.length)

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
              onChange={(format) => changeOutput('format', format)}
            />
            <Choice
              label="字幕"
              value={output.captions}
              options={captionOptions}
              disabled={Boolean(job)}
              onChange={(captions) => changeOutput('captions', captions)}
            />
            {job && <progress aria-label="导出进度" value={progress?.done ?? 0} max={progress?.total ?? 100} />}
          </div>
          {shown ? (
            <Inspection record={shown} label={shown.id === currentFresh?.id ? '刚导出' : '历史'} />
          ) : (
            <Preflight cut={cut} output={output} preflight={preflight} checking={checking} problem={problem} onSelectIssue={selectIssue} />
          )}
        </div>
        <footer>
          {history.length > 0 && (
            <label className="film-export-history">
              记录
              <select aria-label="导出记录" value={shown?.id ?? ''} onChange={(event) => setReview(event.target.value || null)}>
                <option value="">当前方案 · 预检</option>
                {history.map((record) => (
                  <option key={record.id} value={record.id}>
                    {new Date(record.created).toLocaleString('zh-CN', { hour12: false })} · {recordSummary(record)}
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
