/**
 * FFmpeg export dialog: preflight first, then the project's export as the kernel tells of it, and only its own inspection
 * of the file. The export goes on without the dialog, which may be closed over it and opened on it again.
 */
import { assetUrl } from '@picreation/kernel/shared/api'
import type { ExportResult } from '@picreation/kernel/shared/delivery'
import { activeCut, type Episode, type FilmExport } from '@picreation/kernel/shared/film'
import {
  filmUnderWay,
  type CaptionExport,
  type ExportFormat,
  type FilmIssue,
  type FilmJob,
  type FilmPreflight,
} from '@picreation/kernel/shared/filmExport'
import { followCut } from '@picreation/kernel/shared/followCut'
import type { Worded } from '@picreation/kernel/shared/reason'
import { audible, captionLines, pictureLength, playedCut, type Cut } from '@picreation/kernel/shared/timeline'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import * as act from '../actions'
import { ACTION_MS } from '../actions/projects'
import { api } from '../bridge'
import { runtimeAt } from '../chrome/settings/Components'
import { folderFor, remember, SavedHere, Written } from '../chrome/ExportCard'
import { useEscapeBack } from '../modal'
import { jump } from '../places/places'
import { Said } from '../said'
import { saveHere, serverSaves, serverShell, shell } from '../shell'
import { holds, useStore, type Store } from '../store'
import { keep, toast, type ToastAction } from '../toast'
import { Switch } from '../ui/inputs'
import { Chip, Stat, Unavailable } from '../ui/labels'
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

/** What the person chose to do with the captions of a cut, for as long as the window is open. */
const captionsChosen = new WeakMap<Store, Readonly<Record<string, CaptionExport>>>()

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

const underWay: Record<FilmJob['kind'], string> = {
  export: '正在导出',
  transcribe: '正在转写',
  finish: '正在精修',
  compose: '正在分析剪辑',
  cache: '正在生成预览缓存',
  handoff: '正在打包交接文件',
  production: '正在制作影片',
}
/** What a job under way is at. */
const stateOf = ({ state, kind }: FilmJob) => (state === 'queued' ? '排队中' : underWay[kind])
/** What an export in the queue waits for. */
export const OTHERS_EXPORT = '服务器正在导出其他成片'

const duration = (frames: number, fps: number) => {
  const seconds = frames / fps
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`
}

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

/** The files a record has, by their types. */
const filesOf = (record: FilmExport) => [extension(record).toUpperCase(), ...(record.subtitles ? ['SRT'] : [])]
const extension = (record: FilmExport) => record.video.asset.split('.').at(-1) ?? 'mp4'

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
  problem: Worded | null
  /** The export just made, which failed. */
  failure: FilmJob | undefined
  onSelectIssue(id: string | undefined): void
}) {
  const played = playedCut(cut)
  const { clips, sounds } = played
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
      <div className="film-figures">
        <Stat label="时长">{duration(frames, cut.fps)}</Stat>
        <Stat label="画面">{clips.length}</Stat>
        <Stat label="音频">{sounds.filter((sound) => audible(cut, sound.track)).length}</Stat>
        <Stat label="字幕">{output.captions === 'none' ? '不导出' : captionLines(played).length}</Stat>
      </div>
      {failure && (
        <div className="film-export-errors" role="alert">
          导出失败：{failure.error}
          <Said text={failure.detail} />
        </div>
      )}
      {checking ? (
        <p className="film-export-note">正在检查…</p>
      ) : problem ? (
        <div className="film-export-errors" role="alert">
          {problem.message}
          <Said text={problem.detail} />
        </div>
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
              {issue.item && <span>定位</span>}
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
              {warning.item && <span>定位</span>}
            </button>
          ))}
        </div>
      ) : (
        preflight && <p className="film-export-ok">预检通过</p>
      )}
    </section>
  )
}

function UnderWay({ job }: { job: FilmJob }) {
  return (
    <section className="film-export-preflight" aria-label={stateOf(job)}>
      <div className="film-export-preflight-head">
        <div>
          <strong>{stateOf(job)}</strong>
          <small>{job.cut}</small>
        </div>
        <span>{formats.find((format) => format.value === job.output?.format)?.label}</span>
      </div>
      {job.state === 'queued' ? (
        <p className="film-export-note">{OTHERS_EXPORT}</p>
      ) : (
        job.kind === 'export' && <Meter progress label="进度" valueText={`${job.progress}%`} value={job.progress} max={100} />
      )}
    </section>
  )
}

/** As many stretches as are told one by one. */
const TOLD = 6

/** What the finished film has at some times, once, with those: whether it is meant to be there, only its author knows. */
function Stretches({ says, at }: { says: string; at: readonly { start?: number | undefined; end?: number | undefined }[] }) {
  if (!at.length) return null
  const clock = (seconds = 0) => `${Math.floor(seconds / 60)}:${(Math.floor((seconds % 60) * 10) / 10).toFixed(1).padStart(4, '0')}`
  return (
    <p className="film-export-warning">
      {says}
      {at.slice(0, TOLD).map(({ start, end }) => (
        <Chip key={start}>
          {clock(start)}–{clock(end)}
        </Chip>
      ))}
      {at.length > TOLD && <Chip>+{at.length - TOLD}</Chip>}
    </p>
  )
}

/** The film's way out: the desktop app saves it and says where it is, as it does pictures; a browser downloads it. */
function useSaving(store: Store, record: FilmExport) {
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState<ExportResult | string | null>(null)
  const here = useRef(false)
  useEffect(() => {
    here.current = true
    return () => {
      here.current = false
    }
  }, [])
  /** Says what was saved, in a toast once the dialog was closed over it: a long film takes a while to copy. */
  const say = (made: ExportResult | string, action?: ToastAction) => {
    if (here.current) setSaved(made)
    else keep(toast(`已保存「${record.name}」`, ACTION_MS, action))
  }
  const save = async () => {
    setSaving(true)
    try {
      if (shell) {
        const folder = await folderFor(undefined)
        if (folder === null) return
        const { reveal } = shell
        say(await api.saveFilm(record.id, folder), { label: '在文件夹中显示', run: () => void reveal(folder).catch(act.failed) })
        remember(store, folder)
      } else if (serverSaves) {
        const name = await saveHere(await api.prepareFilm(record.id), false)
        if (name !== null) say(name)
      } else act.download(assetUrl(record.video.asset), `${record.name}.${extension(record)}`)
    } catch (error) {
      act.failed(error)
    } finally {
      setSaving(false)
    }
  }
  return { saving, saved, save }
}

function Inspection({ store, record, label }: { store: Store; record: FilmExport; label: string }) {
  const { saving, saved, save } = useSaving(store, record)
  const warnings = record.warnings ?? []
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
          {filesOf(record).map((type) => (
            <Chip key={type}>{type}</Chip>
          ))}
        </div>
        <div className="film-export-actions">
          <button type="button" className="pill" disabled={saving} onClick={() => void save()}>
            {shell || serverShell ? '保存视频' : '下载视频'}
          </button>
          {/* The desktop app saves the captions beside the film. */}
          {record.subtitles && !shell && (
            <button type="button" className="pill" onClick={saveSubtitles}>
              下载 SRT
            </button>
          )}
        </div>
      </div>
      {typeof saved === 'string' ? <SavedHere name={saved} /> : saved && <Written store={store} result={saved} />}
      <div className="film-figures">
        <Stat label="尺寸">
          {record.video.width} × {record.video.height}
        </Stat>
        <Stat label="时长">{duration(record.frames, record.fps)}</Stat>
        <Stat label="帧率">{record.fps} fps</Stat>
        <Stat label="声音">{record.audio ? '有' : '无'}</Stat>
      </div>
      <section className="film-export-stills" aria-label="首中尾帧">
        {record.stills.map((still, index) => (
          <img key={index} src={assetUrl(still.asset)} alt={still.name} />
        ))}
      </section>
      {warnings
        .filter(({ code }) => code !== 'black' && code !== 'silence')
        .map((warning, index) => (
          <p key={`${warning.code}:${index}`} className="film-export-warning">
            {warning.message}
          </p>
        ))}
      <Stretches says="有长静音，请核对" at={warnings.filter(({ code }) => code === 'silence')} />
      <Stretches says="有黑场，请核对" at={record.black} />
      {!record.black.length && <p className="film-export-ok">未检测到黑场。</p>}
    </section>
  )
}

/** Whether the check found no FFmpeg, which pressing 导出 again does not bring, unlike room on the disk. */
const lacksFfmpeg = (issue: FilmIssue): issue is FilmIssue & { code: 'uninstalled' | 'disconnected' } =>
  issue.code === 'uninstalled' || issue.code === 'disconnected'

/** The way to install FFmpeg, which only the machine's owner can go. */
function InstallWay({ store, onClose }: { store: Store; onClose(): void }) {
  const label = '去引擎与平台'
  if (!holds(store.state, 'admin'))
    return (
      <Unavailable look="link" reason="owner" why="请所有者安装 FFmpeg">
        {label}
      </Unavailable>
    )
  const go = () => {
    onClose()
    jump(store, runtimeAt(store.state, 'ffmpeg'))
  }
  return (
    <button type="button" className="link" onClick={go}>
      {label}
    </button>
  )
}

/** What an export is set up, followed and looked at in, which holds the keys over whatever is under it. */
function Frame({ size, onClose, children }: { size?: readonly string[]; onClose(): void; children: ReactNode }) {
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
            {size?.map((figure) => (
              <Chip key={figure}>{figure}</Chip>
            ))}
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
      <Inspection key={record.id} store={store} record={record} label="刚导出" />
    </Frame>
  )
}

/** The modal never claims a file exists before the kernel put its inspected record in the film. */
export function ExportDialog({ store, episode, onClose, onSelect }: ExportDialogProps) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const stored = activeCut(episode)
  const cut = useMemo(() => followCut(doc, episode, stored, backend), [doc, episode, stored, backend])
  const job = useStore(store, (s) => s.filmJob)
  const ongoing = filmUnderWay(job) ? job : undefined
  const exporting = useStore(store, exportUnderWay)?.id
  const editable = holds(store.state, 'edit')
  const [format, setFormat] = useState<ExportFormat>('mp4')
  const [choices, setChoices] = useState(() => captionsChosen.get(store) ?? {})
  const chosenOf = JSON.stringify([store.state.documentId, episode.id, cut.id])
  // Captions hidden in the preview are in no picture unless asked for.
  const shows = useMemo(() => !cut.muted.includes('captions') && captionLines(playedCut(cut)).length > 0, [cut])
  // Which cut's captions cannot be burnt in here.
  const [unburnt, setUnburnt] = useState<string>()
  const picked = choices[chosenOf]
  const captions = picked ?? (!shows ? 'none' : unburnt === chosenOf ? 'embedded' : 'burn')
  const chosen = useMemo<Output>(() => ({ format, captions }), [format, captions])
  const mark = useStore(store, (s) => s.preferences.aiMark)
  const [preflight, setPreflight] = useState<FilmPreflight | null>(null)
  const [checking, setChecking] = useState(editable)
  const [problem, setProblem] = useState<Worded | null>(null)
  // The export looked at: the one under way, through to its record, or one chosen from 记录.
  const [at, setAt] = useState<string | null>(null)
  const online = useStore(store, (s) => s.serverState?.online)
  const payload = useMemo(
    () => ({ documentId: store.state.documentId, episodeId: episode.id, cut: stored, ...chosen }),
    [stored, episode.id, chosen, store.state.documentId],
  )
  const history = useMemo(() => episode.exports.filter((record) => record.cutId === cut.id), [cut.id, episode.exports])
  // One of another cut, as when the cut was switched while it was made, is found in the film.
  const shown = useMemo(
    () => (at === null ? undefined : (history.find((record) => record.id === at) ?? exportRecord(doc, at)?.record)),
    [at, doc, history],
  )
  const records = shown && !history.includes(shown) ? [shown, ...history] : history
  const output = ongoing?.output ?? chosen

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
  const busy = ongoing !== undefined
  useEffect(() => {
    // Nothing can start meanwhile, and the check would try the encoder the export is using.
    if (busy || !editable) return
    let live = true
    setChecking(true)
    setProblem(null)
    void api.checkFilm(payload).then(
      (next) => {
        if (!live) return
        if (!picked && next.errors.some(({ code }) => code === 'caption-burn' || code === 'caption-font')) return setUnburnt(chosenOf)
        setPreflight(next)
        setChecking(false)
      },
      (error: unknown) => {
        if (!live) return
        setProblem(act.wordsOf(error, '检查失败，请重试'))
        setPreflight(null)
        setChecking(false)
      },
    )
    return () => {
      live = false
    }
    // `online`: a server that has the FFmpeg is asked anew once it is back. `cut`: a clip may play another version by then.
  }, [payload, cut, busy, editable, online, picked, chosenOf])

  const selectIssue = (id: string | undefined) => {
    if (!id) return
    onClose()
    onSelect(id)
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
      setProblem(act.wordsOf(error, '导出失败，请重试'))
    } finally {
      setChecking(false)
    }
  }
  // Once 导出 is pressed, which checks anew, the server's disk may have room again, or a check that failed go through.
  const wrong = preflight?.errors.some(({ code }) => code !== 'room')
  const blocked = checking || busy || !(preflight ?? problem) || wrong
  const lacking = checking ? undefined : preflight?.errors.find(lacksFfmpeg)

  return (
    <Frame size={[`${cut.width} × ${cut.height}`, `${cut.fps} fps`]} onClose={onClose}>
      <div className="film-export-body">
        <div className="film-export-options">
          <Choice
            label="格式"
            value={output.format}
            options={formats}
            disabled={busy}
            onChange={(next) => {
              setFormat(next)
              setAt(null)
            }}
          />
          <Choice
            label="字幕"
            value={output.captions}
            options={captionOptions}
            disabled={busy}
            onChange={(next) => {
              const all = { ...choices, [chosenOf]: next }
              captionsChosen.set(store, all)
              setChoices(all)
              setAt(null)
            }}
          />
          <div className="film-export-switch">
            AI 标识
            <Switch
              checked={ongoing?.output?.mark ?? mark}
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
          <Inspection key={shown.id} store={store} record={shown} label={shown.id === job?.id ? '刚导出' : '历史'} />
        ) : ongoing ? (
          <UnderWay job={ongoing} />
        ) : (
          <Preflight
            cut={cut}
            output={output}
            preflight={preflight}
            checking={checking}
            problem={problem}
            failure={job?.id === at && job?.state === 'failed' ? job : undefined}
            onSelectIssue={selectIssue}
          />
        )}
      </div>
      <footer>
        {records.length > 0 && (
          <label className="film-export-history">
            记录
            <select aria-label="导出记录" value={shown?.id ?? ''} onChange={(event) => setAt(event.target.value || null)}>
              <option value="">{ongoing ? stateOf(ongoing) : '当前方案'}</option>
              {records.map((record) => (
                <option key={record.id} value={record.id}>
                  {new Date(record.created).toLocaleString('zh-CN', { hour12: false })}（{filesOf(record).join('、')}）
                </option>
              ))}
            </select>
          </label>
        )}
        <span />
        {ongoing && mayCancel(store.state, ongoing) ? (
          <button type="button" className="pill" onClick={() => void api.cancelFilm(ongoing.id).catch(act.failed)}>
            取消
          </button>
        ) : !editable ? (
          <Unavailable look="pill primary" reason="viewer" why="向所有者申请编辑">
            导出
          </Unavailable>
        ) : lacking ? (
          <>
            {lacking.code === 'uninstalled' && <InstallWay store={store} onClose={onClose} />}
            <Unavailable look="pill primary" reason={lacking.code} why={lacking.message}>
              导出
            </Unavailable>
          </>
        ) : (
          <button type="button" className="pill primary" disabled={blocked} onClick={() => void start()}>
            导出
          </button>
        )}
      </footer>
    </Frame>
  )
}
