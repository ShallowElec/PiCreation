/**
 * FFmpeg export dialog: preflight first, then the project's export as the kernel tells of it, and only its own inspection
 * of the file. The export goes on without the dialog, which may be closed over it and opened on it again.
 */
import { assetUrl } from '@picreation/kernel/shared/api'
import { activeCut, type Episode, type FilmExport } from '@picreation/kernel/shared/film'
import type { CaptionExport, ExportFormat, FilmJob, FilmPreflight } from '@picreation/kernel/shared/filmExport'
import { audible, pictureLength, type Cut } from '@picreation/kernel/shared/timeline'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import * as act from '../actions'
import { api } from '../bridge'
import { useEscapeBack } from '../modal'
import { holds, useStore, type Store } from '../store'
import { Switch } from '../ui/inputs'
import { Chip } from '../ui/labels'
import { Meter } from '../ui/meters'
import { exportRecord, exportUnderWay, mayCancel } from './exports'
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

const underWay: Record<FilmJob['kind'], string> = { export: '正在导出', transcribe: '正在转写', detach: '正在分离原声' }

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
  failure,
  onSelectIssue,
}: {
  cut: Cut
  output: Output
  preflight: FilmPreflight | null
  checking: boolean
  problem: string | null
  /** Why the export just made failed. */
  failure: string | undefined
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
      {failure && (
        <p className="film-export-errors" role="alert">
          导出失败：{failure}
        </p>
      )}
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

function UnderWay({ job }: { job: FilmJob }) {
  return (
    <section className="film-export-preflight" aria-label={underWay[job.kind]}>
      <div className="film-export-preflight-head">
        <div>
          <strong>{underWay[job.kind]}</strong>
          <small>{job.cut}</small>
        </div>
        <span>{formats.find((format) => format.value === job.output?.format)?.label}</span>
      </div>
      {job.kind === 'export' && <Meter progress label="进度" valueText={`${job.progress}%`} value={job.progress} max={100} />}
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

/** What an export is set up, followed and looked at in, which holds the keys over whatever is under it. */
function Frame({ size, onClose, children }: { size?: string; onClose(): void; children: ReactNode }) {
  const close = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    close.current?.focus()
  }, [])
  useEscapeBack('film-export', onClose)
  return (
    <div className="film-export-backdrop" onPointerDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="film-export-dialog" role="dialog" aria-modal="true" aria-label="导出成片">
        <header>
          <div>
            <h2>导出成片</h2>
            {size && <span>{size}</span>}
          </div>
          <button ref={close} type="button" className="icon-button" aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </header>
        {children}
      </section>
    </div>
  )
}

/** One export's record alone, over whatever the window shows, as 查看 on the toast that tells of it asks. */
export function ExportRecord({ store }: { store: Store }) {
  const record = useStore(store, (s) => s.exportDialog?.record)
  if (!record) return null
  return (
    <Frame onClose={() => store.set({ exportDialog: null })}>
      <Inspection record={record} label="刚导出" />
    </Frame>
  )
}

/** The modal never claims a file exists before the kernel put its inspected record in the film. */
export function ExportDialog({ store, episode, onClose, onSelect }: ExportDialogProps) {
  const cut = activeCut(episode)
  const doc = useStore(store, (s) => s.doc)
  const job = useStore(store, (s) => s.filmJob)
  const running = job?.state === 'running' ? job : undefined
  const exporting = useStore(store, exportUnderWay)?.id
  const [chosen, setChosen] = useState<Output>({ format: 'mp4', captions: 'none' })
  const mark = useStore(store, (s) => s.preferences.aiMark)
  const [preflight, setPreflight] = useState<FilmPreflight | null>(null)
  const [checking, setChecking] = useState(true)
  const [problem, setProblem] = useState<string | null>(null)
  // The export looked at: the one under way, through to its record, or one chosen from 记录.
  const [at, setAt] = useState<string | null>(null)
  const editable = holds(store.state, 'edit')
  const payload = useMemo(
    () => ({ documentId: store.state.documentId, episodeId: episode.id, cut, ...chosen }),
    [cut, episode.id, chosen, store.state.documentId],
  )
  const history = useMemo(() => episode.exports.filter((record) => record.cutId === cut.id), [cut.id, episode.exports])
  // One of another cut, as when the cut was switched while it was made, is found in the film.
  const shown = useMemo(
    () => (at === null ? undefined : (history.find((record) => record.id === at) ?? exportRecord(doc, at))),
    [at, doc, history],
  )
  const records = shown && !history.includes(shown) ? [shown, ...history] : history
  const output = running?.output ?? chosen

  // Another cut brings records of its own. The project's last export is looked at first when it failed and was of this cut,
  // for why; one under way, whichever cut it is of, is looked at until it ends. The episodes' cuts share their ids.
  useEffect(() => {
    const last = store.state.filmJob
    const ofThis = last?.output?.episodeId === episode.id && last.output.cutId === cut.id
    setAt(last?.state === 'failed' && ofThis ? last.id : null)
  }, [store, episode.id, cut.id])
  useEffect(() => {
    if (exporting) setAt(exporting)
  }, [exporting, episode.id, cut.id])
  const busy = running !== undefined
  useEffect(() => {
    // Nothing can start meanwhile, and the check would try the encoder the export is using.
    if (busy) return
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
  }, [payload, busy])

  const selectIssue = (id: string | undefined) => {
    if (!id) return
    onClose()
    onSelect(id)
  }
  const choose = <K extends keyof Output>(key: K, value: Output[K]) => {
    setChosen((current) => ({ ...current, [key]: value }))
    setAt(null)
  }
  const start = async () => {
    setAt(null)
    setProblem(null)
    setChecking(true)
    try {
      const latest = await api.checkFilm(payload)
      setPreflight(latest)
      if (latest.errors.length) return
      const { id } = await api.exportFilm({ ...payload, mark })
      setAt(id)
    } catch (error) {
      setProblem(errorText(error))
    } finally {
      setChecking(false)
    }
  }
  const blocked = checking || busy || !editable || !preflight || Boolean(preflight.errors.length)

  return (
    <Frame size={`${cut.width} × ${cut.height} · ${cut.fps} fps`} onClose={onClose}>
      <div className="film-export-body">
        <div className="film-export-options">
          <Choice label="格式" value={output.format} options={formats} disabled={busy} onChange={(format) => choose('format', format)} />
          <Choice
            label="字幕"
            value={output.captions}
            options={captionOptions}
            disabled={busy}
            onChange={(captions) => choose('captions', captions)}
          />
          <div className="film-export-switch">
            AI 标识
            <Switch
              checked={running?.output?.mark ?? mark}
              label="AI 标识"
              disabled={busy}
              onChange={(on) => {
                act.setAiMark(store, on)
                setAt(null)
              }}
            />
          </div>
        </div>
        {shown ? (
          <Inspection record={shown} label={shown.id === job?.id ? '刚导出' : '历史'} />
        ) : running ? (
          <UnderWay job={running} />
        ) : (
          <Preflight
            cut={cut}
            output={output}
            preflight={preflight}
            checking={checking}
            problem={problem}
            failure={job?.id === at ? job?.error : undefined}
            onSelectIssue={selectIssue}
          />
        )}
      </div>
      <footer>
        {records.length > 0 && (
          <label className="film-export-history">
            记录
            <select aria-label="导出记录" value={shown?.id ?? ''} onChange={(event) => setAt(event.target.value || null)}>
              <option value="">{running ? underWay[running.kind] : '当前方案 · 预检'}</option>
              {records.map((record) => (
                <option key={record.id} value={record.id}>
                  {new Date(record.created).toLocaleString('zh-CN', { hour12: false })} · {recordSummary(record)}
                </option>
              ))}
            </select>
          </label>
        )}
        <span />
        {running && mayCancel(store.state, running) ? (
          <button type="button" className="pill" onClick={() => void api.cancelFilm(running.id).catch(act.failed)}>
            取消
          </button>
        ) : (
          <button type="button" className="pill primary" disabled={blocked} onClick={() => void start()}>
            导出
          </button>
        )}
      </footer>
    </Frame>
  )
}
