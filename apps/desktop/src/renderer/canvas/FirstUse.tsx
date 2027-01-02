/**
 * What a tool still needs on this machine the first time it is used: the model that does its task and, before any other
 * such tool has brought it, the Python environment that model runs on. A line names how much that downloads, one press
 * fetches all of it, and how far that has got shows in the same place; it is gone once the tool works. Where nothing
 * can be fetched it says why no engine here does the task. In a step's panel the page's bright button is that press
 * (EditPanel.tsx); a tool with no button of its own has a card with one, which names a platform that would do it too.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { capabilityVerb } from '@picreation/kernel/shared/api'
import type { Worded } from '@picreation/kernel/shared/reason'
import { backendsFor, engineProblem, platformsFor, SMALL_TOOLS, taskSetup, type TaskSetup } from '@picreation/kernel/shared/standing'
import * as act from '../actions'
import { api } from '../bridge'
import { amount, bytes, timeLeft } from '../chrome/settings/primitives'
import { checkRoom, mayDownload, modelBytes, paceOf, toolProgress } from '../firstRun/downloads'
import { Close, IconButton } from '../icons'
import { Said } from '../said'
import { useStore, type State, type Store } from '../store'
import { Meter } from '../ui/meters'

/** What keeps this machine from a tool: what is to be fetched for it, else why no engine here does it (`needOf`). */
interface TaskNeed {
  setup?: TaskSetup
  why?: string
}

/**
 * What keeps this machine from `tasks`: what it lacks, on a page that may fetch it, as a server's member may not, else
 * for a small tool, which goes nowhere that costs by itself, why no engine here does it. Undefined where nothing does.
 */
function needOf(s: Pick<State, 'backend' | 'envs' | 'components'>, tasks: readonly string[], mayInstall: boolean): TaskNeed | undefined {
  const { backend } = s
  const setup = mayInstall ? taskSetup(tasks, backend, s.envs, s.components) : undefined
  if (setup) return { setup }
  const undone = backend.starting ? undefined : tasks.find((t) => SMALL_TOOLS.has(t) && !backendsFor(backend, t).length)
  if (undone === undefined) return undefined
  const engine = engineProblem(backend, undone, mayInstall)
  const free = platformsFor(backend, undone).length ? '免费' : ''
  return { why: engine ? `「${engine.name}」：${engine.problem}` : `没有能${capabilityVerb(undone)}的${free}引擎` }
}

/**
 * `needOf` as it changes; `tasks` stays the same array from one render to the next. While a backend starts nobody can
 * tell what lacks, so what was lacking before stays: another engine that starts takes no card away.
 */
export function useTaskNeed(store: Store, tasks: readonly string[]): TaskNeed | undefined {
  const mayInstall = useStore(store, mayDownload)
  const backend = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  const components = useStore(store, (s) => s.components)
  const need = useMemo(() => needOf({ backend, envs, components }, tasks, mayInstall), [backend, envs, components, tasks, mayInstall])
  const last = useRef({ tasks, need })
  if (!backend.starting || last.current.tasks !== tasks || !mayInstall) last.current = { tasks, need }
  return last.current.need
}

/**
 * The size of a setup as the card says it, to 5 MB: an environment's differs from one system to another, and its plugin
 * tells the largest.
 */
export const setupSize = (n: number): number => Math.max(1, Math.round(n / 5e6)) * 5e6

/** What a tool still needs here, as the place it stands in says it and has it fetched (`useFirstUse`). */
interface Lacking {
  /** Why no engine here does it, where nothing can be fetched; without it, there is something to. */
  why?: string
  /** What the download is for, and the word of its button. */
  title: string
  verb: string
  /** How much it would download, in bytes. */
  ask: number
  /** Some of it is on its way and none has failed. */
  working: boolean
  paused: boolean
  /** How far it is, while any of it comes. */
  bar?: { label: string; max: number; value: number; valueText: string | undefined } | undefined
  etaSeconds?: number | undefined
  problem?: Worded | undefined
  start(): void
  /** Stops what is on its way; not there with nothing to stop, nor for the moment after a press until all of it is. */
  stop?: (() => void) | undefined
  /** That moment. */
  pressed: boolean
}

/** What of a setup stopped, as the kernel told it last. */
const stopped = ({ envs, models }: TaskSetup) => [...envs, ...models.map((m) => m.item)].filter((part) => part.state === 'failed')

/**
 * What the tool that needs `tasks` still needs here, which one press fetches; undefined once an engine here does them.
 * Nothing stops with the place that shows it: a download goes on when that closes, and is as far as it has got when it
 * opens again. `tasks` as for `useTaskNeed`.
 */
export function useFirstUse(store: Store, tasks: readonly string[]): Lacking | undefined {
  const need = useTaskNeed(store, tasks)
  const setup = need?.setup
  const queue = useStore(store, (s) => (setup?.state === 'coming' && !setup.envs.length ? s.downloads : undefined))
  /**
   * The last press of 下载, until the kernel says how it goes: what was lacking then, and why the kernel refused, if it
   * did. One not refused counts as under way, as the kernel takes up one part after another, and tells of one while what
   * stopped before the press still reads as it did.
   */
  const [last, setPress] = useState<{ of: readonly string[]; at: TaskSetup; refused?: Worded }>()
  const press = last?.of === tasks ? last : undefined
  const isUntold =
    !!press &&
    (press.at === setup ||
      (setup?.state === 'missing' && press.at.state !== 'failed') ||
      (setup?.state === 'failed' && stopped(setup).every((part) => stopped(press.at).includes(part))))
  const pressed = isUntold && press.refused === undefined
  const working = pressed || setup?.state === 'coming'
  const paused = !working && !!setup?.models.some(({ item }) => item.paused)
  // How far it is stays in sight while any of it comes, though the rest failed.
  const bar = working || paused || (setup?.state === 'failed' && setup.moving)
  useEffect(() => {
    if (press && !isUntold) setPress(undefined)
  }, [isUntold, press])
  // What has come in full is lacking no more, as the environment while the model still comes; it stays in the whole, or
  // the figures would go back.
  const most = useRef({ of: tasks, whole: 0 })
  most.current = { of: tasks, whole: bar ? Math.max(most.current.of === tasks ? most.current.whole : 0, setup?.whole ?? 0) : 0 }
  if (!need) return undefined
  if (!setup) return { ...need, title: '', verb: '', ask: 0, working: false, paused: false, pressed: false, start: () => undefined }

  const start = () => {
    const attempt = { of: tasks, at: setup }
    setPress(attempt)
    const retry = setup.state === 'failed'
    const models = setup.models.filter(({ item }) => (retry ? item.state === 'failed' : item.state !== 'downloading' || item.paused))
    const envs = setup.envs.filter((e) => (retry ? e.state === 'failed' : e.state !== 'installing'))
    const fetch = async () => {
      if (retry) {
        const size = models.reduce((sum, { item }) => sum + (modelBytes(item) ?? 0), 0)
        if (size) await checkRoom(size)
      }
      // While another engine starts, taskSetup cannot pick a new offer. Recheck the particular parts the card named.
      const current = store.state
      const calls: Promise<unknown>[] = []
      if (mayDownload(current)) {
        for (const e of envs) {
          const now = current.envs.find((n) => n.plugin === e.plugin && n.id === e.id)
          if (now?.state === e.state) calls.push(api.envInstall(e.plugin, e.id))
        }
        for (const { backend, item } of models) {
          const now = current.backend.backends.find((b) => b.id === backend)?.library?.items.find((i) => i.id === item.id)
          if (now && now.state === item.state && now.paused === item.paused) calls.push(api.libraryCall('download', [item.id], backend))
        }
      }
      if (!calls.length) setPress((last) => (last === attempt ? undefined : last))
      else await Promise.all(calls)
    }
    void fetch().catch((error: unknown) => setPress((last) => (last === attempt ? { ...attempt, refused: act.wordsOf(error) } : last)))
  }
  const installing = setup.envs.filter((e) => e.state === 'installing')
  const downloading = setup.models.filter(({ item }) => item.state === 'downloading')
  const stoppable = installing.length + downloading.length > 0
  const stop = () => {
    for (const e of installing) void act.envs.cancel(e)
    for (const { backend, item } of downloading) void act.library.cancel(item.id, backend)
  }
  // All of it is here, and the engine has yet to take it up.
  const ready = !pressed && !setup.envs.length && !setup.models.length
  const { whole } = most.current
  const size = setupSize(whole)
  const come = whole && size * (1 - setup.left / whole)
  const problem: Worded | undefined =
    setup.state === 'failed' ? { message: setup.problem ?? '下载失败', ...(setup.detail && { detail: setup.detail }) } : undefined
  const [title, verb] = setup.update ? ['更新需下载', '更新'] : ['首次使用需下载', '下载']
  return {
    title,
    verb,
    ask: setup.ask,
    working,
    paused,
    bar: bar
      ? {
          label: ready ? '准备中' : paused ? '已暂停' : '下载中',
          max: size,
          value: whole ? come : size,
          valueText: whole && !ready ? amount(come, size) : undefined,
        }
      : undefined,
    etaSeconds:
      setup.state === 'coming' && !installing.length
        ? paceOf(downloading.map(({ item }) => toolProgress(item, queue?.downloads))).etaSeconds
        : undefined,
    problem: working ? undefined : (press?.refused ?? problem),
    start,
    // The kernel cannot stop a download it has not queued, which would then come all the same.
    stop: stoppable && !pressed ? stop : undefined,
    pressed,
  }
}

/** The word of the button that fetches what is `lacking`; `verb` is what it says at first. */
export const fetchWord = ({ problem, paused, verb }: Lacking, first = verb): string => (problem ? '重试' : paused ? '继续' : first)

/** What a press that fetches what is `lacking` does, as the tip of its button says it: how much it downloads, or why that failed. */
export const fetchTip = ({ title, ask, problem }: Lacking): string =>
  problem?.message ?? (ask ? `${title}约 ${bytes(setupSize(ask))}` : title)

/** What is `lacking` in words and, while it comes, how far that is, with `cross` beside it; then `children`. */
export function LackingLine({
  lacking: { why, title, ask, working, bar, problem, etaSeconds },
  name,
  cross,
  children,
}: {
  lacking: Lacking
  name?: string | undefined
  cross?: ReactNode
  children?: ReactNode
}) {
  return (
    <div className="first-use" role="group" aria-label={name ?? why ?? title}>
      {name && <strong>{name}</strong>}
      {why !== undefined && <span>{why}</span>}
      {problem && (
        <span className="bad" role="alert">
          {problem.message}
        </span>
      )}
      {bar && (
        <span className="first-use-bar">
          <Meter progress {...bar} />
          {cross}
        </span>
      )}
      {etaSeconds !== undefined && <span className="ui-digits">剩余约 {timeLeft(etaSeconds)}</span>}
      {!working && !bar && !problem && title && (
        <span>
          {title}
          {ask > 0 && (
            <>
              约<span className="ui-digits"> {bytes(setupSize(ask))}</span>
            </>
          )}
        </span>
      )}
      {children}
    </div>
  )
}

/**
 * The card for the tool that needs `tasks`, where it has no button of its own to fetch them with; nothing once an engine
 * here does them. `name` is the tool's; `onCancel` puts the tool down, where it can be. `elsewhere` is what could do it
 * instead for its price, a platform or a server's own engine, which `onUse` names for it.
 */
export function FirstUse({
  store,
  tasks,
  name,
  elsewhere,
  onCancel,
}: {
  store: Store
  tasks: readonly string[]
  name: string
  elsewhere?: { name: string; price: string; onUse(): void } | undefined
  onCancel?(): void
}) {
  const lacking = useFirstUse(store, tasks)
  if (!lacking) return null
  const { why, working, bar, problem, pressed, stop } = lacking
  // × stops what is on its way; with nothing to stop it puts the tool down, where that can be.
  const put = pressed ? undefined : (stop ?? onCancel)
  const cross = (put || pressed) && (
    <IconButton small label="取消" disabled={!put} onClick={() => put?.()}>
      <Close size={16} />
    </IconButton>
  )
  return (
    <LackingLine lacking={lacking} name={name} cross={cross}>
      {!working && (
        <>
          {why === undefined && (
            <button className="edit-action quiet" onClick={lacking.start}>
              {fetchWord(lacking)}
            </button>
          )}
          <Said text={problem?.detail} />
          {elsewhere && (
            <button className="link" onClick={elsewhere.onUse}>
              用 {elsewhere.name}
              <span className="quiet-inline">{elsewhere.price}</span>
            </button>
          )}
          {!bar && onCancel && cross}
        </>
      )}
    </LackingLine>
  )
}
