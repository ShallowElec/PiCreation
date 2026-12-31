/**
 * FFmpeg export dialog: preflight first, then the project's export as the kernel tells of it, and only its own inspection
 * of the file. The export goes on without the dialog, which may be closed over it and opened on it again.
 */
import { equal } from '@picreation/core'
import { assetUrl } from '@picreation/kernel/shared/api'
import type { ExportResult } from '@picreation/kernel/shared/delivery'
import { exportIntentKey, exportIntentWarnings } from '@picreation/kernel/shared/exportIntent'
import {
  activeCut,
  activeEpisode,
  openFilm,
  readFilm,
  visualRisk,
  type Episode,
  type ExportWarning,
  type FilmExport,
} from '@picreation/kernel/shared/film'
import {
  exportMedia,
  filmUnderWay,
  type CaptionExport,
  type ExportFormat,
  type FilmIssue,
  type FilmJob,
  type FilmPreflight,
  type OutputOptions,
} from '@picreation/kernel/shared/filmExport'
import { followCut } from '@picreation/kernel/shared/followCut'
import { money } from '@picreation/kernel/shared/image'
import type { Worded } from '@picreation/kernel/shared/reason'
import { captionLines, filmLength, playedCut, type PlayedCut } from '@picreation/kernel/shared/timeline'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import * as act from '../actions'
import { ACTION_MS } from '../actions/projects'
import type { Delivery } from '../agent/CutReceipt'
import { showCutStep } from '../agent/follow'
import { api } from '../bridge'
import { runtimeAt } from '../chrome/settings/Components'
import { folderFor, remember, SavedHere, Written } from '../chrome/ExportCard'
import { ArrowBack, ArrowForward } from '../icons'
import { stayed, useEscapeBack } from '../modal'
import { jump, placeAt } from '../places/places'
import { Said } from '../said'
import { saveHere, serverSaves, serverShell, shell } from '../shell'
import { holds, useStore, type State, type Store } from '../store'
import { keep, toast, type ToastAction } from '../toast'
import { Switch } from '../ui/inputs'
import { Chip, Stat, Unavailable } from '../ui/labels'
import { Meter } from '../ui/meters'
import { timecode } from './assemble'
import { BatchExport } from './BatchExport'
import { useBatchQueue } from './batchQueue'
import { modelBlock } from './creationJob'
import { captionOptions, Choice, dimensions, formats, qualities, resolutions, type Quality, type Size } from './DeliveryChoices'
import { exportRecord, exportUnderWay, mayCancel } from './exports'
import { FilmHandoff } from './FilmHandoff'
import { finishModel, sendPlan } from './finishJob'
import { Monitor } from './Monitor'
import './exportDialog.css'

export interface ExportDialogProps {
  store: Store
  episode: Episode
  handoff?: boolean
  readOnly?: boolean
  range?: OutputOptions['range']
  onClose(): void
  onSelect(id: string): void
}

type Output = OutputOptions & { format: ExportFormat; captions: CaptionExport }
const modes = ['单片导出', '批量导出', '交接包', '素材引用'] as const
type Mode = (typeof modes)[number]

/** What the person chose to do with the captions of a cut, for as long as the window is open. */
const captionsChosen = new WeakMap<Store, Readonly<Record<string, CaptionExport>>>()

const underWay: Record<FilmJob['kind'], string> = {
  export: '正在导出',
  transcribe: '正在转写',
  finish: '正在处理剪辑',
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
  if (frames % fps) return timecode(frames, fps)
  const seconds = frames / fps
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`
}

/** A platform sets a canvas and MP4, not the project's format or the clip trims. */
function Dimensions({
  output,
  disabled,
  onChange,
}: {
  output: Output
  disabled: boolean
  onChange(size: Size | undefined, format: ExportFormat): void
}) {
  const value = output.size ? dimensions(output.size) : ''
  const chosen = resolutions.find(({ size }) => dimensions(size) === value)
  const preset = output.format === 'mp4' && (!value || chosen?.platform) ? value : 'custom'
  const change = (value: string, format: ExportFormat) => onChange(resolutions.find(({ size }) => dimensions(size) === value)?.size, format)
  return (
    <>
      <label className="film-export-dimension">
        平台预设
        <select aria-label="平台预设" value={preset} disabled={disabled} onChange={(event) => change(event.target.value, 'mp4')}>
          <option value="">跟随剪辑 · MP4</option>
          {resolutions.map(({ size, platform }) =>
            platform ? (
              <option key={platform} value={dimensions(size)}>
                {platform}
              </option>
            ) : null,
          )}
          {preset === 'custom' && (
            <option value="custom" disabled>
              自定义
            </option>
          )}
        </select>
      </label>
      <label className="film-export-dimension">
        分辨率
        <select aria-label="分辨率" value={value} disabled={disabled} onChange={(event) => change(event.target.value, output.format)}>
          <option value="">跟随剪辑</option>
          {resolutions.map(({ size }) => (
            <option key={dimensions(size)}>{dimensions(size)}</option>
          ))}
          {value && !chosen && <option>{value}</option>}
        </select>
      </label>
    </>
  )
}

/** The files a record has, by their types. */
const filesOf = (record: FilmExport) => [extension(record).toUpperCase(), ...(record.subtitles ? ['SRT'] : [])]
const extension = (record: FilmExport) => record.video.asset.split('.').at(-1) ?? 'mp4'

interface PreviewPlan {
  cut: PlayedCut
  output: Output
  media: ReturnType<typeof exportMedia>
  length: number
}

/** Keep project time for trims, motion and transitions. Only the active layers need a decoder. */
function PreviewStrip({ cut, output, media, length }: PreviewPlan) {
  const start = output.range?.start ?? 0
  const end = output.range?.end ?? length
  const [frame, seek] = useState(start)
  const preview = useMemo(() => {
    // Titles follow the track. An explicit burn request includes dialogue even if it was hidden in the editor.
    const titles = !cut.muted.includes('captions')
    const burn = output.captions === 'burn'
    return {
      ...cut,
      ...output.size,
      captions: media.captions.filter((cue) => (cue.lane ? titles : burn)),
      muted: titles ? cut.muted : cut.muted.filter((track) => track !== 'captions'),
    }
  }, [cut, media.captions, output.captions, output.size])
  const stops = useMemo(() => {
    const points = new Set([start])
    for (const clip of media.pictures) if (clip.start > start) points.add(clip.start)
    for (const cue of preview.captions) if (cue.lane && cue.start > start) points.add(cue.start)
    return [...points].sort((a, b) => a - b)
  }, [start, media.pictures, preview.captions])
  const previous = stops.findLast((at) => at < frame)
  const next = stops.find((at) => at > frame)
  const clock = timecode(frame, cut.fps)
  return (
    <div className="film-export-preview-strip">
      <Monitor cut={preview} frame={frame} playing={false} passive label="导出画面预览" />
      <div className="film-export-preview-bar">
        <span data-tip="本地画面预览，不播放声音">预览</span>
        <button type="button" aria-label="预览上一镜" disabled={previous === undefined} onClick={() => seek(previous!)}>
          <ArrowBack />
        </button>
        <input
          type="range"
          aria-label="预览帧"
          aria-valuetext={clock}
          min={start}
          max={end - 1}
          disabled={end - start === 1}
          value={frame}
          onChange={(event) => seek(Number(event.target.value))}
        />
        <button type="button" aria-label="预览下一镜" disabled={next === undefined} onClick={() => seek(next!)}>
          <ArrowForward />
        </button>
        <output>{clock}</output>
      </div>
    </div>
  )
}

function Preflight({
  cut,
  output,
  media,
  lines,
  length,
  invalid,
  preflight,
  checking,
  problem,
  failure,
  onSelectIssue,
  onMedia,
}: PreviewPlan & {
  lines: number
  invalid: boolean
  preflight: FilmPreflight | null
  checking: boolean
  problem: Worded | null
  /** The export just made, which failed. */
  failure: FilmJob | undefined
  onSelectIssue(id: string | undefined): void
  onMedia(): void
}) {
  const { pictures, sounds, captions } = media
  const titles = cut.muted.includes('captions') ? 0 : captions.filter((caption) => caption.lane && caption.text.trim()).length
  const frames = preflight?.durationFrames ?? (output.range ? output.range.end - output.range.start : length)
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
      {!invalid && length > 0 && <PreviewStrip cut={cut} output={output} media={media} length={length} />}
      {output.size && pictures.length > 0 && output.size.width * cut.height !== output.size.height * cut.width && (
        <p className="film-export-note">画幅已改变，导出时按各片段的「适配」或「裁切」设置重新构图。</p>
      )}
      <div className="film-figures">
        <Stat label="时长">{duration(frames, cut.fps)}</Stat>
        <Stat label="画面">{pictures.length}</Stat>
        <Stat label="音频">{sounds.length}</Stat>
        <Stat label="字幕">{output.captions === 'none' ? '不导出' : lines}</Stat>
        {titles > 0 && <Stat label="烧录文字">{titles}</Stat>}
      </div>
      {(output.captions === 'srt' || output.captions === 'embedded') &&
        captions.some((cue) => !cue.lane && (cue.animation || cue.positions?.length)) && (
          <p className="film-export-note">对白字幕动画仅在烧录时保留。</p>
        )}
      {failure && (
        <div className="film-export-errors" role="alert">
          导出失败：{failure.error}
          <Said text={failure.detail} />
        </div>
      )}
      {checking ? (
        <p className="film-export-note" role="status">
          正在检查…
        </p>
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
          {errors.some(({ code }) => code === 'missing-media') && (
            <button className="link" type="button" onClick={onMedia}>
              重连缺失素材
            </button>
          )}
        </div>
      ) : null}
      {!checking && !problem && warnings.length > 0 && (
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
      )}
      {!checking && !problem && preflight && !errors.length && !warnings.length && (
        <p className="film-export-ok" role="status">
          预检通过
        </p>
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
        (job.kind === 'export' || job.kind === 'handoff') && (
          <Meter progress label="进度" valueText={`${job.progress}%`} value={job.progress} max={100} />
        )
      )}
    </section>
  )
}

/** As many stretches as are told one by one. */
const TOLD = 6

type Span = NonNullable<FilmExport['range']>
type Interval = Pick<ExportWarning, 'start' | 'end'>
type Seek = (second: number) => void

/** Issue times belong to the encoded video, not to the editor's playhead or the current in/out marks. */
function interval({ start, end }: Interval, { fps, frames }: FilmExport): Span | undefined {
  if (start === undefined || end === undefined || start < 0) return
  const from = Math.round(start * fps)
  const to = Math.min(frames, Math.round(end * fps))
  if (to > from) return { start: from, end: to }
}

const spanText = ({ start, end }: Span, fps: number) => `${timecode(start, fps)}–${timecode(end, fps)}`

function SeekTime({ seek, start, text }: { seek: Seek; start: number; text: string }) {
  return (
    <button type="button" className="link film-export-seek" aria-label={`定位成片 ${text}`} onClick={() => seek(start)}>
      {text}
    </button>
  )
}

function clock(seconds: number) {
  const ms = Math.round(seconds * 1000)
  const digits = ms % 10 ? 3 : ms % 100 ? 2 : 1
  const part = ((ms % 60_000) / 1000).toFixed(digits).padStart(digits + 3, '0')
  return `${Math.floor(ms / 60_000)}:${part}`
}

interface Finding {
  warning: ExportWarning
  key: string | undefined
}

type ReviewPoint = NonNullable<Delivery['reviewPoints']>[number]

function evidenceOf(row: Finding | ReviewPoint, record: FilmExport) {
  if ('frame' in row) {
    const at = row.frame - (record.range?.start ?? 0)
    return { key: row.intentKey, message: `第 ${row.frame + 1} 帧：${row.reason}`, start: at / record.fps, text: timecode(at, record.fps) }
  }
  const { code, start, end, message } = row.warning
  const span = interval(row.warning, record)
  const kind = code === 'black' ? '黑场' : code === 'silence' ? '长静音' : undefined
  const text =
    kind && start !== undefined && end !== undefined && start >= 0 && end > start
      ? `${clock(start)}–${clock(end)}`
      : span && spanText(span, record.fps)
  return { key: row.key, kind, message, start, text, span: visualRisk(code) ? span : undefined }
}

function findingsOf(record: FilmExport, episodeId: string | undefined) {
  const other: Finding[] = []
  const silence: Finding[] = []
  const black: Finding[] = []
  const keys = new Set<string>()
  for (const warning of exportIntentWarnings(record)) {
    const key = episodeId && exportIntentKey(episodeId, record, warning)
    if (key && keys.has(key)) continue
    if (key) keys.add(key)
    const rows = warning.code === 'black' ? black : warning.code === 'silence' ? silence : other
    rows.push({ warning, key })
  }
  // An older measurement missing from the warning list may precede the ones it already contained.
  black.sort((a, b) => (a.warning.start ?? Infinity) - (b.warning.start ?? Infinity))
  return { other, silence, black, eligible: keys.size > 0 }
}

function Stretches({ label, rows, show }: { label: string; rows: Finding[]; show(row: Finding, index: number): ReactNode }) {
  const [all, setAll] = useState(false)
  return (
    <>
      {(all || rows.length <= TOLD ? rows : rows.slice(0, TOLD)).map(show)}
      {rows.length > TOLD && (
        <button type="button" className="link" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? `收起${label}` : `展开另外 ${rows.length - TOLD} 段${label}`}
        </button>
      )}
    </>
  )
}

const inEditor = (s: State) => !s.home && s.place.place === 'canvas' && s.workspace === 'edit'

function canInspect(s: State, documentId: string, principal: State['principal']) {
  return (
    !s.closed &&
    s.documentId === documentId &&
    s.principal.id === principal.id &&
    s.principal.account === principal.account &&
    holds(s, 'own') &&
    holds(s, 'edit')
  )
}

/** A decision concerns one measured finding. It neither changes the export nor asks a model to look at it. */
function Findings({
  store,
  record,
  reviewPoints,
  episodeId,
  here,
  seek,
  review,
  reviewBlocked,
}: {
  store: Store
  record: FilmExport
  reviewPoints?: Delivery['reviewPoints']
  episodeId: string | undefined
  here: boolean
  seek: Seek
  review(button: HTMLButtonElement, span: Span): void
  reviewBlocked: boolean
}) {
  const { other, silence, black, eligible } = useMemo(() => findingsOf(record, episodeId), [record, episodeId])
  const keys = useStore(store, (s) => s.agent && s.agent.exportIntents)
  const accepted = useMemo(() => keys && new Set(keys), [keys])
  const rev = useStore(store, (s) => s.rev)
  const online = useStore(store, (s) => s.online)
  const busy = useStore(store, (s) => !!s.agentSending)
  const [pending, setPending] = useState<string>()
  const [problem, setProblem] = useState<{ key: string; message: string }>()
  const { documentId, principal, doc, opened, exportDialog } = store.state
  const connection = store.cuts
  const current = () => {
    const s = store.state
    return s.online && store.cuts === connection && canInspect(s, documentId, principal) && s.rev === rev && s.doc === doc
  }
  const viewing = () => current() && inEditor(store.state) && store.state.opened === opened && store.state.exportDialog === exportDialog
  const decide = async (key: string, intentional: boolean) => {
    const { agent, agentSending } = store.state
    if (!here || !episodeId || !agent || agentSending || !viewing() || !!agent.exportIntents?.includes(key) === intentional) return
    // Closing and reopening another record of the same file must not start a second write.
    const request = Symbol()
    store.set({ agentSending: request })
    setPending(key)
    setProblem(undefined)
    try {
      await api.agentExportDecision({ documentId, rev, episodeId, exportId: record.id, key, intentional })
      // The answer can beat the channel. Never replace a newer snapshot, including decisions made on another page.
      if (current() && store.state.agentSending === request && store.state.agent === agent) {
        const { exportIntents = [], ...rest } = agent
        const next = intentional ? [...exportIntents, key] : exportIntents.filter((item) => item !== key)
        store.set({ agent: next.length ? { ...rest, exportIntents: next } : rest })
      }
    } catch (error) {
      if (viewing() && store.state.agentSending === request)
        setProblem({ key, message: act.wordsOf(error, '未能保存创作意图，请重试').message })
    } finally {
      setPending(undefined)
      if (store.state.agentSending === request) store.set({ agentSending: null })
    }
  }
  const show = (row: Finding | ReviewPoint, index: number) => {
    const { key, message, kind, start, text, span } = evidenceOf(row, record)
    const marked = !!key && accepted?.has(key)
    return (
      <div className="film-export-warning" key={key ?? index} data-intended={marked || undefined}>
        <span className="film-export-evidence">
          {kind && text ? `有${kind}${marked ? '' : '，请核对'}` : message}
          {text && <SeekTime seek={seek} start={start!} text={text} />}
          {span && here && (
            <button
              type="button"
              className="link"
              aria-label={`小派看这段 ${text}`}
              disabled={reviewBlocked}
              onClick={(event) => review(event.currentTarget, span)}
            >
              小派看这段
            </button>
          )}
        </span>
        {key && here ? (
          <button
            type="button"
            className="film-export-intent"
            aria-label={`${marked ? '撤销创作意图标记' : '标为创作意图'}：${kind ?? message} ${text}`}
            disabled={!online || keys === null}
            aria-disabled={busy || !online || keys === null}
            aria-busy={pending === key}
            onClick={() => void decide(key, !marked)}
          >
            <span role="status">{pending === key ? '保存中…' : marked ? '创作意图 · 撤销' : '标为创作意图'}</span>
          </button>
        ) : marked ? (
          <span>已标为创作意图</span>
        ) : null}
        {key && here && problem?.key === key && (
          <span className="film-export-errors" role="alert">
            {problem.message}
          </span>
        )}
      </div>
    )
  }
  return (
    <div className="film-export-findings">
      {here && (eligible || reviewPoints?.some((point) => point.intentKey)) && (
        <p className="film-export-note">
          标记仅限你在本项目中使用，不发送画面。小派保留检测结果，只跳过同一剪辑、同一成片、同一时段的这项复核。
        </p>
      )}
      {reviewPoints?.map(show)}
      {other.map(show)}
      <Stretches label="长静音" rows={silence} show={show} />
      {black.length ? <Stretches label="黑场" rows={black} show={show} /> : <p className="film-export-note">未检测到黑场。</p>}
    </div>
  )
}

/** First confirm the text and its cost. The tool asks separately before it can return any images to the model. */
function ReviewRequest({
  store,
  record,
  episodeId,
  scope,
  onCancel,
  onClose,
}: {
  store: Store
  record: FilmExport
  episodeId: string
  scope: Span | 'whole'
  onCancel(): void
  onClose(): void
}) {
  const [plan] = useState(() => {
    const { documentId, rev, principal, opened, doc } = store.state
    const origin = record.range?.start ?? 0
    const range = scope === 'whole' ? undefined : { start: origin + scope.start, end: origin + scope.end }
    const target = { documentId, rev, episodeId, cutId: record.cutId, exportId: record.id, range, includeStills: true }
    const text = [
      '仅验看这条导出记录。按以下参数调用 audit_cut，若记录、剪辑或范围不符就停止。不要修改、生成或重新导出。',
      '只在另行确认后查看该范围的抽样画面。结合本地提示核对黑边、主体裁切和字幕遮挡，按成片时码说明风险和未检查部分。',
      '如果拒绝发送画面，保留本地检测结论，不要再次请求。不要把抽样或历史记录当作当前剪辑的验收结果。',
      JSON.stringify(target).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e'),
    ].join('\n')
    return { target, text, model: finishModel(store.state), principal, connection: store.cuts, opened, film: readFilm(doc.nodes).film }
  })
  const { model, target } = plan
  const invalid = (s: State) =>
    !model ||
    !s.online ||
    !inEditor(s) ||
    !canInspect(s, target.documentId, plan.principal) ||
    s.opened !== plan.opened ||
    !equal(readFilm(s.doc.nodes).film, plan.film) ||
    store.cuts !== plan.connection ||
    !equal(model, finishModel(s))
  const stale = useStore(store, invalid)
  const blocked = useStore(store, modelBlock)
  const [problem, setProblem] = useState('')
  const panel = useRef<HTMLElement>(null)
  useEscapeBack('film-export-review', onCancel)
  useLayoutEffect(() => {
    panel.current?.focus({ preventScroll: true })
    panel.current?.scrollIntoView({ block: 'nearest' })
  }, [])
  const send = async () => {
    if (stale || blocked) return
    setProblem('')
    try {
      await sendPlan(store, plan.text, 'audit', () => {
        if (!panel.current || invalid(store.state)) throw new Error('剪辑或模型已变更，请重新确认')
      })
      if (panel.current) onClose()
    } catch (error) {
      if (panel.current) setProblem(act.wordsOf(error, '未能发送验片请求').message)
    }
  }
  return (
    <section ref={panel} tabIndex={-1} className="film-export-review" aria-label="确认验片请求">
      <h3>
        {scope === 'whole' ? '整条导出记录' : '仅这一段'} ·{' '}
        {spanText(scope === 'whole' ? { start: 0, end: record.frames } : scope, record.fps)}
      </h3>
      {model && (
        <p>
          {model.name} · {model.model} · {model.billing === 'plan' ? '使用账号套餐' : '按模型用量计费'}，本轮上限 {money(model.cap)}。
        </p>
      )}
      <p>先联网发送文字请求。另行同意后，才会把此范围内最多 3 张缩略图（含烧录文字）发给本轮模型。不发送画面仍保留本地检测结果。</p>
      <details>
        <summary>查看发送的文字</summary>
        <p>{plan.text}</p>
      </details>
      {(stale || blocked || problem) && <p role="status">{stale ? '剪辑、模型或费用设置已变更，请重新确认。' : blocked || problem}</p>}
      <div className="film-export-actions">
        <button type="button" className="link" onClick={onCancel}>
          取消
        </button>
        <button type="button" className="pill primary" disabled={stale || !!blocked} onClick={() => void send()}>
          发送验片请求
        </button>
      </div>
    </section>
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

function Inspection({
  store,
  record,
  reviewPoints,
  label,
  readOnly,
  onClose,
}: {
  store: Store
  record: FilmExport
  reviewPoints?: Delivery['reviewPoints']
  label: string
  readOnly?: boolean
  onClose(): void
}) {
  const { saving, saved, save } = useSaving(store, record)
  const video = useRef<HTMLVideoElement>(null)
  const offset = record.range?.start ?? 0
  const initial = useRef(true)
  const [failed, setFailed] = useState(false)
  const [scope, request] = useState<Span | 'whole'>()
  const launch = useRef<HTMLButtonElement>(null)
  const doc = useStore(store, (s) => s.doc)
  const opened = useStore(store, (s) => s.opened)
  const [origin] = useState(() => ({ documentId: store.state.documentId, principal: store.state.principal }))
  const editable = useStore(store, (s) => canInspect(s, origin.documentId, origin.principal)) && !readOnly
  const editing = useStore(store, inEditor)
  const blocked = useStore(store, (s) => (!s.online ? '未连接，请恢复连接后重试' : modelBlock(s)))
  const source = useMemo(() => {
    const saved = exportRecord(doc, record.id)
    if (!saved || !equal(saved.record, record) || !saved.episode.cuts.some((cut) => cut.id === record.cutId)) return
    const current = activeEpisode(openFilm(saved.film, opened))
    return { episodeId: saved.episode.id, active: current.id === saved.episode.id && current.activeCut === record.cutId }
  }, [doc, opened, record])
  const seek = (start: number, focus = true) => {
    const player = video.current
    if (!player) return
    // A click can beat loadedmetadata. Never take the person back to the first finding.
    initial.current = false
    player.pause()
    player.currentTime = start
    if (focus) {
      player.focus({ preventScroll: true })
      player.scrollIntoView({ block: 'nearest' })
    }
  }
  const review = (button: HTMLButtonElement, span: Span | 'whole') => {
    launch.current = button
    request(span)
  }
  useLayoutEffect(() => {
    if (!scope) {
      launch.current?.focus()
      launch.current = null
    }
  }, [scope])
  const openSource = () => {
    if (!source || stayed()) return
    const { episodeId } = source
    const target = { episodeId, cutId: record.cutId, frame: record.range?.start ?? 0, rev: store.state.rev }
    showCutStep(store, target, () => store.set({ exportDialog: { record, reviewPoints } }))
  }
  const here = editable && source?.active && editing
  if (scope && !here) request(undefined)
  const saveSubtitles = () => {
    if (!record.subtitles) return
    const url = URL.createObjectURL(new Blob([record.subtitles], { type: 'text/plain;charset=utf-8' }))
    act.download(url, `${record.name}.srt`)
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }
  return (
    <section className="film-export-result" aria-label="导出验片">
      <video
        ref={video}
        aria-label="已导出成片"
        controls
        preload="metadata"
        src={assetUrl(record.video.asset)}
        poster={!reviewPoints?.length && record.video.poster ? assetUrl(record.video.poster) : undefined}
        onLoadedMetadata={() => {
          if (!initial.current) return
          initial.current = false
          const keys = store.state.agent?.exportIntents
          const first = reviewPoints?.find(({ intentKey }) => !intentKey || !keys?.includes(intentKey))
          if (first) seek((first.frame - offset) / record.fps, false)
        }}
        onError={() => setFailed(true)}
      />
      {failed && (
        <p className="film-export-errors" role="alert">
          无法播放这条成片，请保存视频后在本地查看。
        </p>
      )}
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
        {record.quality && <Stat label="质量">{qualities.find(({ value }) => value === record.quality)?.label}</Stat>}
      </div>
      {record.range && (
        <p className="film-export-note">
          入点 {timecode(record.range.start, record.fps)} · 出点 {timecode(record.range.end, record.fps)}
        </p>
      )}
      <div className="film-export-result-head">
        <strong>本地检测</strong>
        {here ? (
          <button type="button" className="pill" disabled={!!blocked || !!scope} onClick={(event) => review(event.currentTarget, 'whole')}>
            小派看画面
          </button>
        ) : editable && source ? (
          <button type="button" className="link" onClick={openSource}>
            在对应剪辑中验片
          </button>
        ) : null}
      </div>
      <p className="film-export-note">仅针对这条成片，不代表当前剪辑。构图与遮挡为本地估算，时码不含出点。</p>
      {here && scope ? (
        <ReviewRequest
          store={store}
          record={record}
          episodeId={source.episodeId}
          scope={scope}
          onCancel={() => request(undefined)}
          onClose={onClose}
        />
      ) : here && blocked ? (
        <div className="film-export-actions film-export-note">
          小派看画面：{blocked}
          {store.state.agent && !finishModel(store.state) && (
            <button
              type="button"
              className="link"
              onClick={() => {
                onClose()
                jump(store, placeAt('agent'))
              }}
            >
              去设置
            </button>
          )}
        </div>
      ) : editable && !source ? (
        <p className="film-export-note">找不到对应的剪辑或导出记录，无法标记创作意图或请求小派验片。</p>
      ) : null}
      <Findings
        store={store}
        record={record}
        reviewPoints={reviewPoints}
        episodeId={editable ? source?.episodeId : undefined}
        here={!!here}
        seek={seek}
        review={review}
        reviewBlocked={!!blocked || !!scope}
      />
      <section className="film-export-stills" aria-label="首中尾帧">
        {record.stills.map((still, index) => (
          <img key={index} src={assetUrl(still.asset)} alt={still.name} />
        ))}
      </section>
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
function Frame({
  size,
  onClose,
  navigation,
  children,
}: {
  size?: readonly string[]
  onClose(): void
  navigation?: ReactNode
  children: ReactNode
}) {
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
          {navigation}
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
  const dialog = useStore(store, (s) => s.exportDialog)
  const latest = useStore(store, (s) => s.filmJob?.id)
  if (!dialog?.record) return null
  const { record, reviewPoints } = dialog
  const close = () => store.set({ exportDialog: null })
  return (
    <Frame onClose={close}>
      <Inspection
        key={record.id}
        store={store}
        record={record}
        reviewPoints={reviewPoints}
        label={latest === record.id ? '刚导出' : '历史'}
        onClose={close}
      />
    </Frame>
  )
}

/** The modal never claims a file exists before the kernel put its inspected record in the film. */
export function ExportDialog({ store, episode, range, readOnly, handoff, onClose, onSelect }: ExportDialogProps) {
  const { queue, batch } = useBatchQueue(store)
  const [mode, setMode] = useState<Mode>(() => (batch?.running || batch?.saving ? '批量导出' : handoff ? '交接包' : '单片导出'))
  const connected = useStore(store, (s) => s.online)
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const stored = activeCut(episode)
  const cut = useMemo(() => followCut(doc, episode, stored, backend), [doc, episode, stored, backend])
  const job = useStore(store, (s) => s.filmJob)
  const working = filmUnderWay(job) ? job : undefined
  // An ordinary export takes precedence over preview generation, which the kernel stops first.
  const ongoing = working?.kind === 'cache' ? undefined : working
  const exporting = useStore(store, exportUnderWay)?.id
  const editable = useStore(store, (s) => holds(s, 'edit') && holds(s, 'own')) && !readOnly
  const [format, setFormat] = useState<ExportFormat>('mp4')
  const [size, setSize] = useState<Size>()
  const [quality, setQuality] = useState<Quality>()
  const [marked, setMarked] = useState(false)
  const played = useMemo(() => playedCut(cut), [cut])
  const length = useMemo(() => filmLength(played), [played])
  const from = marked ? range?.start : undefined
  const to = marked ? range?.end : undefined
  const selection = useMemo(() => (from !== undefined && to !== undefined ? { start: from, end: to } : undefined), [from, to])
  const available = !!range && range.start >= 0 && range.start < range.end && range.end <= length
  const invalid = marked && !available
  const media = useMemo(() => exportMedia(played, selection), [played, selection])
  const lines = useMemo(
    () => captionLines(played.continues ? { captions: media.captions, continues: played.continues } : media).length,
    [media, played.continues],
  )
  const [choices, setChoices] = useState(() => captionsChosen.get(store) ?? {})
  const chosenOf = JSON.stringify([store.state.documentId, episode.id, cut.id])
  // Captions hidden in the preview are in no picture unless asked for.
  const shows = !cut.muted.includes('captions') && lines > 0
  // Which cut's captions cannot be burnt in here.
  const [unburnt, setUnburnt] = useState<string>()
  const picked = choices[chosenOf]
  const captions = picked ?? (!shows ? 'none' : unburnt === chosenOf ? 'embedded' : 'burn')
  const chosen = useMemo<Output>(
    () => ({ format, captions, ...(selection && { range: selection }), ...(size && { size }), ...(quality && { quality }) }),
    [format, captions, selection, size, quality],
  )
  const mark = useStore(store, (s) => s.preferences.aiMark)
  const [preflight, setPreflight] = useState<FilmPreflight | null>(null)
  const [checking, setChecking] = useState(editable)
  const [starting, setStarting] = useState(false)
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
    () => (at === null ? undefined : (episode.exports.find((record) => record.id === at) ?? exportRecord(doc, at)?.record)),
    [at, doc, episode.exports],
  )
  const records = shown && !history.includes(shown) ? [shown, ...history] : history
  const output = ongoing?.output ?? chosen
  const inOut = ongoing?.output ? ongoing.output.range : available ? range : undefined
  const current = !ongoing?.output || (ongoing.output.cutId === cut.id && ongoing.output.episodeId === episode.id)
  const target = output.size ?? (current ? cut : undefined)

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
  const disabled = busy || starting || !editable || !connected
  useEffect(() => {
    // Nothing can start meanwhile, and the check would try the encoder the export is using.
    if (mode !== '单片导出' || busy || !editable || !connected) return
    setPreflight(null)
    if (invalid) {
      setChecking(false)
      setProblem({ message: '区间已失效，请重新标记入点和出点，或选择整片' })
      return
    }
    let live = true
    setChecking(true)
    setProblem(null)
    void api.checkFilm(payload).then(
      (next) => {
        if (!live) return
        if (!picked && captions === 'burn' && next.errors.some(({ code }) => code === 'caption-burn' || code === 'caption-font'))
          return setUnburnt(chosenOf)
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
  }, [mode, payload, cut, busy, editable, connected, online, picked, chosenOf, captions, invalid])

  const selectIssue = (id: string | undefined) => {
    if (!id) return
    onClose()
    onSelect(id)
  }
  const start = async () => {
    setAt(null)
    setProblem(null)
    setStarting(true)
    try {
      const latest = await api.checkFilm(payload)
      setPreflight(latest)
      if (latest.errors.length) return
      const { id } = await api.exportFilm({ ...payload, mark })
      setAt(id)
    } catch (error) {
      setProblem(act.wordsOf(error, '导出失败，请重试'))
    } finally {
      setStarting(false)
    }
  }
  // Once 导出 is pressed, which checks anew, the server's disk may have room again, or a check that failed go through.
  const wrong = preflight?.errors.some(({ code }) => code !== 'room')
  const blocked = checking || disabled || invalid || !(preflight ?? problem) || wrong
  const lacking = checking || starting ? undefined : preflight?.errors.find(lacksFfmpeg)

  const navigation = (
    <nav aria-label="导出方式" className="film-export-modes">
      {modes.map((label) => (
        <button
          type="button"
          key={label}
          aria-pressed={mode === label}
          disabled={starting || batch?.running || !!batch?.saving || (mode === '交接包' && working?.kind === 'handoff')}
          onClick={() => setMode(label)}
        >
          {label}
        </button>
      ))}
    </nav>
  )
  const mediaPage = () => setMode('素材引用')
  if (mode !== '单片导出') {
    const reason = !editable ? '当前版本只读' : !connected ? '未连接，请恢复连接后重试' : working ? stateOf(working) : ''
    return (
      <Frame navigation={navigation} onClose={onClose}>
        {mode === '批量导出' ? (
          <BatchExport
            key={JSON.stringify([queue.person, queue.document, episode.id])}
            store={store}
            episode={episode}
            blocked={reason}
            queue={queue}
            batch={batch}
            onInspect={(id) => {
              if (!episode.exports.some((record) => record.id === id) && !exportRecord(doc, id)) return toast('导出记录已删除')
              setAt(id)
              setMode('单片导出')
            }}
            onMedia={mediaPage}
          />
        ) : (
          <FilmHandoff
            key={JSON.stringify([queue.person, chosenOf])}
            store={store}
            episode={episode}
            media={mode === '素材引用'}
            blocked={reason}
            onMedia={mediaPage}
            onSelect={selectIssue}
          />
        )}
      </Frame>
    )
  }

  return (
    <Frame
      navigation={navigation}
      size={[...(target ? [dimensions(target)] : []), ...(current ? [`${cut.fps} fps`] : [])]}
      onClose={onClose}
    >
      <div className="film-export-body">
        <div className="film-export-options">
          <Dimensions
            output={output}
            disabled={disabled}
            onChange={(nextSize, nextFormat) => {
              setSize(nextSize)
              setFormat(nextFormat)
              setAt(null)
            }}
          />
          <Choice
            label="格式"
            value={output.format}
            options={formats}
            disabled={disabled}
            onChange={(next) => {
              setFormat(next)
              setAt(null)
            }}
          />
          <Choice
            label="质量"
            value={output.quality ?? 'standard'}
            options={qualities}
            disabled={disabled}
            onChange={(next) => {
              setQuality(next)
              setAt(null)
            }}
          />
          <div>
            <Choice
              label="导出范围"
              value={(ongoing?.output ? !!output.range : marked) ? 'marked' : 'all'}
              options={[
                { value: 'all', label: '整片' },
                { value: 'marked', label: '入点到出点', disabled: !inOut },
              ]}
              disabled={disabled}
              onChange={(next) => {
                setMarked(next === 'marked')
                setAt(null)
              }}
            />
            {inOut ? (
              <p className="film-export-note">
                {current
                  ? `${timecode(inOut.start, cut.fps)} – ${timecode(inOut.end, cut.fps)}`
                  : `入点 ${inOut.start} 帧 · 出点 ${inOut.end} 帧`}
              </p>
            ) : (
              !busy && <p className="film-export-note">在时间线上按 I、O 标记入点和出点</p>
            )}
          </div>
          <Choice
            label="字幕"
            value={output.captions}
            options={captionOptions}
            disabled={disabled}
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
              disabled={disabled}
              onChange={(on) => {
                act.setAiMark(store, on)
                setAt(null)
              }}
            />
          </div>
        </div>
        {shown ? (
          <Inspection
            key={shown.id}
            store={store}
            record={shown}
            label={shown.id === job?.id ? '刚导出' : '历史'}
            readOnly={!!readOnly}
            onClose={onClose}
          />
        ) : ongoing ? (
          <UnderWay job={ongoing} />
        ) : (
          <Preflight
            key={JSON.stringify([episode.id, cut.id, from, to ?? length])}
            cut={played}
            output={output}
            invalid={invalid}
            media={media}
            lines={lines}
            length={length}
            preflight={editable && connected ? preflight : null}
            checking={editable && connected && (checking || starting)}
            problem={editable && connected ? problem : null}
            failure={job?.id === at && job?.state === 'failed' ? job : undefined}
            onSelectIssue={selectIssue}
            onMedia={mediaPage}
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
                  {record.name !== cut.name ? `${record.name} · ` : ''}
                  {new Date(record.created).toLocaleString('zh-CN', { hour12: false })}（{filesOf(record).join('、')}）
                </option>
              ))}
            </select>
          </label>
        )}
        {working?.kind === 'cache' && (
          <div className="film-export-note">
            {stateOf(working)} · {working.progress}% · 导出时会停止
            {mayCancel(store.state, working) && (
              <button type="button" className="link" onClick={() => void api.cancelFilm(working.id).catch(act.failed)}>
                停止缓存
              </button>
            )}
          </div>
        )}
        <span />
        {!connected ? (
          <Unavailable look="pill primary" reason="disconnected" why="请恢复连接后重试">
            导出
          </Unavailable>
        ) : ongoing && mayCancel(store.state, ongoing) ? (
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
