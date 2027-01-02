import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { assistStory } from '@picreation/kernel/shared/assistStory'
import type { AssistTask, MediaEntry, CreateOf } from '@picreation/kernel/shared/filmCreation'
import { creationMedia } from '@picreation/kernel/shared/creationMedia'
import { trailerRange } from '@picreation/kernel/shared/creationStory'
import { voiceCues } from '@picreation/kernel/shared/creationVoice'
import { filmUnderWay } from '@picreation/kernel/shared/filmExport'
import { money } from '@picreation/kernel/shared/image'
import type { Worded } from '@picreation/kernel/shared/reason'
import { filmLength, playedCut, type PlayedCut } from '@picreation/kernel/shared/timeline'
import { wordsOf } from '../../shared/failure'
import { failed } from '../actions'
import { closesOnEscape } from '../modal'
import { jump, placeAt } from '../places/places'
import { Said } from '../said'
import { holds, useStore } from '../store'
import type { Runner, ToolOf } from './toolParts'
import { timecode } from './assemble'
import { CreateMedia } from './CreateMedia'
import { CreateRhythm } from './CreateRhythm'
import { CreateBroll, CreateTrailer } from './CreateStory'
import { CreateTranscript } from './CreateTranscript'
import { CreateVoice } from './CreateVoice'
import {
  creationBlock,
  proposalNow,
  creationJob,
  creationTarget,
  modelBlock,
  type Consent,
  type CreateTab,
  type CreateView,
  type CreationJob,
  type ModelRequest,
  type Proposal,
} from './creationJob'
import { finishModel } from './finishJob'
import { Monitor } from './Monitor'
import { versionDifferences } from './restoreVersion'
import { PAID_STOP, tellStopped, ToolFoot, ToolForms, UNPAID_STOP, type ToolWork } from './ToolForms'
import { JobScope } from './JobScope'
import './creation.css'

interface Props extends CreateView {
  /** The tool in hand, unless another runner's is. */
  tool: ToolOf<'create'> | undefined
  foot: HTMLElement | null
  onTool(tool: ToolOf<'create'>): void
  onWork(runner: Runner, work: ToolWork | undefined): void
  analysis?: CreateOf<'trackMask' | 'matchCut'>
  onStarted?(): void
  playing: boolean
  onPause(): void
  onVersion(id: string, compare: boolean): void
}

const forms = {
  文本: CreateTranscript,
  素材: CreateMedia,
  节奏: CreateRhythm,
  补画面: CreateBroll,
  预告片: CreateTrailer,
  配音: CreateVoice,
}
const working = { compose: '正在本地分析', assist: '正在请小派分析', ask: '正在发送配音计划', preview: '正在保存修改' }
const titles = {
  trackMask: '遮罩跟踪',
  matchCut: '匹配切换',
  transcript: '文本剪辑',
  beats: '智能卡点',
  reference: '参考片',
  pacing: '剪辑节奏',
  trailer: '预告片',
  broll: '补充画面',
  localize: '字幕与配音',
}
const sending = { translate: '确认发送台词', vision: '确认发送画面', story: '确认发送剧情' }

function scopeOf(task: AssistTask, { cut, episode }: CreateView, media: MediaEntry[]) {
  if (task.type === 'vision') {
    const sources = new Map(media.map(({ ref, source }) => [ref, source]))
    const items = task.refs.map((ref) => {
      const source = sources.get(ref)
      if (!source || source.kind === 'audio') throw new Error('所选素材已变更，请重新选择图片或视频')
      return `${source.kind === 'image' ? '图片' : '视频'} · ${source.name || '未命名'}`
    })
    return {
      items,
      scope: `发送检索词「${task.query}」和以下 ${items.length} 项的缩略图拼图。每张图片 1 帧，每段视频最多 3 帧，不发送文件名、原文件或声音。`,
    }
  }
  if (task.type === 'translate') {
    const cues = new Map(voiceCues(cut, episode).map((line) => [line.id, line]))
    const items = task.ids.map((id) => {
      const cue = cues.get(id)
      if (!cue) throw new Error('台词已变更，请重新选择')
      return `${timecode(cue.start, cut.fps)} · ${cue.frames} 帧 · ${cue.text}`
    })
    return { items, scope: `翻译成${task.language}。仅发送以下 ${items.length} 句台词、时码和帧率，不发送声音或画面。` }
  }
  const { start, end } = trailerRange(cut, task)
  const items = assistStory(cut, episode, task).map(({ frames, words }) => `${frames} 帧 · ${words.join(' / ')}`)
  const span = `${timecode(start, cut.fps)} – ${timecode(end - 1, cut.fps)}`
  return {
    items,
    scope: `${span} · ${items.length} 个镜头。发送以下分镜和字幕文字、时长、帧率及预告片目标 ${task.frames} 帧，不发送画面或声音。`,
  }
}

function ConsentDetails({ consent }: { consent: Consent }) {
  const { model } = consent
  return (
    <>
      <div className="create-note">
        <strong>
          {model.name} · {model.model}
        </strong>
        <p>
          {model.billing === 'plan' ? '使用账号套餐。' : '按模型用量计费。'}本轮模型费用上限 {money(model.cap)}。
        </p>
      </div>
      {consent.type === 'ask' ? (
        <>
          {consent.scope && <strong>{consent.scope}</strong>}
          <p>联网发送以下配音计划，沿用小派对话上下文，允许小派读取项目和剪辑信息。生成方案和预算在对话中另行确认。</p>
          <div className="create-list create-prompt" tabIndex={0}>
            {consent.text}
          </div>
        </>
      ) : (
        <>
          <p>{consent.scope}</p>
          <ol className="create-list" tabIndex={0} aria-label="发送范围">
            {consent.items.map((item, i) => (
              <li className="create-item" key={i}>
                {item}
              </li>
            ))}
          </ol>
          <p>仅用于本次联网分析，不会直接修改剪辑。取消不能撤回已发出的内容或费用。</p>
        </>
      )}
    </>
  )
}

/** The proposal has its own clock and audio, including anything that extends beyond the current cut. */
function Audition({ cut, length, playing, onPause }: { cut: PlayedCut; length: number } & Pick<Props, 'playing' | 'onPause'>) {
  const [frame, seek] = useState(0)
  const [running, play] = useState(false)
  const pause = useCallback(() => play(false), [])
  if (playing && running) pause()
  if (!length) return <p>应用后时间线将为空。</p>
  return (
    <div className="create-audition" role="group" aria-label="方案预览">
      <Monitor cut={cut} frame={Math.min(length - 1, frame)} playing={running} onSeek={seek} onPause={pause} />
      <div className="create-row">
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
          aria-label="方案播放头"
          min={0}
          max={length}
          value={frame}
          aria-valuetext={timecode(frame, cut.fps)}
          onChange={(e) => {
            pause()
            seek(Number(e.currentTarget.value))
          }}
        />
        <time>{timecode(frame, cut.fps)}</time>
      </div>
    </div>
  )
}

function Preview({ proposal, view, blocked }: { proposal: Proposal; view: Props; blocked: boolean }) {
  const { next, result, operation, target } = proposal
  const before = target.view.cut
  const after = next && result.cut
  const trailer = operation.type === 'trailer'
  const preview = useMemo(() => {
    if (!after) return
    const cut = playedCut(after)
    const length = filmLength(cut)
    const changes = trailer ? 0 : versionDifferences(before, after).length
    const summary = trailer
      ? `新建「${after.name}」· ${cut.clips.length} 个镜头 · ${length} 帧。保留原版，可单独编辑。`
      : `${changes ? `${changes} 处变化 · ` : ''}全片 ${filmLength(playedCut(before))} → ${length} 帧，应用后可撤销。`
    return { cut, length, summary }
  }, [before, after, trailer])
  return (
    <>
      <p>{preview?.summary ?? '没有需要应用的改动'}</p>
      {preview && !blocked && <Audition cut={preview.cut} length={preview.length} playing={view.playing} onPause={view.onPause} />}
      {result.notices.map((text, i) => (
        <p key={i}>{text}</p>
      ))}
      {!!result.points.length && (
        <>
          <strong>定位原片 · {result.points.length} 处</strong>
          <div className="create-list">
            {result.points.map(({ frame, label, end }, i) => (
              <button
                type="button"
                className="create-point"
                key={i}
                disabled={blocked}
                aria-label={`定位 ${label}`}
                onClick={() => view.onSeek(frame)}
              >
                <time>
                  {timecode(frame, before.fps)}
                  {end !== undefined && end > frame && ` – ${timecode(end - 1, before.fps)}`}
                </time>
                {label}
              </button>
            ))}
          </div>
        </>
      )}
    </>
  )
}

export function Creation(props: Props) {
  const key = useStore(props.store, (state) =>
    JSON.stringify([state.principal.account, state.principal.id, state.documentId, props.episode.id, props.cut.id]),
  )
  return <Panel key={key} {...props} />
}

/** What to say once a job was stopped; nothing for one that cannot be. */
const stopOf = (work: keyof typeof working | undefined) => (work === 'assist' ? PAID_STOP : work === 'compose' ? UNPAID_STOP : undefined)

function Panel(view: Props) {
  const { editor, store, tool, foot, onTool, onWork } = view
  /** The tool the job, its answer or its question is of. */
  const [at, hold] = useState(tool)
  const here = !!tool && tool === at
  const [asked, show] = useState<Proposal | Consent>()
  const step = asked?.type === 'preview' ? proposalNow(asked, view) : asked
  const [work, setWork] = useState<keyof typeof working>()
  const [notice, tell] = useState<Worded & { version?: string; error?: boolean }>()
  const pending = useRef<CreationJob | undefined>(undefined)
  const latest = useRef(view)
  const message = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const backend = useStore(store, (s) => s.backend)
  const usesMedia = !!tool && tool !== '文本' && tool !== '节奏'
  // Once a tool looks through the media it goes on having them, out of sight too.
  const [looks, look] = useState(usesMedia)
  if (usesMedia && !looks) look(true)
  const media = useMemo(() => (looks ? creationMedia(editor.doc, editor.film, backend) : []), [looks, editor.doc, editor.film, backend])
  const own = useStore(store, (s) => holds(s, 'own'))
  const online = useStore(store, (s) => s.online)
  const otherJob = useStore(store, (s) => filmUnderWay(s.filmJob))
  const blocked = useStore(store, modelBlock)
  const local = view.readOnly
    ? '当前版本只读'
    : !online
      ? '未连接，请恢复连接后重试'
      : !own
        ? '本地处理需要项目所有者或成员权限'
        : otherJob && !work
          ? '请等待当前影片任务完成'
          : ''
  const stale = useStore(store, () => asked && creationBlock(asked, view))
  const invalid = stale || (step?.type === 'preview' && step.refused) || local || (step?.type === 'preview' ? '' : blocked)
  const busy = !!work || !!step
  const version = notice?.version && view.episode.cuts.find((item) => item.id === notice.version)
  const [was, setWas] = useState(here)
  if (was !== here) {
    setWas(here)
    if (!here && !work) tell(undefined)
  }
  const abort = useCallback(() => {
    const job = pending.current
    pending.current = undefined
    if (job?.stop) void job.stop().catch(failed)
  }, [])
  useLayoutEffect(
    () => () => {
      tellStopped(stopOf(pending.current?.request.type))
      abort()
    },
    [abort],
  )
  useLayoutEffect(() => {
    latest.current = view
  })
  useLayoutEffect(() => {
    if (!here) return
    if (!step) {
      trigger.current?.focus()
      trigger.current = null
      return
    }
    heading.current?.focus({ preventScroll: true })
    heading.current?.scrollIntoView({ block: 'nearest' })
  }, [step, here])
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
  const making = !!work
  useLayoutEffect(() => {
    onWork('create', at && (making || left) ? { tool: at, left: making ? undefined : left, stopped, stop } : undefined)
    return () => onWork('create', undefined)
  }, [onWork, at, making, left, stopped, stop])
  const problem = (error: unknown) => tell({ error: true, ...wordsOf(error, '未能完成，请重试') })
  const run = async (request: CreationJob['request']) => {
    if (pending.current) return
    const job = { request }
    pending.current = job
    hold(tool)
    const current = () => (pending.current === job ? latest.current : undefined)
    setWork(request.type)
    show(undefined)
    tell(undefined)
    try {
      const response = await creationJob(job, current)
      if (!current()) return
      if (response.type === 'preview') show(response)
      else tell(response)
    } catch (error) {
      if (current()) problem(error)
    } finally {
      if (current()) {
        pending.current = undefined
        setWork(undefined)
      }
    }
  }
  const confirm = (prepare: () => ModelRequest) => {
    if (busy || blocked || local) return
    const model = finishModel(store.state)
    if (!model) return
    hold(tool)
    tell(undefined)
    try {
      const request = prepare()
      if (request.type === 'ask' && (!request.text.trim() || request.text.length > 4000))
        throw new Error('请检查配音计划，每次最多发送 4000 字')
      view.onPause()
      show({ ...request, target: creationTarget(view), model })
    } catch (error) {
      problem(error)
    }
  }
  const props: CreateTab = {
    ...view,
    media,
    busy,
    readOnly: !!local,
    ...(blocked && { blocked }),
    propose: (operation) => {
      if (!busy && !local) void run({ type: 'compose', operation, target: creationTarget(view) })
    },
    assist: (task, accept) => confirm(() => ({ type: 'assist', task, accept, ...scopeOf(task, view, media) })),
    ask: (text, scope) => confirm(() => ({ type: 'ask', text, ...(scope && { scope }) })),
  }
  // The inspector hands off a single request. A strict-mode remount must not start a second analysis.
  useLayoutEffect(() => {
    const { analysis, onStarted } = view
    if (!analysis) return
    let mounted = true
    queueMicrotask(() => {
      if (!mounted) return
      onStarted?.()
      hold(tool)
      if (local) tell({ error: true, message: local })
      else props.propose(analysis)
    })
    return () => {
      mounted = false
    }
  })
  const back = () => show(undefined)
  const action =
    step?.type === 'assist'
      ? sending[step.task.type]
      : step?.type === 'ask'
        ? '发送配音计划'
        : step?.next
          ? step.operation.type === 'trailer'
            ? '新建预告片'
            : '应用到当前剪辑'
          : ''
  return (
    <>
      <ToolFoot
        slot={foot}
        away={!here && at}
        work={work && <span role="status">{working[work]}…</span>}
        left={left}
        stop={stopped && stop}
        onShow={() => at && onTool(at)}
      />
      <div className="film-create">
        {here && notice && (
          <div className="create-note" role={notice.error ? 'alert' : 'status'} ref={message}>
            {notice.message}
            <Said text={notice.detail} />
            {version && (
              <div className="create-actions">
                <button type="button" onClick={() => view.onVersion(version.id, true)}>
                  对比版本
                </button>
                <button type="button" onClick={() => view.onVersion(version.id, false)}>
                  打开预告片
                </button>
              </div>
            )}
          </div>
        )}
        {here && step && (
          <section
            role="dialog"
            className="create-group"
            aria-label={step.type === 'preview' ? '预览' : '发送确认'}
            onKeyDown={closesOnEscape(back)}
          >
            <h3 tabIndex={-1} ref={heading}>
              {step.type === 'preview' ? titles[step.operation.type] : '确认发送给小派'}
            </h3>
            {step.type === 'preview' && <JobScope cut={step.target.view.cut} of={step.operation} />}
            {step.type === 'preview' ? <Preview view={view} proposal={step} blocked={!!invalid} /> : <ConsentDetails consent={step} />}
            {step.type === 'preview' && step.updated && !invalid && <p role="status">{step.updated}</p>}
            {invalid && <p role="alert">{invalid}</p>}
            <div className="create-actions">
              <button type="button" onClick={back}>
                返回
              </button>
              {action && (
                <button type="button" className="primary" disabled={!!invalid} onClick={() => asked && void run(asked)}>
                  {action}
                </button>
              )}
            </div>
          </section>
        )}
        <fieldset
          className="create-fields"
          hidden={here && !!step}
          disabled={busy}
          onClickCapture={(event) => {
            trigger.current = (event.target as Element).closest('button')
          }}
        >
          {local && <p>{local}</p>}
          <ToolForms tool={tool}>
            {(name) => {
              const Tool = forms[name]
              return <Tool {...props} />
            }}
          </ToolForms>
          {usesMedia && own && !local && blocked && !finishModel(store.state) && (
            <button type="button" onClick={() => jump(store, placeAt('agent'))}>
              去设置小派模型
            </button>
          )}
        </fieldset>
      </div>
    </>
  )
}
