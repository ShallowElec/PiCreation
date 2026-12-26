/**
 * 活动: what agents and people did in the open project and to the person's own settings, a list of tasks by day and,
 * beside it, the chosen one step by step. The kernel records it (its activity.ts); nothing here changes or deletes it.
 */
import type { ActivityChange, ActivityView } from '@picreation/kernel/shared/activity'
import { useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type Ref } from 'react'
import * as act from '../actions'
import { stopCounts } from '../agent/AtWork'
import { CreationFacts } from '../agent/Creation'
import { agentHue } from '../agent/marks'
import { costsText } from '../agent/receiptText'
import { Choice } from '../canvas/controls'
import { timeLeft } from '../chrome/settings/primitives'
import * as icon from '../icons'
import { jump, placeAt } from '../places/places'
import { drafterOf, holds, useStore, type Store } from '../store'
import { Chip, Empty, Stat, Status, StatusDot } from '../ui/labels'
import { Changed } from './Changed'
import { failuresOf, linesOf, requestWord } from './outcome'
import { Lines, Pictures, targetOf, UndoAll, UndoSetting, useNames } from './Lines'
import {
  costOf,
  endOf,
  isAgent,
  isYours,
  modelCostOf,
  startedRuns,
  stepOf,
  stepsOf,
  tasksOf,
  undoIdOf,
  wasUndone,
  type Step,
  type Task,
} from './tasks'
import { useActivity, useWhole } from './useActivity'
import { changeText, clock, dayOf, entryTitle, outcomeOf, saidText, taskCostText, titleOf, type Names } from './words'

const FILTERS = [
  { value: 'all', label: '全部' },
  { value: 'me', label: '你' },
  { value: 'agent', label: 'Agent' },
]

/** Who did `e`, as the person at the page `account` calls them. */
const whoOf = (e: ActivityView, account: string): string =>
  isAgent(e) ? (e.name ?? 'Agent') : isYours(e, account) ? '你' : (e.name ?? (e.actor.startsWith('plugin') ? '插件' : '其他成员'))

export function Activity({ store }: { store: Store }) {
  const read = useActivity(store)
  const { entries, project, own, turns, unsaved, again, older } = read
  const account = useStore(store, drafterOf)
  const requests = useStore(store, (s) => s.openRequests)
  const undoRev = useStore(store, (s) => (holds(s, 'edit') ? s.history.undoRev : undefined))
  const names = useNames(store)
  const [filter, setFilter] = useState('all')
  // The task a link led to, by one of its entries, until another is chosen.
  const place = useStore(store, (s) => s.place)
  const [led, setLed] = useState(place)
  const [chosen, setChosen] = useState(place.entry)
  // One followed while the page shows, too, also where it leads there a second time.
  if (led !== place) {
    setLed(place)
    if (place.entry !== undefined) {
      setChosen(place.entry)
      setFilter('all')
    }
  }
  const rows = useRef(new Map<string, HTMLButtonElement>())
  const tasks = useMemo(() => tasksOf(entries ?? []), [entries])
  const failures = useMemo(
    () => new Map(tasks.map((t) => [t.id, t.entries[0] && isAgent(t.entries[0]) ? failuresOf(t, linesOf(t, project)) : 0])),
    [tasks, project],
  )
  const isShown = ({ entries: [first] }: Task) =>
    !!first && (filter === 'all' || (filter === 'agent' ? isAgent(first) : isYours(first, account)))
  const shown = tasks.filter(isShown)
  const task = shown.find((t) => t.entries.some(({ id }) => id === chosen)) ?? shown[0]
  // What an agent's task came to is worked out from all of it.
  useWhole(read, task?.entries[0] && isAgent(task.entries[0]) ? task : undefined)

  if (!entries) return null
  if (!entries.length && !older && !again) return <NothingYet store={store} />

  const step = task && stepOf(task, project)
  // The arrow keys go from task to task, and each shows as it is reached.
  const walk = (e: KeyboardEvent) => {
    const at = shown.findIndex((t) => t.id === task?.id)
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: shown.length - 1 }[e.key]
    const next = to === undefined ? undefined : shown[to]
    if (!next) return
    e.preventDefault()
    setChosen(next.id)
    rows.current.get(next.id)?.focus()
  }
  return (
    <div className="activity">
      {(again || unsaved) && (
        <p className="activity-notice" role="status">
          <StatusDot tone="warn" />
          {again ? '有些活动没有读到' : '有些记录没有保存'}
          {again && (
            <button type="button" className="btn small" onClick={again}>
              重试
            </button>
          )}
        </p>
      )}
      <div className="activity-list">
        <Choice label="显示谁的活动" value={filter} options={FILTERS} onChange={setFilter} />
        <div role="group" aria-label="任务" onKeyDown={walk}>
          {shown.map((t, i) => {
            const day = dayOf(t.entries[0]!.at)
            const before = shown[i - 1]
            return (
              <div key={t.id} className="activity-item">
                {(!before || dayOf(before.entries[0]!.at) !== day) && <h2>{day}</h2>}
                <TaskRow
                  task={t}
                  title={titleOf(t, names)}
                  who={whoOf(t.entries[0]!, account)}
                  cost={costsText(costOf(t.entries, turns), false)}
                  failures={failures.get(t.id) ?? 0}
                  current={t === task}
                  onClick={() => setChosen(t.id)}
                  ref={(row) => {
                    if (row) rows.current.set(t.id, row)
                    return () => void rows.current.delete(t.id)
                  }}
                />
              </div>
            )
          })}
        </div>
        {!shown.length && !again && <p className="settings-text">没有符合的活动</p>}
        {older && (
          <button type="button" className="btn small" onClick={older}>
            更早的活动
          </button>
        )}
      </div>
      {task && (
        <TaskPanel
          key={task.id}
          store={store}
          task={task}
          names={names}
          who={whoOf(task.entries[0]!, account)}
          cost={taskCostText(task, read, requests)}
          model={costsText(modelCostOf(task.entries, turns), false)}
          account={account}
          own={own}
          project={project}
          undo={step !== undefined && step === undoRev ? () => void act.undoStep(store, step) : undefined}
        />
      )}
    </div>
  )
}

function NothingYet({ store }: { store: Store }) {
  const may = useStore(store, (s) => holds(s, s.server ? 'own' : 'admin'))
  return (
    <Empty title="还没有活动" text="你和 Agent 做的每一步都会记在这里。">
      {may && (
        <button type="button" className="btn primary" onClick={() => jump(store, placeAt('external-agents'))}>
          接入 Agent
        </button>
      )}
    </Empty>
  )
}

/** Who did it as a mark of their own: agents in the colour the bar has them in, people in the page's light. */
const Who = ({ of, name }: { of: ActivityView; name: string }) => (
  <span className="activity-who">
    <span
      className={`activity-mark${isAgent(of) ? ' agent' : ''}`}
      style={{ '--agent': agentHue(of) } as CSSProperties}
      aria-hidden="true"
    />
    {name}
  </span>
)

/** Who agreed to `entry`, or what let it through unasked. */
const agreedBy = ({ agreed, within, account, name }: ActivityView, mine: string): string | undefined =>
  agreed ? (account === undefined || account === mine ? '你' : (name ?? '其他成员')) : within && '额度内，未询问'

function TaskRow(o: {
  task: Task
  title: string
  who: string
  cost: string
  /** How much of an agent's task failed. */
  failures: number
  current: boolean
  onClick(): void
  ref: Ref<HTMLButtonElement>
}) {
  const { entries } = o.task
  const last = entries.at(-1)!
  const running = entries.some((e) => e.outcome === 'running')
  const bad = outcomeOf(entries.findLast((e) => e.kind === 'end') ?? last)
  return (
    <button ref={o.ref} type="button" className="activity-task" aria-current={o.current} tabIndex={o.current ? 0 : -1} onClick={o.onClick}>
      <span className="activity-task-name">
        <strong>{o.title}</strong>
        <Who of={last} name={o.who} />
      </span>
      {running ? (
        <Status tone="info">进行中</Status>
      ) : wasUndone(o.task) ? (
        <Chip>已撤销</Chip>
      ) : bad ? (
        <Status tone={bad.tone}>{bad.word}</Status>
      ) : o.failures ? (
        <Status tone="warn">失败 {o.failures}</Status>
      ) : entries.every((e) => e.kind === 'setting') ? (
        <Chip>设置</Chip>
      ) : null}
      {o.cost && <span className="activity-cost">{o.cost}</span>}
      <time>{clock(entries[0]!.at)}</time>
    </button>
  )
}

function TaskPanel(o: {
  store: Store
  task: Task
  names: Names
  who: string
  cost: string
  /** What of that its model calls cost. */
  model: string
  account: string
  own: ReadonlySet<ActivityView>
  /** The project's entries, which say what was undone since. */
  project: readonly ActivityView[]
  undo: (() => void) | undefined
}) {
  const { entries } = o.task
  const ran = startedRuns(entries)
  const [first, last] = [entries[0]!, entries.at(-1)!]
  const agent = isAgent(first)
  const creation = entries.findLast((e) => e.kind === 'end')?.creation
  const waited = entries.reduce((sum, e) => sum + (e.waited ?? 0), 0)
  const took = Math.max(...entries.map(endOf)) - first.at - waited
  const agreed = entries.find((e) => e.agreed) ?? entries.find((e) => e.within)
  // A person's own step is as its row says it, and goes back whole.
  const lines = agent ? linesOf(o.task, o.project) : []
  const task = undoIdOf(o.task)
  return (
    <section className="activity-panel" aria-label="任务详情">
      <header>
        <Who of={first} name={o.who} />
        <h2>{titleOf(o.task, o.names)}</h2>
        {task !== undefined && <UndoAll store={o.store} task={task} lines={lines} own={o.own} project={o.project} />}
        {task === undefined && o.undo && (
          <button type="button" className="btn small" onClick={o.undo}>
            <icon.Undo />
            撤销
          </button>
        )}
      </header>
      <div className="activity-facts">
        <Stat label="开始">{clock(first.at)}</Stat>
        {agent && last.outcome !== 'running' && took >= 1000 && <Stat label="用时">{timeLeft(took / 1000)}</Stat>}
        {waited >= 1000 && <Stat label="等你">{timeLeft(waited / 1000)}</Stat>}
        {o.cost && <Stat label={agent ? '本轮花费' : '花费'}>{o.cost}</Stat>}
        {o.model && <Stat label="其中模型费用">{o.model}</Stat>}
        {agreed && <Stat label="谁同意的">{agreedBy(agreed, o.account)}</Stat>}
      </div>
      {creation && <CreationFacts progress={creation} historical />}
      <Lines store={o.store} task={task} lines={lines} names={o.names} own={o.own} />
      <ol className="activity-steps">
        {stepsOf(entries).map((step) => (
          <StepRow
            key={step.entry.id}
            store={o.store}
            step={step}
            names={o.names}
            account={o.account}
            counted={ran.has(step.entry.id)}
            // Of an agent's task the lines have it.
            mine={!agent && o.own.has(step.entry)}
          />
        ))}
      </ol>
    </section>
  )
}

function StepRow(o: {
  store: Store
  step: Step
  names: Names
  account: string
  /** Whether its cost is said by its runs. */
  counted: boolean
  /** Whether it is of the person's own record. */
  mine: boolean
}) {
  const { store, step, names, counted, mine } = o
  const { entry, looks } = step
  const [open, setOpen] = useState(false)
  const nodes = useStore(store, (s) => s.doc.nodes)
  const bad = outcomeOf(entry)
  const target = looks ? undefined : targetOf(entry, nodes)
  const pictures = (entry.changes ?? []).filter(({ before, after }) => [before, after].some((v) => v && 'asset' in v))
  const worded = (entry.changes ?? []).filter((c) => !pictures.includes(c))
  const title = looks ? `看了 ${looks} 处` : entryTitle(entry, names)
  const request = requestWord(entry)
  // The badge already says what became of a request or how a task was stopped.
  const reason = request || (entry.kind === 'end' && entry.outcome === 'declined') ? undefined : entry.reason
  const line =
    reason ??
    (entry.stopped ? stopCounts(entry.stopped) : undefined) ??
    (worded[0] && worded[0].field !== 'card' ? changeText(worded[0], names) : undefined)
  const more =
    !looks &&
    (worded.length > 1 ||
      entry.args !== undefined ||
      !!agreedBy(entry, o.account) ||
      entry.detail !== undefined ||
      entry.more !== undefined)
  const what: ReactNode = (
    <>
      <strong>
        {request && request !== '待你操作' && '申请'}
        {title}
      </strong>
      {line && <span className="activity-line">{line}</span>}
      {entry.said && <span className="activity-line">{saidText(entry)}</span>}
    </>
  )
  return (
    <li className="activity-step">
      <time>{clock(entry.at)}</time>
      <span className={`activity-dot${bad ? ` ${bad.tone}` : isAgent(entry) ? ' agent' : ''}`} aria-hidden="true" />
      {typeof target === 'function' ? (
        <button type="button" className="activity-what" onClick={() => target(store)}>
          {what}
        </button>
      ) : (
        <span className="activity-what">{what}</span>
      )}
      <span className="activity-side">
        {bad && <Status tone={bad.tone}>{bad.word}</Status>}
        {entry.undone && <Chip>已撤销</Chip>}
        {target === 'gone' && <Chip>已删除</Chip>}
        {pictures[0] && <Pictures change={pictures[0]} more={pictures.length - 1} />}
        {!counted && entry.cost && <span className="activity-cost">{costsText(entry.cost, false)}</span>}
        {mine && entry.kind === 'setting' && entry.changes?.[0] && <UndoSetting store={store} change={entry.changes[0]} names={names} />}
        {more && (
          <button type="button" className="link" aria-expanded={open} onClick={() => setOpen(!open)}>
            详情
          </button>
        )}
      </span>
      {open && <Details entry={entry} changes={worded} names={names} agreed={agreedBy(entry, o.account)} />}
    </li>
  )
}

/** `entry` in words, what it was asked for as the agent wrote it behind one more press. */
function Details({
  entry,
  changes,
  names,
  agreed,
}: {
  entry: ActivityView
  changes: ActivityChange[]
  names: Names
  agreed: string | undefined
}) {
  const [raw, setRaw] = useState(false)
  const { targets = [], args, detail, more, tool } = entry
  return (
    <div className="activity-details">
      {targets.length > 0 && <Stat label="对象">{targets.map(({ name }) => (name ? `「${name}」` : '未命名')).join('')}</Stat>}
      {agreed && <Stat label="谁同意的">{agreed}</Stat>}
      <Changed changes={changes} names={names} />
      {more !== undefined && <p>另有 {more} 处改动没有列出</p>}
      {detail !== undefined && <code>{detail}</code>}
      {args !== undefined && (
        <button type="button" className="link" aria-expanded={raw} onClick={() => setRaw(!raw)}>
          原始数据
        </button>
      )}
      {raw && (
        <code>
          {tool} {JSON.stringify(args, null, 2)}
        </code>
      )}
    </div>
  )
}
