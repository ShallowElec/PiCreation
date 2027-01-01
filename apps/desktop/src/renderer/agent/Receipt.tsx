/**
 * What an external agent's task came to, once it is over; 小派 tells it in its conversation (Talk.tsx). The bar says how it
 * ended in the agent's own place there (AtWork.tsx), and opens the sheet at the right: what the agent said it did, and what
 * the record says it did, line by line with the way there and back (activity/Lines.tsx). The sheet opens by itself only
 * where there is much to see and the person's hands are free (`isFree`).
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react'
import type { ActivityNews, ActivityView } from '@picreation/kernel/shared/activity'
import * as act from '../actions'
import { Lines, UndoAll, useNames } from '../activity/Lines'
import { countsOf, failuresOf, hasFailed, hasSettled, linesOf, runWord, type Line } from '../activity/outcome'
import { modelCostOf, tasksOf, undoIdOf, type Task } from '../activity/tasks'
import { useActivity, useWhole, type Read } from '../activity/useActivity'
import { clock, saidText, taskCostText, titleOf } from '../activity/words'
import { wants } from '../ask/agreeing'
import { visibleAsks } from '../ask/asks'
import { api, client } from '../bridge'
import { SettingsText } from '../chrome/settings/sections'
import { PageSheet } from '../chrome/PageSheet'
import * as icon from '../icons'
import { held } from '../modal'
import { jump } from '../places/places'
import { drafterOf, holds, useStore, type State, type Store } from '../store'
import { Stat, Status } from '../ui/labels'
import { CreationFacts } from './Creation'
import { pageTurn } from './follow'
import { agentHue } from './marks'
import { costsText } from './receiptText'
import { hasSheet, openQuestion, setResult, turnResult, type TaskResult } from './results'
import { Words } from './Words'
import './receipt.css'

/** How long how a task ended stays in the bar; that of one that failed stays until it was opened. */
export const MARK_MS = 60_000
/** How many lines are worth opening the sheet for, when there is neither a new picture nor a failure. */
const MANY = 3
/** How often, and how many times, the sheet that is to open looks whether the question the person just answered is gone. */
const LOOK_MS = 200
const LOOKS = 50

/** Hears of each task that ends here, and draws the sheet of the one that is open. */
export function Results({ store }: { store: Store }) {
  const results = useStore(store, (s) => s.results)
  const open = useStore(store, (s) => s.result)
  useEffect(
    () =>
      api.on('activity', ({ own, entry }: ActivityNews) => {
        if (own || entry?.kind !== 'end' || !entry.actor.startsWith('external:')) return
        const state = store.state
        if (state.paused || state.closed || state.signedOut || (entry.account !== undefined && entry.account !== drafterOf(state))) return
        // An undo has its entry told again.
        if (state.results.some(({ end }) => end.id === entry.id)) return
        store.set({ results: [...state.results, { end: entry, ...turnResult(entry) }] })
      }),
    [store],
  )
  // A press under way, such as a drag, is not to end over the sheet.
  const pressed = useRef(false)
  useEffect(() => {
    const down = () => void (pressed.current = true)
    const up = () => void (pressed.current = false)
    window.addEventListener('pointerdown', down, true)
    window.addEventListener('pointerup', up, true)
    window.addEventListener('pointercancel', up, true)
    return () => {
      window.removeEventListener('pointerdown', down, true)
      window.removeEventListener('pointerup', up, true)
      window.removeEventListener('pointercancel', up, true)
    }
  }, [])
  const shown = results.filter(({ end, gone }) => !gone || end.id === open)
  return shown.length > 0 && <Watch store={store} results={shown} open={open} pressed={pressed} />
}

/** Whether the sheet may open by itself: in the window the person is at, over the project, while they do nothing there. */
function isFree(state: State): boolean {
  const { focus, selected, workspace, focusShot, focusClip, filmPlays, exportDialog } = state
  // 分镜 and 剪辑 have the shot or clip chosen open at the right, where the sheet is.
  const chosen = workspace === 'canvas' ? selected.size > 0 : workspace !== 'script' && (!!focusShot || focusClip !== undefined)
  const inPicture = focus.depth || focus.edit || focus.review || focus.comparing
  // The conversation with 小派 has the same place, and what it does here comes first.
  if (state.agentLine || state.agentSending || pageTurn(state)) return false
  if (!document.hasFocus() || held() || state.question !== null || !hasSheet(state) || chosen || inPicture || filmPlays || exportDialog)
    return false
  const field = document.activeElement
  return !field?.matches('input, textarea, select, [contenteditable="true"]')
}

/** Whether what a task came to is worth showing unasked. One the person stopped is no news to them. */
const isWorthwhile = ({ outcome, creation }: ActivityView, lines: readonly Line[]): boolean =>
  !creation &&
  outcome !== 'declined' &&
  (outcome === 'failed' || lines.length >= MANY || lines.some((line) => line.made || hasFailed(line)))

/** Reads 活动 for `results`, while there are any. */
function Watch(o: { store: Store; results: readonly TaskResult[]; open: string | null; pressed: RefObject<boolean> }) {
  const read = useActivity(o.store)
  return o.results.map((result) => (
    <Ended key={result.end.id} store={o.store} result={result} read={read} open={result.end.id === o.open} pressed={o.pressed} />
  ))
}

/** A returned turn does not settle its jobs. Show the jobs until they can speak for themselves. */
function standing(end: ActivityView, task: Task | undefined, lines: readonly Line[], settled: boolean): Pick<TaskResult, 'word' | 'tone'> {
  if (!settled) {
    const running = lines.filter(({ run }) => run?.outcome === 'running')
    const progress = running.some((line) => line.outside) ? '进行中' : '正在生成'
    return { word: running.length ? `${progress} ${running.length}` : '后台进行中', tone: 'info' }
  }
  if (task && !end.creation?.checksOnly && (end.outcome === 'done' || end.outcome === 'unanswered')) {
    const failures = failuresOf(task, lines)
    if (failures) return { word: `失败 ${failures}`, tone: 'danger' }
    for (const word of ['待你操作', '已取消', '已暂停', '没有做完']) {
      const count = lines.reduce((n, line) => n + Number(runWord(line) === word), 0)
      if (count) return { word: `${word} ${count}`, tone: word === '已取消' ? 'neutral' : 'warn' }
    }
  }
  return turnResult(end)
}

/** Has the bar say how the task of `result` stands, opens its sheet when it may by itself, and draws it while it is open. */
function Ended({
  store,
  result,
  read,
  open,
  pressed,
}: {
  store: Store
  result: TaskResult
  read: Read
  open: boolean
  pressed: RefObject<boolean>
}) {
  const { end, offered, seen, until } = result
  const { id } = end
  const task = useMemo(() => tasksOf(read.entries ?? []).find(({ entries }) => entries.some((e) => e.id === id)), [read.entries, id])
  const isWhole = useWhole(read, task)
  const lines = useMemo(() => (task ? linesOf(task, read.project) : []), [task, read.project])
  // An agent can finish before the pictures or background jobs it started.
  const settled = !task || hasSettled(task.entries)
  const { word, tone } = standing(end, task, lines, settled)
  useEffect(() => setResult(store, id, { word, tone, background: !settled }), [store, id, word, tone, settled])

  const ready = !offered && !!task && isWhole && settled
  const worthwhile = isWorthwhile(end, lines)
  useEffect(() => {
    if (!ready) return
    let looks = 0
    const offer = () => {
      const asked = held() || visibleAsks(store.state.asks, client).length > 0
      if (worthwhile && asked && ++looks < LOOKS) return
      clearInterval(looking)
      const opens = worthwhile && store.state.result === null && !pressed.current && isFree(store.state)
      setResult(store, id, { offered: true })
      if (opens) store.set({ result: id })
    }
    const looking = setInterval(offer, LOOK_MS)
    offer()
    return () => clearInterval(looking)
  }, [store, id, ready, worthwhile, pressed])

  const onPage = useStore(store, hasSheet)
  const isRead = open && onPage && settled
  useEffect(() => {
    if (isRead) setResult(store, id, { seen: true, until: undefined })
  }, [store, id, isRead])
  // One that failed stays until it was opened.
  const stays = isRead || !settled || (tone === 'danger' && !seen)
  useEffect(() => {
    if (stays) return
    if (until === undefined) return setResult(store, id, { until: Date.now() + MARK_MS })
    const timer = setTimeout(() => setResult(store, id, { gone: true }), Math.max(0, until - Date.now()))
    return () => clearTimeout(timer)
  }, [store, id, stays, until])
  if (!open || !onPage) return null
  return <Sheet {...{ store, result: { ...result, word }, task, lines, read }} />
}

function Sheet({
  store,
  result: { end, word },
  task,
  lines,
  read,
}: {
  store: Store
  result: TaskResult
  task: Task | undefined
  lines: readonly Line[]
  read: Read
}) {
  const undoId = task && undoIdOf(task)
  const close = () => store.set({ result: null })
  return (
    <PageSheet
      label="任务结果"
      name={
        <span className="page-sheet-name">
          <Who name={end.name ?? 'Agent'} hue={agentHue(end)} />
          <time>
            {clock(end.at)} {word}
          </time>
        </span>
      }
      close={close}
      foot={undoId !== undefined && <UndoAll store={store} task={undoId} lines={lines} own={read.own} project={read.project} />}
      action={
        <button
          type="button"
          className="btn"
          onClick={() => {
            close()
            jump(store, { place: 'activity', entry: end.id })
          }}
        >
          <icon.Activity />
          每一步
        </button>
      }
    >
      <Result {...{ store, end, task, lines, read }} />
    </PageSheet>
  )
}

export const Who = ({ name, hue }: { name: string; hue: string | undefined }) => (
  <span className="agent-who" style={{ '--agent': hue } as CSSProperties}>
    <i />
    <span>{name}</span>
  </span>
)

/** The figures of a task: how many of what it did came to be done, and what it cost. */
export function TaskFacts({
  store,
  end,
  task,
  lines,
  read,
}: {
  store: Store
  end: ActivityView | undefined
  task: Task
  lines: readonly Line[]
  read: Read
}) {
  const requests = useStore(store, (s) => s.openRequests)
  const counts = countsOf(task, lines)
  const cost = taskCostText(task, read, requests)
  const model = modelCostOf(task.entries, read.turns)
  const charged = read.project.reduce((sum, { turn, stopped }) => sum + (turn === end?.turn && stopped ? stopped.charged : 0), 0)
  if (!counts.length && !cost && !charged) return null
  return (
    <div className="task-facts">
      {counts.map(([label, count]) => (
        <Stat key={label} label={label === '完成' ? '操作完成' : label}>
          {count} 项
        </Stat>
      ))}
      {(cost.length > 0 || charged > 0) && (
        <Stat label="本轮花费" mono>
          {cost}
          {/* What a stop called off too late, of which no picture came. */}
          {charged > 0 && (
            <>
              {' '}
              <Status tone="warn">{charged} 个已计费</Status>
            </>
          )}
        </Stat>
      )}
      {model.length > 0 && (
        <Stat label="其中模型费用" mono>
          {costsText(model, false)}
        </Stat>
      )}
    </div>
  )
}

/** Some of 活动 could not be read, or it still is. */
export const Reading = ({ read }: { read: Read }) =>
  read.again ? (
    <p>
      有些活动没有读到
      <button type="button" className="btn small" onClick={read.again}>
        重试
      </button>
    </p>
  ) : (
    <p role="status">正在读取…</p>
  )

function Result({
  store,
  end,
  task,
  lines,
  read,
}: {
  store: Store
  end: ActivityView
  task: Task | undefined
  lines: readonly Line[]
  read: Read
}) {
  const names = useNames(store)
  if (!task) return <Reading read={read} />
  return (
    <>
      <h3>{titleOf(task, names)}</h3>
      <TaskFacts {...{ store, end, task, lines, read }} />
      {end.creation && <CreationFacts progress={end.creation} historical />}
      {end.outcome === 'failed' && end.reason && (
        <p className="task-reason">
          {/* It names where it is mended, such as 「设置 › 小派」 for a key refused, which leads there. */}
          <SettingsText store={store} text={end.reason} />
        </p>
      )}
      {end.detail && <code className="task-detail">{end.detail}</code>}
      <Waiting store={store} end={end} />
      <WaysOn store={store} end={end} />
      {lines.length ? (
        <Lines store={store} task={undoIdOf(task)} lines={lines} names={names} own={read.own} />
      ) : (
        <p className="task-none">没有改动</p>
      )}
    </>
  )
}

/** What the agent whose task ended still waits for the person to decide, each with the way to it. */
function Waiting({ store, end }: { store: Store; end: ActivityView }) {
  const questions = useStore(store, (s) => s.questions)
  const account = useStore(store, drafterOf)
  const its = questions.filter((question) => question.actor === end.actor && question.account === account)
  if (!its.length) return null
  return (
    <section className="task-waiting">
      <h4>等你决定</h4>
      {its.map(({ id, lines, agent }) => (
        <button key={id} type="button" className="btn small" onClick={() => openQuestion(store, id)}>
          {wants(agent, lines)}
        </button>
      ))}
    </section>
  )
}

/** 继续 for an agent the person stopped, also once the bar has it no more, and what it said it did. */
function WaysOn({ store, end }: { store: Store; end: ActivityView }) {
  const [resumed, setResumed] = useState(false)
  const mayResume = useStore(store, (s) => {
    const agent = s.agents.find(({ actor }) => actor === end.actor)
    return end.outcome === 'declined' && holds(s, 'edit') && (!agent || (!!agent.stopped && !agent.locked))
  })
  return (
    <>
      {mayResume && !resumed && (
        <button
          type="button"
          className="btn small"
          onClick={() => {
            setResumed(true)
            void api.resumeAgent(end.actor).catch(act.failed)
          }}
        >
          继续
        </button>
      )}
      {end.said && (
        <div>
          {saidText({ ...(end.name && { name: end.name }), said: '' })}
          <Words text={end.said} />
        </div>
      )}
    </>
  )
}
