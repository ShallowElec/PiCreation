/**
 * 活动: what agents and people did in the open project and to the person's own settings, a list of tasks by day and,
 * beside it, the chosen one step by step. The kernel records it (its activity.ts); nothing here changes or deletes it.
 */
import { filmPlace } from '@picreation/kernel/shared/film'
import type { ActivityChange, ActivityValue, ActivityView } from '@picreation/kernel/shared/activity'
import { thumbUrl } from '@picreation/kernel/shared/api'
import { useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from 'react'
import * as act from '../actions'
import { stopCounts } from '../agent/AtWork'
import { costsText } from '../agent/receiptText'
import { Choice } from '../canvas/controls'
import { timeLeft } from '../chrome/settings/primitives'
import * as icon from '../icons'
import { goTo } from '../pages'
import { CANVAS, jump, placeAt } from '../places/places'
import { holds, useStore, type State, type Store } from '../store'
import { Chip, Empty, Stat, Status, StatusDot } from '../ui/labels'
import { costOf, endOf, isAgent, startedRuns, stepOf, stepsOf, tasksOf, wasUndone, type Step, type Task } from './tasks'
import { changedSince, settingNow, undoableSetting, undoSetting } from './undoSetting'
import { useActivity } from './useActivity'
import { changeText, clock, dayOf, entryTitle, OUTCOMES, settingPlace, valueText } from './words'

const FILTERS = [
  { value: 'all', label: '全部' },
  { value: 'me', label: '你' },
  { value: 'agent', label: 'Agent' },
]

const isMine = (e: ActivityView, account: string | undefined) =>
  !isAgent(e) && !e.actor.startsWith('plugin') && (e.account === undefined || e.account === account)

/** Who did `e`, as the person at the page `account` calls them. */
const whoOf = (e: ActivityView, account: string | undefined): string =>
  isAgent(e) ? (e.name ?? 'Agent') : isMine(e, account) ? '你' : (e.name ?? (e.actor.startsWith('plugin') ? '插件' : '其他成员'))

export function Activity({ store }: { store: Store }) {
  const { entries, project, own, turns, unsaved, again, older } = useActivity(store)
  const account = useStore(store, (s) => s.principal.account)
  const undoRev = useStore(store, (s) => (holds(s, 'edit') ? s.history.undoRev : undefined))
  const names = useNames(store)
  const [filter, setFilter] = useState('all')
  const [chosen, setChosen] = useState<string>()
  const rows = useRef(new Map<string, HTMLButtonElement>())
  const tasks = useMemo(() => tasksOf(entries ?? []), [entries])

  if (!entries) return null
  if (!entries.length && !older && !again) return <NothingYet store={store} />

  const shown = tasks.filter(
    ({ entries: [first] }) => first && (filter === 'all' || (filter === 'agent' ? isAgent(first) : isMine(first, account))),
  )
  const task = shown.find((t) => t.id === chosen) ?? shown[0]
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
          cost={costsText(costOf(task.entries, turns), false)}
          account={account}
          own={own}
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

type Names = Pick<State, 'backend' | 'models' | 'contributions'>

function useNames(store: Store): Names {
  const backend = useStore(store, (s) => s.backend)
  const models = useStore(store, (s) => s.models)
  const contributions = useStore(store, (s) => s.contributions)
  return { backend, models, contributions }
}

/** What a task is called: as its agent named it, else after the first thing it changed, else the first it did. */
function titleOf({ entries }: Task, names: Names): string {
  const named = entries.find((e) => e.task)?.task
  if (named) return named
  const first = entries.find((e) => e.changes?.length && e.outcome === 'done') ?? entries.find((e) => e.effect !== 'read')
  return first ? entryTitle(first, names) : `看了 ${entries.length} 处`
}

/** Who did it as a mark of their own: agents in the accent, people in the page's light. */
const Who = ({ agent, name }: { agent: boolean; name: string }) => (
  <span className="activity-who">
    <span className={`activity-mark${agent ? ' agent' : ''}`} aria-hidden="true" />
    {name}
  </span>
)

function TaskRow(o: {
  task: Task
  title: string
  who: string
  cost: string
  current: boolean
  onClick(): void
  ref: Ref<HTMLButtonElement>
}) {
  const { entries } = o.task
  const last = entries.at(-1)!
  const running = entries.some((e) => e.outcome === 'running')
  const bad = OUTCOMES[last.outcome]
  return (
    <button ref={o.ref} type="button" className="activity-task" aria-current={o.current} tabIndex={o.current ? 0 : -1} onClick={o.onClick}>
      <span className="activity-task-name">
        <strong>{o.title}</strong>
        <Who agent={isAgent(last)} name={o.who} />
      </span>
      {running ? (
        <Status tone="info">进行中</Status>
      ) : wasUndone(o.task) ? (
        <Chip>已撤销</Chip>
      ) : bad ? (
        <Status tone={bad.tone}>{bad.word}</Status>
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
  account: string | undefined
  own: ReadonlySet<ActivityView>
  undo: (() => void) | undefined
}) {
  const { entries } = o.task
  const ran = startedRuns(entries)
  const [first, last] = [entries[0]!, entries.at(-1)!]
  const agent = isAgent(first)
  const waited = entries.reduce((sum, e) => sum + (e.waited ?? 0), 0)
  const took = Math.max(...entries.map(endOf)) - first.at - waited
  const agreed = entries.find((e) => e.agreed)
  return (
    <section className="activity-panel" aria-label="任务详情">
      <header>
        <Who agent={agent} name={o.who} />
        <h2>{titleOf(o.task, o.names)}</h2>
        {o.undo && (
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
        {o.cost && <Stat label="花费">{o.cost}</Stat>}
        {agreed && (
          <Stat label="谁同意的">{agreed.account === undefined || agreed.account === o.account ? '你' : (agreed.name ?? '其他成员')}</Stat>
        )}
      </div>
      <ol className="activity-steps">
        {stepsOf(entries).map((step) => (
          <StepRow
            key={step.entry.id}
            store={o.store}
            step={step}
            names={o.names}
            counted={ran.has(step.entry.id)}
            mine={o.own.has(step.entry)}
          />
        ))}
      </ol>
    </section>
  )
}

/** Where a click on `entry` goes, or that it is gone. */
function targetOf(entry: ActivityView, nodes: State['doc']['nodes']): 'gone' | ((store: Store) => void) | undefined {
  if (entry.kind === 'setting') {
    const at = settingPlace(entry.changes?.[0]?.field ?? '')
    return at && ((store) => jump(store, at))
  }
  const ids = (entry.targets ?? []).map(({ id }) => id)
  if (!ids.length) return undefined
  const card = ids.find((id) => nodes[id])
  if (card === undefined) return 'gone'
  const film = filmPlace(card)
  const shot = film?.type === 'shot' && 'item' in film ? card.slice(card.lastIndexOf('/') + 1) : undefined
  return (store) => {
    store.set({ place: CANVAS })
    if (shot !== undefined) goTo(store, { workspace: 'board', shot })
    else if (film) goTo(store, { workspace: film.type === 'cut' || film.type === 'export' ? 'edit' : 'script' })
    else goTo(store, { card, cards: [card] })
  }
}

function StepRow(o: {
  store: Store
  step: Step
  names: Names
  /** Whether its cost is said by its runs. */
  counted: boolean
  /** Whether it is of the person's own record. */
  mine: boolean
}) {
  const { store, step, names, counted, mine } = o
  const { entry, looks } = step
  const [open, setOpen] = useState(false)
  const nodes = useStore(store, (s) => s.doc.nodes)
  const bad = OUTCOMES[entry.outcome]
  const target = looks ? undefined : targetOf(entry, nodes)
  const pictures = (entry.changes ?? []).filter(({ before, after }) => [before, after].some((v) => v && 'asset' in v))
  const worded = (entry.changes ?? []).filter((c) => !pictures.includes(c))
  const title = looks ? `看了 ${looks} 处` : entryTitle(entry, names)
  // A failure's reason comes before what was changed all the same.
  const line =
    entry.reason ??
    (entry.stopped ? stopCounts(entry.stopped) : undefined) ??
    (worded[0] && worded[0].field !== 'card' ? changeText(worded[0], names) : undefined)
  const more = !looks && (worded.length > 1 || entry.args !== undefined || entry.detail !== undefined || entry.more !== undefined)
  const what: ReactNode = (
    <>
      <strong>{title}</strong>
      {line && <span className="activity-line">{line}</span>}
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
      {open && <Details entry={entry} changes={worded} names={names} />}
    </li>
  )
}

function Details({ entry, changes, names }: { entry: ActivityView; changes: ActivityChange[]; names: Names }) {
  return (
    <div className="activity-details">
      {changes.map((c, i) => (
        <p key={i}>{changeText(c, names)}</p>
      ))}
      {entry.more !== undefined && <p>另有 {entry.more} 处改动没有列出</p>}
      {entry.detail !== undefined && <code>{entry.detail}</code>}
      {entry.args !== undefined && (
        <code>
          {entry.tool} {JSON.stringify(entry.args, null, 2)}
        </code>
      )}
    </div>
  )
}

function Pictures({ change: { before, after }, more }: { change: ActivityChange; more: number }) {
  return (
    <span className="activity-pictures">
      {before && <Picture value={before} label="之前" />}
      {before && after && <span aria-hidden="true">→</span>}
      {after && <Picture value={after} label="之后" />}
      {more > 0 && <span className="activity-more">+{more}</span>}
    </span>
  )
}

/** A picture's thumbnail; an empty frame once its file is gone from the project. */
function Picture({ value, label }: { value: ActivityValue; label: string }) {
  const [gone, setGone] = useState(false)
  if (!('asset' in value) || gone) return <span className="activity-picture" role="img" aria-label={`${label}（图片已删除）`} />
  return <img className="activity-picture" src={thumbUrl(value.asset)} alt={label} loading="lazy" onError={() => setGone(true)} />
}

/** 撤销 of one setting: at once while it is as that change left it, else once the person has read what it is now. */
function UndoSetting({ store, change, names }: { store: Store; change: ActivityChange; names: Names }) {
  const can = useStore(store, (s) => undoableSetting(s, change))
  const since = useStore(store, (s) => changedSince(s, change))
  const now = useStore(store, (s) => settingNow(s, change.field))
  const [asking, setAsking] = useState(false)
  if (!can) return null
  const undo = () => {
    setAsking(false)
    undoSetting(store, change)
  }
  if (!asking)
    return (
      <button type="button" className="btn small" onClick={() => (since ? setAsking(true) : undo())}>
        <icon.Undo />
        撤销
      </button>
    )
  const is = valueText(change.field, now === undefined ? undefined : { value: now }, names)
  return (
    <span className="activity-ask" role="group" aria-label="之后又改过">
      {is === undefined ? '之后又改过' : `之后又改过，现在是「${is}」`}
      <button type="button" className="btn small" onClick={undo}>
        仍然撤销
      </button>
      <button type="button" className="btn small" onClick={() => setAsking(false)}>
        保留
      </button>
    </span>
  )
}
