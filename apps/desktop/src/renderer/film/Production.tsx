import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { assetUrl } from '@picreation/kernel/shared/api'
import { creationMedia } from '@picreation/kernel/shared/creationMedia'
import type { CutMark } from '@picreation/kernel/shared/cutDesk'
import { filmUnderWay } from '@picreation/kernel/shared/filmExport'
import { findingLabels } from '@picreation/kernel/shared/filmReview'
import type { Finding } from '@picreation/kernel/shared/finish'
import { money } from '@picreation/kernel/shared/image'
import { productionLabel } from '@picreation/kernel/shared/production'
import type { Worded } from '@picreation/kernel/shared/reason'
import { reviewFrame } from '@picreation/kernel/shared/reviews'
import { filmLength, playedCut, type Cut, type FilmSource, type PlayedCut } from '@picreation/kernel/shared/timeline'
import type { HandoffResult } from '@picreation/kernel/shared/workprint'
import { wordsOf } from '../../shared/failure'
import { download } from '../actions'
import { randomId } from '../bridge'
import { Reveal } from '../chrome/Reveal'
import { closesOnEscape } from '../modal'
import { jump, placeAt } from '../places/places'
import { Said } from '../said'
import { saveHere, serverSaves } from '../shell'
import { personOf, useStore, type Store } from '../store'
import { Meter } from '../ui/meters'
import type { AiTool, Runner, ToolOf } from './toolParts'
import { timecode } from './assemble'
import { creationTarget, modelBlock } from './creationJob'
import { finishModel, type FinishView } from './finishJob'
import { Monitor } from './Monitor'
import {
  chooseProduction,
  productionAccess,
  productionJob,
  previewNow,
  stepBlock,
  type Preview,
  type ProductionJob,
  type ProductionStep,
  type StudioRequest,
  type StudioTab,
} from './productionJob'
import { StudioAudio, StudioEffects } from './StudioAudio'
import { StudioBatch } from './StudioBatch'
import { StudioChapters } from './StudioChapters'
import { StudioDirector } from './StudioDirector'
import { StudioFiles } from './StudioFiles'
import { StudioReview } from './StudioReview'
import { StudioVideo } from './StudioVideo'
import { StudioDialogue, StudioRoles } from './StudioVoice'
import { PAID_STOP, tellStopped, ToolFoot, ToolForms, UNPAID_STOP, type ToolWork } from './ToolForms'
import { JobScope } from './JobScope'
import './production.css'

const forms = {
  导演: StudioDirector,
  角色配音: StudioRoles,
  音效: StudioEffects,
  画面: StudioVideo,
  声音: StudioAudio,
  对白: StudioDialogue,
  审片: StudioReview,
  逐集制作: StudioBatch,
  章节: StudioChapters,
  导入导出: StudioFiles,
}
const looking: readonly AiTool[] = ['导演', '画面', '声音', '音效', '导入导出']
interface Props extends FinishView, Pick<StudioTab, 'onSeek' | 'onRange' | 'onZoom' | 'onBox' | 'onHandoff' | 'onInspect'> {
  /** The tool in hand, unless another runner's is. */
  tool: ToolOf<'studio'> | undefined
  foot: HTMLElement | null
  onTool(tool: ToolOf<'studio'>): void
  onWork(runner: Runner, work: ToolWork | undefined): void
  playing: boolean
  onPause(): void
  onVersion(id: string, compare: boolean): void
}
const headings = { preview: '预览', repair: '修复计划', ask: '确认发送给小派' }

function Progress({ store, work }: { store: Store; work: ProductionJob }) {
  const { request } = work
  const job = useStore(store, ({ filmJob }) => (filmJob?.id === work.id ? filmJob : undefined))
  const label =
    request.type === 'produce'
      ? request.operation.type === 'repairLoop'
        ? '正在核对修复计划'
        : `正在处理 · ${productionLabel[request.operation.type]}`
      : request.type === 'task' && request.free
        ? request.free
        : { preview: '正在保存修改', repair: '正在修复与复检', ask: '正在发送给小派', task: '正在分析', present: '正在核对结果' }[
            request.type
          ]
  return filmUnderWay(job) ? (
    <Meter progress label={job.state === 'queued' ? '排队中' : label} value={job.progress} max={100} valueText={`${job.progress}%`} />
  ) : (
    <span role="status">{label}…</span>
  )
}

function Approval({ step }: { step: Exclude<ProductionStep, Preview> }) {
  const { episode, cut } = step.target.view
  if (step.type === 'ask') {
    const { model, text } = step
    return (
      <>
        <strong>
          {model.name} · {model.model}
        </strong>
        <p>
          {model.billing === 'plan' ? '使用账号套餐。' : '按模型用量计费。'}本轮模型费用上限 {money(model.cap)}。
        </p>
        <p>发送以下内容，沿用小派对话上下文，允许读取项目与剪辑信息。生成方案和预算在对话中另行确认。</p>
        <div className="studio-list studio-prompt" tabIndex={0}>
          {text}
        </div>
      </>
    )
  }
  const { operation, plan } = step
  const selected = new Set(operation.ids)
  return (
    <>
      <strong>
        {episode.name} · {cut.name}
      </strong>
      <p>
        仅处理以下 {selected.size} 项，最多 {operation.rounds} 轮。每轮复检，未改善的候选回退。预览后再决定是否应用。
      </p>
      <ol className="studio-list" aria-label="修复范围" tabIndex={0}>
        {episode.reviews
          .filter(({ id }) => selected.has(id))
          .map((review) => (
            <li key={review.id}>
              <time>{timecode(reviewFrame(review, cut, episode), cut.fps)}</time> {review.text}
            </li>
          ))}
      </ol>
      <p className="studio-note">
        {operation.generate && operation.cap
          ? `按以下参数重新生成，每个镜头最多一次。总费用上限 ${operation.cap.amount} ${operation.cap.currency}。可能向所列服务发送提示词和引用素材。取消或回退不会退还已发生的费用。`
          : '仅本地修复，不生成新镜头。'}
      </p>
      <ol className="studio-plan">
        {plan.steps.map((text, index) => (
          <li key={index}>{text}</li>
        ))}
      </ol>
      {plan.warnings.map((warning, index) => (
        <p key={index} className="studio-warning">
          {warning}
        </p>
      ))}
    </>
  )
}

function Delivery({ file }: { file: HandoffResult }) {
  const [saving, setSaving] = useState(false)
  const [notice, tell] = useState<Worded & { error?: boolean }>()
  const save = async () => {
    if (!file.download || saving) return
    setSaving(true)
    tell(undefined)
    try {
      if (serverSaves) {
        const name = await saveHere(file.download, false)
        if (name) tell({ message: `已保存「${name}」` })
      } else {
        download(file.download, file.name)
        tell({ message: `已请求下载「${file.name}」` })
      }
    } catch (error) {
      tell({ ...wordsOf(error, '未能保存文件，请重试'), error: true })
    } finally {
      setSaving(false)
    }
  }
  if (file.path)
    return (
      <div className="studio-note">
        已保存至 {file.path} <Reveal path={file.path} link="link" />
      </div>
    )
  if (!file.download) return <p role="alert">未收到文件，请重新导出。</p>
  return (
    <div className="studio-section">
      <button type="button" className="studio-primary" disabled={saving} onClick={() => void save()}>
        {saving ? '正在保存…' : serverSaves ? '保存到本机' : '下载'} · {file.name}
      </button>
      {notice && (
        <div role={notice.error ? 'alert' : 'status'}>
          {notice.message}
          <Said text={notice.detail} />
        </div>
      )}
    </div>
  )
}

type Transport = Pick<Props, 'playing' | 'onPause'>

function Material({ source, playing, onPause }: { source: FilmSource } & Transport) {
  const [broken, setBroken] = useState(false)
  const player = useRef<HTMLMediaElement | null>(null)
  useLayoutEffect(() => {
    if (playing) player.current?.pause()
  }, [playing])
  const file = { src: assetUrl(source.asset), onError: () => setBroken(true) }
  if (broken) return <p role="alert">无法预览「{source.name}」，请检查素材。</p>
  if (source.kind === 'image') return <img alt={source.name} {...file} />
  const controls = {
    ...file,
    controls: true,
    preload: 'metadata',
    'aria-label': source.name,
    onPlay: onPause,
    ref: (node: HTMLMediaElement | null) => {
      player.current = node
    },
  }
  return source.kind === 'audio' ? <audio {...controls} /> : <video {...controls} playsInline />
}

/** An alternate or a new mix can run longer than the original. Its clock must not move the editor's playhead. */
function Screening({ cut, position, playing, onPause }: { cut: PlayedCut; position: { frame: number; fps: number } } & Transport) {
  const length = useMemo(() => filmLength(cut), [cut])
  const [frame, seek] = useState(0)
  const [running, play] = useState(false)
  const stop = useCallback(() => play(false), [])
  useLayoutEffect(() => {
    stop()
    seek(Math.min(Math.floor((position.frame * cut.fps) / position.fps), Math.max(0, length - 1)))
  }, [position, cut.fps, length, stop])
  useLayoutEffect(stop, [cut, stop])
  if (playing && running) stop()
  if (!length) return <p>此版本的时间线为空。</p>
  return (
    <div className="studio-screen" role="group" aria-label="剪辑预览">
      <Monitor cut={cut} playing={running} frame={Math.min(frame, length - 1)} onPause={stop} onSeek={seek} />
      <div className="studio-row">
        <button
          type="button"
          onClick={() => {
            onPause()
            if (frame >= length) seek(0)
            play(!running)
          }}
        >
          {running ? '暂停预览' : '播放预览'}
        </button>
        <input
          type="range"
          aria-label="预览播放头"
          min={0}
          max={length}
          value={frame}
          aria-valuetext={timecode(frame, cut.fps)}
          onChange={(event) => {
            stop()
            seek(Number(event.currentTarget.value))
          }}
        />
        <time>{timecode(frame, cut.fps)}</time>
      </div>
      <small>
        {cut.clips.length} 个镜头 · {length} 帧 · {cut.width} × {cut.height} · {cut.fps} fps
      </small>
    </div>
  )
}

function ReportList<T>({
  title,
  rows,
  tools,
  children,
}: {
  title: string
  rows: T[]
  tools?: ReactNode
  children(row: T, index: number): ReactNode
}) {
  const [start, page] = useState(0)
  const size = 20
  return (
    <section className="studio-section">
      <div className="studio-row">
        <h4>
          {title} · {rows.length}
        </h4>
        {rows.length > size && (
          <>
            <button type="button" aria-label={`${title}上一页`} disabled={!start} onClick={() => page(start - size)}>
              上一页
            </button>
            <span>
              {start / size + 1} / {Math.ceil(rows.length / size)}
            </span>
            <button type="button" aria-label={`${title}下一页`} disabled={start + size >= rows.length} onClick={() => page(start + size)}>
              下一页
            </button>
          </>
        )}
      </div>
      {tools}
      <div key={start} className="studio-list" role="group" aria-label={title}>
        {rows.slice(start, start + size).map((row, index) => children(row, start + index))}
      </div>
    </section>
  )
}

function ReportRows<T>({
  title,
  rows,
  label,
  fps,
  seek,
}: {
  title: string
  rows: T[]
  label(row: T): { frame: number; end?: number; text: string }
  fps: number
  seek(frame: number): void
}) {
  return (
    <ReportList title={title} rows={rows}>
      {(row, index) => {
        const { frame, text, end } = label(row)
        const at = timecode(frame, fps)
        return (
          <button className="studio-point" type="button" key={index} aria-label={`定位 ${at} ${text}`} onClick={() => seek(frame)}>
            <time>
              {at}
              {end !== undefined && end > frame && ` – ${timecode(end - 1, fps)}`}
            </time>
            {text}
          </button>
        )
      }}
    </ReportList>
  )
}

function Changes({
  preview,
  kept,
  choose,
  locate,
}: {
  preview: Preview
  kept: PlayedCut
  choose(keep: ReadonlySet<string>): void
  locate(mark: CutMark, previewFrame?: number): void
}) {
  const { review, atomic, result, target } = preview
  const evidence = useMemo(() => Map.groupBy(result.points, ({ item }) => item), [result.points])
  const starts = useMemo(() => {
    const starts = new Map<string, number>()
    for (const track of [kept.clips, kept.overlays ?? [], kept.sounds, kept.captions]) {
      for (const item of track) starts.set(item.id, item.start)
    }
    return starts
  }, [kept])
  if (!review) return null
  const { groups, keep } = review
  const tools = !atomic && (
    <div className="studio-row">
      <strong role="status">
        保留 {keep.size} / {groups.length} 组
      </strong>
      {groups.length > 1 && (
        <>
          <button type="button" disabled={keep.size === groups.length} onClick={() => choose(new Set(groups.map(({ id }) => id)))}>
            全部保留
          </button>
          <button type="button" disabled={!keep.size} onClick={() => choose(new Set())}>
            全部跳过
          </button>
        </>
      )}
    </div>
  )
  return (
    <ReportList title="剪辑改动" rows={groups} tools={tools}>
      {({ id, label, linked, marks }, index) => {
        const checked = keep.has(id)
        return (
          <div className="studio-change" key={id}>
            {atomic ? (
              <strong>{label}</strong>
            ) : (
              <label className="studio-check">
                <input
                  type="checkbox"
                  aria-label={`保留第 ${index + 1} 组 · ${label}`}
                  checked={checked}
                  onChange={() => {
                    const next = new Set(keep)
                    if (checked) next.delete(id)
                    else next.add(id)
                    choose(next)
                  }}
                />
                <strong>{label}</strong>
                <span>{checked ? '保留' : '已跳过'}</span>
              </label>
            )}
            {linked && <p className="studio-warning">{linked}</p>}
            {marks.map((mark, i) => {
              const { before, name, detail } = mark
              const after = checked ? (mark.track === 'cut' ? mark.after?.start : starts.get(mark.item)) : undefined
              const reason = evidence.get(mark.item)?.[0]?.label
              return (
                <div className="studio-change-mark" key={i}>
                  <div>
                    {marks.length > 1 && `${name} · `}
                    {detail}
                  </div>
                  {reason && reason !== detail && <p>{reason}</p>}
                  {(before || after !== undefined) && (
                    <div className="studio-row">
                      {before && (
                        <button
                          type="button"
                          aria-label={`定位原版 ${timecode(before.start, target.view.cut.fps)} ${name}`}
                          onClick={() => locate(mark)}
                        >
                          原版 <time>{timecode(before.start, target.view.cut.fps)}</time>
                        </button>
                      )}
                      {after !== undefined && (
                        <button
                          type="button"
                          aria-label={`定位预览 ${timecode(after, kept.fps)} ${name}`}
                          onClick={() => locate(mark, after)}
                        >
                          预览 <time>{timecode(after, kept.fps)}</time>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )
      }}
    </ReportList>
  )
}

const findingText = ({ code, text }: Finding) => `${findingLabels[code]} · ${text}`

function Report({ preview, view, choose }: { preview: Preview; view: Props; choose(keep: ReadonlySet<string>): void }) {
  const { result, target, next, atomic, review } = preview
  const partial = review && review.keep.size < review.groups.length
  const screen = useRef<HTMLDivElement>(null)
  const { story, versions, findings, scores, comparisons, points, otherCuts, materials } = result
  const extraPoints = useMemo(() => {
    if (!points.length || !findings?.length) return points
    // An audit also emits seek points for clients without a findings list. Keep ranges and any other evidence.
    const key = (frame: number, item: string | undefined, label: string) => JSON.stringify([frame, item, label])
    const shown = new Set<string>()
    for (const finding of findings) shown.add(key(finding.frame, finding.item, findingText(finding)))
    return points.filter(({ frame, end, item, label }) => end !== undefined || !shown.has(key(frame, item, label)))
  }, [findings, points])
  const { cut, episode, editor } = target.view
  const [selected, select] = useState(0)
  const [pair, compare] = useState(0)
  const [position, move] = useState({ frame: points[0]?.frame ?? target.view.frame, fps: cut.fps })
  const seek = (frame: number) => {
    view.onSeek(frame)
    move({ frame, fps: cut.fps })
  }
  const navigation = { fps: cut.fps, seek }
  const transport = { playing: view.playing, onPause: view.onPause }
  const options = useMemo(() => {
    const choices: ({ label: string; candidate: Cut } | { label: string; source: FilmSource })[] = []
    if (result.cut) choices.push({ label: `应用后 · ${result.cut.name}`, candidate: result.cut })
    for (const candidate of versions ?? []) choices.push({ label: `新版本 · ${candidate.name}`, candidate })
    for (const { episodeId, cut: candidate } of otherCuts ?? []) {
      const episode = editor.film.episodes.find(({ id }) => id === episodeId)!
      choices.push({ label: `${episode.name} · ${candidate.name}`, candidate })
    }
    if (choices.length) choices.push({ label: `原版 · ${cut.name}`, candidate: cut })
    for (const source of materials ?? []) choices.push({ label: `素材 · ${source.name}`, source })
    return choices
  }, [cut, editor.film, result.cut, versions, otherCuts, materials])
  const locate = (mark: CutMark, previewFrame?: number) => {
    const original = previewFrame === undefined
    const frame = previewFrame ?? mark.before!.start
    const fps = original ? cut.fps : result.cut!.fps
    // Inspecting the item would leave this panel.
    view.onSeek(mark.before?.start ?? Math.round((frame * cut.fps) / fps))
    select(original ? options.findLastIndex((option) => 'candidate' in option && option.candidate === cut) : 0)
    move({ frame, fps })
    screen.current?.scrollIntoView({ block: 'nearest' })
  }
  const item = options[selected]
  const kept = useMemo(() => result.cut && playedCut(result.cut), [result.cut])
  const alternate = item && 'candidate' in item && item.candidate !== result.cut ? item.candidate : undefined
  const screening = useMemo(() => (alternate ? playedCut(alternate) : kept), [alternate, kept])
  const comparison = comparisons?.[pair]
  return (
    <>
      {partial && !!result.notices.length && <strong>原方案说明</strong>}
      {result.notices.map((text, index) => (
        <p key={index}>{text}</p>
      ))}
      {atomic && <p className="studio-warning">{atomic}</p>}
      {result.delivery && <Delivery file={result.delivery} />}
      {!!versions?.length && (
        <p>
          新增 {versions.length} 个可编辑版本：{versions.map(({ name }) => name).join('、')}。不切换当前版本。
        </p>
      )}
      {!!otherCuts?.length && (
        <p className="studio-warning">
          同时更新：
          {otherCuts
            .map(({ episodeId, cut }) => `${editor.film.episodes.find(({ id }) => id === episodeId)!.name}「${cut.name}」`)
            .join('、')}
          。
        </p>
      )}
      {!!materials?.length && <p>素材库 · {materials.length} 份候选素材</p>}
      {story && (
        <details className="studio-section">
          <summary>
            剧本与分镜 · {episode.story.shots.length} → {story.shots.length} 镜
          </summary>
          {story.title !== episode.story.title && <strong>{story.title}</strong>}
          {story.script !== episode.story.script && <p className="studio-prompt">{story.script || '清空剧本'}</p>}
          <ol className="studio-list" tabIndex={0}>
            {story.shots.map((shot) => (
              <li key={shot.id}>
                <strong>{[shot.number, shot.scene, shot.size, shot.camera, shot.duration].filter(Boolean).join(' · ')}</strong>
                <p>{[shot.people, shot.action, shot.sound, shot.references].filter(Boolean).join(' / ')}</p>
              </li>
            ))}
          </ol>
        </details>
      )}
      {item && (
        <div className="studio-section studio-media" ref={screen}>
          {options.length > 1 ? (
            <select aria-label="预览内容" value={selected} onChange={(e) => select(Number(e.currentTarget.value))}>
              {options.map(({ label }, index) => (
                <option key={index} value={index}>
                  {label}
                </option>
              ))}
            </select>
          ) : (
            <strong>{item.label}</strong>
          )}
          {'source' in item ? (
            <Material key={selected} source={item.source} {...transport} />
          ) : (
            screening && <Screening key={selected} cut={screening} position={position} {...transport} />
          )}
        </div>
      )}
      {review && kept && (
        <Changes
          preview={preview}
          kept={kept}
          choose={(keep) => {
            choose(keep)
            select(0)
          }}
          locate={locate}
        />
      )}
      {comparisons && comparison && (
        <div className="studio-section studio-media">
          <div className="studio-row">
            <h4>修复对比</h4>
            <select
              aria-label="选择对比帧"
              value={pair}
              onChange={(e) => {
                const index = Number(e.currentTarget.value)
                compare(index)
                seek(comparisons[index]!.frame)
              }}
            >
              {comparisons.map(({ frame }, i) => (
                <option key={i} value={i}>
                  {i + 1} · {timecode(frame, cut.fps)}
                </option>
              ))}
            </select>
            <button type="button" onClick={() => seek(comparison.frame)}>
              定位
            </button>
          </div>
          <div className="studio-grid" key={pair}>
            <figure>
              <Material source={comparison.before} {...transport} />
              <figcaption>修复前</figcaption>
            </figure>
            <figure>
              <Material source={comparison.after} {...transport} />
              <figcaption>候选</figcaption>
            </figure>
          </div>
        </div>
      )}
      {!!scores?.length && (
        <ReportRows
          title="复检评分"
          rows={scores}
          {...navigation}
          label={({ frame, name, before, after, accepted }) => ({
            frame,
            text: `${name} · ${before} → ${after} · ${accepted ? '保留' : '已回退'}`,
          })}
        />
      )}
      {!!findings?.length && (
        <ReportRows
          title="发现的问题"
          rows={findings}
          {...navigation}
          label={(finding) => ({ frame: finding.frame, text: findingText(finding) })}
        />
      )}
      {!!extraPoints.length && (
        <ReportRows
          title="定位原片"
          rows={extraPoints}
          {...navigation}
          label={({ frame, end, label }) => ({ frame, text: label, ...(end !== undefined && { end }) })}
        />
      )}
      {!next && !result.delivery && <p className="studio-note">{partial ? '未选择改动，保留原版。' : '没有需要应用的改动。'}</p>}
    </>
  )
}

function actionName(step: ProductionStep) {
  if (step.type === 'ask') return '确认发送'
  if (step.type === 'repair') return '确认并执行修复'
  if (!step.next) return ''
  if (step.review && step.review.keep.size < step.review.groups.length) return `应用所选 ${step.review.keep.size} 组`
  const { versions, otherCuts, findings, cut, story, materials } = step.result
  if (versions?.length) return cut || story ? '应用并新建版本' : '新建版本'
  if (otherCuts?.length) return `更新 ${otherCuts.length} 个目标剪辑`
  if (!cut && !story) {
    if (materials?.length) return '加入素材库'
    if (findings?.length) return '保存审片结果'
  }
  return '应用到当前剪辑'
}

export function Production(props: Props) {
  const key = useStore(props.store, (state) =>
    JSON.stringify([personOf(state), state.principal.id, state.documentId, props.episode.id, props.cut.id]),
  )
  return <Panel key={key} {...props} />
}

/** What to say once a job was stopped; nothing for one that cannot be. */
const stopOf = ({ request, saving }: Partial<ProductionJob> = {}) =>
  saving
    ? undefined
    : (request?.type === 'task' && !request.free) || (request?.type === 'repair' && request.operation.generate)
      ? PAID_STOP
      : request && ['task', 'repair', 'produce'].includes(request.type)
        ? UNPAID_STOP
        : undefined

function Panel(view: Props) {
  const { store, editor, tool, foot, onTool, onWork } = view
  /** The tool the job, its answer or its question is of. */
  const [at, hold] = useState(tool)
  const here = !!tool && tool === at
  const [asked, show] = useState<ProductionStep>()
  const step = asked?.type === 'preview' ? previewNow(asked, view) : asked
  const [work, setWork] = useState<ProductionJob>()
  const [notice, tell] = useState<Worded & { versions?: string[]; error?: boolean; settings?: boolean }>()
  const pending = useRef<ProductionJob | undefined>(undefined)
  const latest = useRef<Props | undefined>(view)
  const message = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const backend = useStore(store, (s) => s.backend)
  // Once a tool looks through the media it goes on having them, out of sight too.
  const [looks, look] = useState(false)
  if (tool && !looks && looking.includes(tool)) look(true)
  const media = useMemo(() => (looks ? creationMedia(editor.doc, editor.film, backend) : []), [looks, editor.doc, editor.film, backend])
  const blocked = useStore(store, (state) => productionAccess(state, view.readOnly))
  const invalid = useStore(store, () => asked && stepBlock(asked, view))
  const other = useStore(store, (state) => filmUnderWay(state.filmJob))
  const busy = !!work || !!step
  const reviewing = !!step
  const [was, setWas] = useState(here)
  if (was !== here) {
    setWas(here)
    if (!here && !work) tell(undefined)
  }
  const abort = useCallback(() => {
    const job = pending.current
    pending.current = undefined
    job?.controller.abort()
  }, [])
  useLayoutEffect(
    () => () => {
      latest.current = undefined
      tellStopped(stopOf(pending.current))
      abort()
    },
    [abort],
  )
  useLayoutEffect(() => {
    latest.current = view
  })
  useLayoutEffect(() => {
    if (!here) return
    if (reviewing) {
      heading.current?.focus({ preventScroll: true })
      heading.current?.scrollIntoView({ block: 'nearest' })
    } else if (!work) {
      trigger.current?.focus({ preventScroll: !!notice })
      trigger.current = null
    }
  }, [reviewing, here, work, notice])
  useLayoutEffect(() => {
    message.current?.scrollIntoView({ block: 'nearest' })
  }, [notice])

  const stopped = stopOf(work)
  const stop = useCallback(() => {
    abort()
    setWork(undefined)
    tell({ message: stopped ?? '' })
  }, [abort, stopped])
  const left = step ? '待确认' : notice && (notice.error ? '未完成' : '已完成')
  const working = !!work
  useLayoutEffect(() => {
    onWork('studio', at && (working || left) ? { tool: at, left: working ? undefined : left, stopped, stop } : undefined)
    return () => onWork('studio', undefined)
  }, [onWork, at, working, left, stopped, stop])
  const run = async (request: StudioRequest) => {
    if (pending.current || !latest.current) return
    const job: ProductionJob = { request, id: randomId(), controller: new AbortController() }
    pending.current = job
    hold(tool)
    const current = () => (pending.current === job ? latest.current : undefined)
    view.onPause()
    setWork(job)
    show(undefined)
    tell(undefined)
    try {
      const response = await productionJob(job, current, () => {
        job.saving = true
        if (current()) setWork({ ...job })
      })
      if (!current()) return
      if (response.type === 'done') tell(response)
      else show(response)
    } catch (error) {
      if (current()) tell({ error: true, ...wordsOf(error, '未能完成，请重试') })
    } finally {
      if (current()) {
        pending.current = undefined
        setWork(undefined)
      }
    }
  }
  const start = (request: StudioRequest) => {
    if (!busy && !blocked) void run(request)
  }
  // A revision can advance without replacing editor.doc. Refresh new launches, never an outstanding proposal.
  useStore(store, (state) => state.rev)
  const target = creationTarget(view)
  const props: StudioTab = {
    ...view,
    busy,
    media,
    readOnly: !!blocked,
    ...(blocked && { blocked }),
    propose: (operation, folder) => start({ type: 'produce', target, operation, ...(folder && { folder }) }),
    task: (work, free, range) => start({ type: 'task', target, work, ...(free && { free }), ...(range && { range }) }),
    present: (result) => start({ type: 'present', target, result }),
    ask: (text) => {
      if (busy || blocked) return
      hold(tool)
      const model = finishModel(store.state)
      const reason = modelBlock(store.state)
      if (!model || reason) return tell({ message: reason, error: true, settings: !model })
      if (!text.trim() || text.length > 4000) return tell({ message: '请检查要发送的内容，每次最多发送 4000 字。', error: true })
      view.onPause()
      tell(undefined)
      show({ type: 'ask', target, model, text })
    },
  }
  const choose = (keep: ReadonlySet<string>) => {
    if (asked?.type !== 'preview' || invalid) return
    try {
      show(chooseProduction(asked, keep))
      tell(undefined)
    } catch (error) {
      tell({ error: true, ...wordsOf(error, '不能组合这些改动，请重新选择') })
    }
  }
  const back = () => show(undefined)
  const action = step && actionName(step)
  return (
    <>
      <ToolFoot
        slot={foot}
        away={!here && at}
        work={work && <Progress store={store} work={work} />}
        left={left}
        stop={stopped && stop}
        onShow={() => at && onTool(at)}
      />
      <div className="film-studio">
        {here && notice && (
          <div ref={message} className="studio-note" role={notice.error ? 'alert' : 'status'}>
            {notice.message}
            <Said text={notice.detail} />
            {notice.settings && (
              <button type="button" onClick={() => jump(store, placeAt('agent'))}>
                去设置小派模型
              </button>
            )}
            {notice.versions?.map((id) => {
              const version = view.episode.cuts.find((cut) => cut.id === id)
              return (
                version && (
                  <div key={id} className="studio-row">
                    <strong>{version.name}</strong>
                    <button type="button" onClick={() => view.onVersion(id, true)}>
                      对比版本
                    </button>
                    <button type="button" onClick={() => view.onVersion(id, false)}>
                      打开版本
                    </button>
                  </div>
                )
              )
            })}
          </div>
        )}
        {here && step && (
          <section className="studio-section" role="dialog" aria-label={headings[step.type]} onKeyDown={closesOnEscape(back)}>
            <h3 tabIndex={-1} ref={heading}>
              {headings[step.type]}
            </h3>
            {step.type === 'preview' && <JobScope cut={step.target.view.cut} of={step.of} />}
            {step.type === 'preview' ? !invalid && <Report preview={step} view={view} choose={choose} /> : <Approval step={step} />}
            {step.type === 'preview' && step.replaces && !invalid && <p role="status">{step.replaces}</p>}
            {step.type === 'preview' && step.updated && !invalid && <p role="status">{step.updated}</p>}
            {invalid && <p role="alert">{invalid}</p>}
            <div className={step.type === 'preview' ? 'studio-actions studio-apply' : 'studio-actions'}>
              <button type="button" onClick={back}>
                返回
              </button>
              {action && (
                <button type="button" className="studio-primary" disabled={!!invalid} onClick={() => asked && void run(asked)}>
                  {action}
                </button>
              )}
            </div>
          </section>
        )}
        <fieldset
          className="studio-fields"
          hidden={here && !!step}
          disabled={busy}
          onClickCapture={(event) => {
            trigger.current = (event.target as Element).closest('button')
          }}
        >
          {blocked && <p className="studio-note">{blocked}</p>}
          {other && !busy && tool !== '逐集制作' && <p className="studio-note">影片任务进行中，请等待完成</p>}
          <ToolForms tool={tool}>
            {(name) => {
              const Tool = forms[name]
              return <Tool {...props} />
            }}
          </ToolForms>
        </fieldset>
      </div>
    </>
  )
}
