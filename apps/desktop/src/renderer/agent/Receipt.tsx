/**
 * What an agent's task came to, once it is over. For a minute a mark beside the agents at work (AtWork.tsx) has the agent's name and how it ended, and
 * opens the sheet at the right: what the agent said it did, what the record says it did, line by line with the way there
 * and back (activity/Lines.tsx), and where a turn of the built-in agent stopped or failed, the way on. The sheet opens by
 * itself only where there is much to see and the person's hands are free (`isFree`). Later 活动 has the same.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import type { ActivityNews, ActivityView } from '@picreation/kernel/shared/activity'
import * as act from '../actions'
import { Lines, UndoAll, useNames } from '../activity/Lines'
import { countsOf, hasFailed, hasSettled, linesOf, type Line } from '../activity/outcome'
import { costOf, isAgent, tasksOf, undoIdOf } from '../activity/tasks'
import { useActivity, useWhole } from '../activity/useActivity'
import { clock, saidText, titleOf } from '../activity/words'
import { api, client } from '../bridge'
import { PanelButton } from '../chrome/PanelButton'
import { SettingsText } from '../chrome/settings/sections'
import { SidePanel } from '../chrome/SidePanel'
import * as icon from '../icons'
import { held } from '../modal'
import { jump, placeAt } from '../places/places'
import { holds, useStore, type State, type Store } from '../store'
import { Stat } from '../ui/labels'
import { agentHue } from './marks'
import { costsText } from './receiptText'
import { repairEstimate, type Failing } from './repair'
import './receipt.css'

/** How long the mark of a task that is over stays in the bar; that of one that failed stays until it was opened. */
export const MARK_MS = 60_000
/** How many lines are worth opening the sheet for, when there is neither a new picture nor a failure. */
const MANY = 3

/** A task that is over, by its `end` in 活动, and the colour its agent had. */
interface Over {
  end: ActivityView
  hue: string | undefined
}

const WORDS = { done: '完成', declined: '已停止' } as const
const endWord = ({ outcome }: ActivityView): string => (outcome === 'done' || outcome === 'declined' ? WORDS[outcome] : '失败')

/** The marks of the tasks that ended while the page was open, drawn in `at`, and the sheet of the one that is open. */
export function Receipts({ store, at }: { store: Store; at: HTMLElement | null }) {
  const account = useStore(store, (s) => s.principal.account)
  const [over, setOver] = useState<readonly Over[]>([])
  const [open, setOpen] = useState<string>()
  // An agent is off the list once its task is over, so its colour is noted while it is at work.
  const hues = useRef(new Map<string, string | undefined>())
  useEffect(() => {
    const note = () => store.state.agents.forEach((agent) => hues.current.set(agent.id, agentHue(agent)))
    note()
    return store.subscribe(note)
  }, [store])
  useEffect(
    () =>
      api.on('activity', ({ own, entry }: ActivityNews) => {
        if (own || entry?.kind !== 'end' || !isAgent(entry) || (entry.account !== undefined && entry.account !== account)) return
        const hue = hues.current.get(entry.actor.startsWith('agent:') ? (entry.turn ?? '') : entry.actor)
        setOver((now) => (now.some(({ end }) => end.id === entry.id) ? now : [...now, { end: entry, hue }]))
      }),
    [account],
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
  // The bar has room for the newest alone, beside the one being read.
  const newest = over.at(-1)
  return over
    .filter((each) => each === newest || each.end.id === open)
    .map((each) => (
      <Ended
        key={each.end.id}
        store={store}
        over={each}
        at={at}
        open={each.end.id === open}
        setOpen={(on) => setOpen(on ? each.end.id : undefined)}
        offer={() => {
          if (open === undefined && !pressed.current && isFree(store.state)) setOpen(each.end.id)
        }}
        gone={() => setOver((now) => now.filter((other) => other !== each))}
      />
    ))
}

/** Whether the sheet may open by itself: in the window the person is at, over the project, while they do nothing there. */
function isFree({ place, home, focus, selected, workspace, focusShot, focusClip, filmPlays, exportDialog }: State): boolean {
  // 分镜 and 剪辑 have the shot or clip chosen open at the right, where the sheet is.
  const chosen = workspace === 'canvas' ? selected.size > 0 : workspace !== 'script' && (!!focusShot || focusClip !== undefined)
  const inPicture = focus.depth || focus.edit || focus.review || focus.comparing
  if (!document.hasFocus() || held() || home || place.place !== 'canvas' || chosen || inPicture || filmPlays || exportDialog) return false
  const field = document.activeElement
  if (!field?.matches('input, textarea, select, [contenteditable="true"]')) return true
  // The agent's own line keeps the keys once it has sent what was typed there.
  return field.matches('.agent-field') && (field as HTMLInputElement).value === ''
}

/** Whether what a task came to is worth showing unasked. One the person stopped is no news to them. */
const isWorthwhile = ({ outcome }: ActivityView, lines: readonly Line[]): boolean =>
  outcome !== 'declined' && (outcome !== 'done' || lines.length >= MANY || lines.some((line) => line.made || hasFailed(line)))

function Ended(o: {
  store: Store
  over: Over
  at: HTMLElement | null
  open: boolean
  setOpen(open: boolean): void
  offer(): void
  gone(): void
}) {
  const { store, over, at, open, setOpen, offer, gone } = o
  const { end, hue } = over
  const read = useActivity(store)
  const task = useMemo(
    () => tasksOf(read.entries ?? []).find(({ entries }) => entries.some(({ id }) => id === end.id)),
    [read.entries, end.id],
  )
  const isWhole = useWhole(read, task)
  const undoId = task && undoIdOf(task)
  const lines = useMemo(() => (task ? linesOf(task, read.project) : []), [task, read.project])
  // Its agent may be done before the pictures it asked for: what came of it is known once they are.
  const settled = !task || hasSettled(task.entries)
  const [seen, setSeen] = useState(false)
  if (open && settled && !seen) setSeen(true)
  const latest = useRef({ offer, gone })
  useEffect(() => {
    latest.current = { offer, gone }
  })
  const offered = useRef(false)
  useEffect(() => {
    if (!task || !isWhole || !settled || offered.current) return
    offered.current = true
    if (isWorthwhile(end, lines)) latest.current.offer()
  }, [task, isWhole, settled, end, lines])
  const failed = end.outcome === 'failed' || (end.outcome === 'done' && settled && lines.some(hasFailed))
  useEffect(() => {
    if (open || !settled || (failed && !seen)) return
    const timer = setTimeout(() => latest.current.gone(), MARK_MS)
    return () => clearTimeout(timer)
  }, [open, settled, failed, seen])
  const onPage = useStore(store, (s) => s.place.place === 'canvas' && !s.home)
  const name = end.name ?? 'Agent'
  const word = failed ? '失败' : settled || end.outcome !== 'done' ? endWord(end) : '正在生成'
  return (
    <>
      {at &&
        createPortal(
          <PanelButton
            side="right"
            open={open && onPage}
            // Over a place and among the projects there is no sheet: 活动 has the same.
            set={
              onPage
                ? setOpen
                : () => {
                    gone()
                    jump(store, { place: 'activity', entry: end.id })
                  }
            }
            className={`home-nav-btn task-over${failed ? ' failed' : ''}`}
            aria-label={`任务结果：${name}${word}`}
            data-tip="任务结果"
          >
            <Who name={name} hue={hue} />
            {word === WORDS.done ? <icon.Check /> : <span>{word}</span>}
          </PanelButton>,
          at,
        )}
      {open &&
        onPage &&
        createPortal(
          <div className="task-sheet">
            <SidePanel
              label="任务结果"
              name={
                <span className="task-sheet-name">
                  <Who name={name} hue={hue} />
                  <time>
                    {clock(end.at)} {word}
                  </time>
                </span>
              }
              close={() => setOpen(false)}
              foot={undoId !== undefined && <UndoAll store={store} task={undoId} lines={lines} own={read.own} />}
              action={
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setOpen(false)
                    jump(store, { place: 'activity', entry: end.id })
                  }}
                >
                  <icon.Activity />
                  每一步
                </button>
              }
            >
              <Result {...{ store, end, task, lines, read }} />
            </SidePanel>
          </div>,
          document.body,
        )}
    </>
  )
}

const Who = ({ name, hue }: { name: string; hue: string | undefined }) => (
  <span className="agent-who" style={{ '--agent': hue } as CSSProperties}>
    <i />
    {name}
  </span>
)

function Result(o: {
  store: Store
  end: ActivityView
  task: ReturnType<typeof tasksOf>[number] | undefined
  lines: readonly Line[]
  read: ReturnType<typeof useActivity>
}) {
  const { store, end, task, lines, read } = o
  const names = useNames(store)
  if (!task)
    return read.again ? (
      <p>
        有些活动没有读到
        <button type="button" className="btn small" onClick={read.again}>
          重试
        </button>
      </p>
    ) : (
      <p role="status">正在读取…</p>
    )
  const counts = countsOf(task, lines)
  const cost = costOf(task.entries, read.turns).filter(({ amount }) => amount > 0)
  return (
    <>
      <h3>{titleOf(task, names)}</h3>
      {(counts.length > 0 || cost.length > 0) && (
        <div className="task-facts">
          {counts.map(([label, count]) => (
            <Stat key={label} label={label}>
              {count} 项
            </Stat>
          ))}
          {cost.length > 0 && (
            <Stat label="花费" mono>
              {costsText(cost, false)}
            </Stat>
          )}
        </div>
      )}
      {end.outcome === 'failed' && end.reason && (
        <p className="task-reason">
          {/* It names where it is mended, such as 「设置 › Agent」 for a key refused, which leads there. */}
          <SettingsText store={store} text={end.reason} />
        </p>
      )}
      {end.detail && <code className="task-detail">{end.detail}</code>}
      <WaysOn store={store} end={end} />
      {end.said && <p className="task-said">{saidText(end)}</p>}
      {lines.length ? (
        <Lines store={store} task={undoIdOf(task)} lines={lines} names={names} own={read.own} />
      ) : (
        <p className="task-none">没有改动</p>
      )}
    </>
  )
}

/** The way on from how a turn of the built-in agent ended, and to each provider plugin an agent wrote that needs repair. */
function WaysOn({ store, end }: { store: Store; end: ActivityView }) {
  const receipt = useStore(store, (s) => s.agent?.receipts.find(({ turn }) => turn === end.turn))
  const asked = useStore(store, (s) => s.agentPrompts.find(({ turn }) => turn === end.turn)?.text)
  const busy = useStore(store, (s) => s.agent?.running.some((turn) => turn.client === client) ?? false)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const failing = receipt ? plugins.flatMap((p): Failing[] => (p.repair ? [{ ...p, repair: p.repair }] : [])) : []
  // A login refused fails again until it is changed where the message leads.
  const again = receipt?.outcome === 'error' && receipt.failure !== 'key' ? asked : undefined
  return (
    <>
      {receipt?.outcome === 'capped' && (
        <button type="button" className="btn small" onClick={() => jump(store, { ...placeAt('agent'), setting: 'turnCap' })}>
          调整上限
        </button>
      )}
      {again !== undefined && (
        <button type="button" className="btn small" disabled={busy} onClick={() => void act.askAgent(store, again)}>
          重试
        </button>
      )}
      {failing.map((p) => (
        <p key={p.id} className="task-reason">
          「{p.name}」需要修复：{p.repair.errors.at(-1)} <RepairLink store={store} plugin={p} />
        </p>
      ))}
    </>
  )
}

/**
 * 让 Agent 修复 for `plugin`, with what the repair is expected to cost; while this page's agent works, it waits. Only a
 * page that may administer plugins offers it, as the repair's trial and proposal need that; with no provider logged in, it
 * leads to the Agent settings instead.
 */
export function RepairLink({ store, plugin }: { store: Store; plugin: Failing }) {
  const estimate = useStore(store, (s) => repairEstimate(s.agent?.receipts ?? [], s.preferences.agent.turnCap))
  const busy = useStore(store, (s) => s.agent?.running.some((t) => t.client === client) ?? false)
  const offered = useStore(store, (s) => s.agent !== null && holds(s, 'admin'))
  const signedOut = useStore(store, (s) => s.agent !== null && !s.agent.providers.some((p) => p.loggedIn !== null))
  if (!offered) return null
  if (signedOut)
    return (
      <button className="link" onClick={() => jump(store, placeAt('agent'))}>
        先登录模型提供商，再让 Agent 修复
      </button>
    )
  return (
    <button
      className="link"
      disabled={busy}
      data-tip={busy ? 'Agent 正在做这一轮，做完后再修复' : undefined}
      onClick={() => void act.repairPlugin(store, plugin)}
    >
      让 Agent 修复（{estimate}）
    </button>
  )
}
