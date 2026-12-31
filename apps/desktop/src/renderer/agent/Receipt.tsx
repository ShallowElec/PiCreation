/**
 * What an agent's task came to, once it is over. The bar says how it ended in the agent's own place there (AtWork.tsx),
 * and opens the sheet at the right: what the agent said it did, what the record says it did, line by line with the way there
 * and back (activity/Lines.tsx), and where a turn of the built-in agent stopped or failed, the way on. The sheet opens by
 * itself only where there is much to see and the person's hands are free (`isFree`). Private replies stay out of 活动.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react'
import type { ActivityNews, ActivityView } from '@picreation/kernel/shared/activity'
import { readImage, shownResult, titleAt } from '@picreation/kernel/shared/image'
import { ASSET_ID } from '@picreation/kernel/shared/mediaId'
import * as act from '../actions'
import { Lines, UndoAll, useNames } from '../activity/Lines'
import { countsOf, failuresOf, hasFailed, hasSettled, linesOf, runWord, type Line } from '../activity/outcome'
import { isAgent, modelCostOf, tasksOf, undoIdOf } from '../activity/tasks'
import { useActivity, useWhole } from '../activity/useActivity'
import { clock, deliveryOf, saidText, taskCostText, titleOf } from '../activity/words'
import { wants } from '../ask/agreeing'
import { visibleAsks } from '../ask/asks'
import { api, client } from '../bridge'
import { SettingsText } from '../chrome/settings/sections'
import { PageSheet } from '../chrome/PageSheet'
import * as icon from '../icons'
import { held } from '../modal'
import { goTo } from '../pages'
import { jump, placeAt } from '../places/places'
import { drafterOf, holds, useStore, type State, type Store } from '../store'
import { Stat, Status } from '../ui/labels'
import { CreationFacts } from './Creation'
import { CutReceipt, useReceiptDelivery } from './CutReceipt'
import { editingStep } from './follow'
import { agentHue } from './marks'
import { canRetry, costsText, cutOutcome } from './receiptText'
import { repairEstimate, type Failing } from './repair'
import { hasSheet, openQuestion, receiptOf, recommendationOf, resultReason, setResult, turnResult, type TaskResult } from './results'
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
  const asked = useStore(store, (s) => s.agentPrompts[0]?.turn)
  // A new request retires the preceding turn's sheet, not a receipt the person chooses to inspect while it runs.
  useEffect(() => {
    if (!asked || !store.state.result) return
    const prior = store.state.results.find(({ end }) => end.id === store.state.result)?.end
    if (prior?.actor.startsWith('agent:') && prior.turn !== asked) store.set({ result: null })
  }, [store, asked])
  useEffect(
    () =>
      api.on('activity', ({ own, entry }: ActivityNews) => {
        if (own || entry?.kind !== 'end' || !isAgent(entry)) return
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
  return shown.length > 0 && <Read store={store} results={shown} open={open} pressed={pressed} />
}

/** Whether the sheet may open by itself: in the window the person is at, over the project, while they do nothing there. */
function isFree({ focus, selected, workspace, focusShot, focusClip, filmPlays, exportDialog, ...state }: State, turn?: string): boolean {
  // 分镜 and 剪辑 have the shot or clip chosen open at the right, where the sheet is.
  const chosen = workspace === 'canvas' ? selected.size > 0 : workspace !== 'script' && (!!focusShot || focusClip !== undefined)
  const inPicture = focus.depth || focus.edit || focus.review || focus.comparing
  // A late result stays available in the bar, not over a new request or the edit the page is following.
  if (state.agentSending || (state.agentEdit && state.followPrompt?.turn === turn)) return false
  if (turn && state.agentPrompts[0]?.turn !== turn && state.agentPrompts.some((prompt) => prompt.turn === turn)) return false
  if (state.agent?.running.some((t) => t.client === client && t.turn !== turn)) return false
  if (!document.hasFocus() || held() || state.question !== null || !hasSheet(state) || chosen || inPicture || filmPlays || exportDialog)
    return false
  const field = document.activeElement
  if (!field?.matches('input, textarea, select, [contenteditable="true"]')) return true
  // The agent's own line keeps the keys once it has sent what was typed there.
  return field.matches('.agent-field') && (field as HTMLTextAreaElement).value === ''
}

/** Whether what a task came to is worth showing unasked. One the person stopped is no news to them. */
const isWorthwhile = ({ outcome, creation }: ActivityView, lines: readonly Line[]): boolean =>
  !creation &&
  outcome !== 'declined' &&
  (outcome === 'failed' || lines.length >= MANY || lines.some((line) => line.made || hasFailed(line)))

/** Reads 活动 for `results`, while there are any. */
function Read(o: { store: Store; results: readonly TaskResult[]; open: string | null; pressed: RefObject<boolean> }) {
  const read = useActivity(o.store)
  return o.results.map((result) => (
    <Ended key={result.end.id} store={o.store} result={result} read={read} open={result.end.id === o.open} pressed={o.pressed} />
  ))
}

/** A returned turn does not settle its jobs. Show the jobs until they can speak for themselves. */
function standing(
  end: ActivityView,
  task: ReturnType<typeof tasksOf>[number] | undefined,
  lines: readonly Line[],
  settled: boolean,
  verdict?: Pick<TaskResult, 'word' | 'tone'>,
): Pick<TaskResult, 'word' | 'tone'> {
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
  return verdict ?? turnResult(end)
}

function useReceipt(store: Store, end: ActivityView) {
  const receipt = useStore(store, (s) => receiptOf(s, end))
  // A turn with no public words may have a private reply. Only show it on the page that asked.
  return end.said || receipt?.client === client ? receipt : undefined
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
  read: ReturnType<typeof useActivity>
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
  const receipt = useReceipt(store, end)
  const { verdict } = useReceiptDelivery(store, receipt)
  const edit = settled && receipt && cutOutcome(receipt.outcome)
  const accepted = receipt?.exportId && receipt.outcome === 'done' && end.outcome === 'failed'
  const { word, tone } = edit ? (verdict ?? edit) : standing(accepted ? { ...end, outcome: 'done' } : end, task, lines, settled, verdict)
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
      const opens = worthwhile && store.state.result === null && !pressed.current && isFree(store.state, end.turn)
      setResult(store, id, { offered: true })
      if (opens) store.set({ result: id })
    }
    const looking = setInterval(offer, LOOK_MS)
    offer()
    return () => clearInterval(looking)
  }, [store, id, ready, worthwhile, pressed, end.turn])

  const onPage = useStore(store, hasSheet)
  const isRead = open && onPage && settled
  useEffect(() => {
    if (isRead) setResult(store, id, { seen: true, until: undefined })
  }, [store, id, isRead])
  // One that failed stays until it was opened.
  const stays = isRead || !settled || ((tone === 'danger' || !!edit) && !seen)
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
  task: ReturnType<typeof tasksOf>[number] | undefined
  lines: readonly Line[]
  read: ReturnType<typeof useActivity>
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

function Result(o: {
  store: Store
  end: ActivityView
  task: ReturnType<typeof tasksOf>[number] | undefined
  lines: readonly Line[]
  read: ReturnType<typeof useActivity>
}) {
  const { store, end, task, lines, read } = o
  const names = useNames(store)
  const requests = useStore(store, (s) => s.openRequests)
  const receipt = useReceipt(store, end)
  const reason = useStore(store, (s) => resultReason(s, end))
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
  const cost = taskCostText(task, read, requests)
  const model = modelCostOf(task.entries, read.turns)
  const charged = read.project.reduce((sum, { turn, stopped }) => sum + (turn === end.turn && stopped ? stopped.charged : 0), 0)
  return (
    <>
      <h3>{titleOf(task, names)}</h3>
      {(counts.length > 0 || cost.length > 0 || charged > 0) && (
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
      )}
      {end.creation && <CreationFacts progress={end.creation} historical />}
      {receipt?.warning && (
        <p role="status" className="task-reason">
          <SettingsText store={store} text={receipt.warning} />
        </p>
      )}
      {reason && !(receipt && cutOutcome(receipt.outcome) && receipt.message === reason) && (
        <p className="task-reason">
          {/* It names where it is mended, such as 「设置 › Agent」 for a key refused, which leads there. */}
          <SettingsText store={store} text={reason} />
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

/** Only the record offers actions. A project file in the reply reads as its label; code, other URLs and HTML stay text. */
function inlineReply(text: string) {
  const words = text.replace(
    /`[^`\r\n]+`|(?<![!\\])\[([^[\]\r\n]+)\]\(picreation:\/\/asset\/([^\s()]+)\)/g,
    (raw, label?: string, asset?: string) => (label?.trim() && asset && ASSET_ID.test(asset) ? label : raw),
  )
  return words.split(/(\*\*[^*\r\n]+\*\*|`[^`\r\n]+`)/).map((part, i) => {
    if (i % 2 === 0) return part
    return part.startsWith('`') ? <code key={i}>{part.slice(1, -1)}</code> : <strong key={i}>{part.slice(2, -2)}</strong>
  })
}

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\||(?<!\\)\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replaceAll('\\|', '|'))

/** Keep examples verbatim, including the fences, even when a reply ends in the middle of one. */
function reply(text: string) {
  if (!text.includes('```') && !text.includes('~~~')) return prose(text)
  const parts = []
  let start = 0
  let fence = ''
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})(.*)$/gm)) {
    const marker = match[1]!
    const info = match[2]!
    if (!fence) {
      if (marker.startsWith('`') && info.includes('`')) continue
      if (start < match.index) parts.push(prose(text.slice(start, match.index)))
      start = match.index
      fence = marker
    } else if (marker.startsWith(fence) && !info.trim()) {
      const end = match.index + match[0].length
      parts.push(text.slice(start, end))
      start = end
      fence = ''
    }
  }
  if (start < text.length) parts.push(fence ? text.slice(start) : prose(text.slice(start)))
  return parts
}

/** Only a matching heading, divider and data row make a table. Leave any other lines intact. */
function prose(text: string) {
  if (!text.includes('|') || !text.includes('---')) return inlineReply(text)
  const lines = text.split(/\r?\n/)
  const parts = []
  let start = 0
  for (let i = 1; i < lines.length - 1; i++) {
    if (!lines[i]!.includes('---')) continue
    const divider = cells(lines[i]!)
    if (divider.length < 2 || !divider.every((cell) => /^:?-{3,}:?$/.test(cell))) continue
    const heading = lines[i - 1]!
    const head = cells(heading)
    if (head.length !== divider.length) continue
    const framed = heading.trimStart().startsWith('|')
    const rows = []
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]!
      if (framed && !line.trimStart().startsWith('|')) break
      const row = cells(line)
      if (row.length !== head.length) break
      rows.push(row)
    }
    if (!rows.length) continue
    if (start < i - 1) parts.push(inlineReply(lines.slice(start, i - 1).join('\n')))
    parts.push(
      <div className="task-table" key={i}>
        <table>
          <thead>
            <tr>
              {head.map((cell, column) => (
                <th key={column}>{inlineReply(cell)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index}>
                {row.map((cell, column) => (
                  <td key={column}>{inlineReply(cell)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>,
    )
    start = i + rows.length + 1
    i = start
  }
  if (start < lines.length) parts.push(inlineReply(lines.slice(start).join('\n')))
  return parts
}

/** A turn's reply, the way on from how it ended, and each provider plugin an agent wrote that needs repair. */
function WaysOn({ store, end }: { store: Store; end: ActivityView }) {
  const receipt = useReceipt(store, end)
  const edit = receipt && cutOutcome(receipt.outcome)
  // The sheet already gives the counts and a way to the reviewed picture. Keep the full record for other turns.
  const assessment = end.outcome === 'done' && receipt?.outcome === 'done' ? receipt.assessment : undefined
  const said = edit ? undefined : assessment || (receipt?.client === client && receipt.reply) || end.said
  const priorReview = receipt?.exportId && end.creation?.state === 'partial' && deliveryOf(end.creation)?.exportId === receipt.exportId
  const pick = useStore(store, (s) => (receipt && s.agentPrompts[0]?.turn === end.turn ? recommendationOf(s) : undefined))
  const node = useStore(store, (s) => pick && s.doc.nodes[pick.node])
  const picture = useMemo(() => readImage(node), [node])
  const title = useStore(store, (s) => pick && titleAt(s.doc, pick.node))
  const asked = useStore(store, (s) => s.agentPrompts.find(({ turn }) => turn === end.turn)?.text)
  const recovered = useStore(store, (s) => s.agentPrompts.some((prompt) => prompt.turn === end.turn && prompt.resumed))
  const busy = useStore(store, (s) => s.agent?.running.some((turn) => turn.client === client) ?? false)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const [resumed, setResumed] = useState(false)
  // One a person stopped may go on, also once the bar has it no more.
  const mayResume = useStore(store, (s) => {
    const agent = s.agents.find(({ actor }) => actor === end.actor)
    return (
      end.outcome === 'declined' && end.actor.startsWith('external:') && holds(s, 'edit') && (!agent || (!!agent.stopped && !agent.locked))
    )
  })
  const failing = receipt ? plugins.flatMap((p): Failing[] => (p.repair ? [{ ...p, repair: p.repair }] : [])) : []
  const again = !end.creation && !recovered && receipt && canRetry(receipt) ? asked : undefined
  return (
    <>
      {pick && picture && shownResult(picture)?.asset === pick.asset && (
        <button type="button" className="btn small task-recommendation" onClick={() => goTo(store, { card: pick.node })}>
          <icon.Eye />
          <span>查看推荐「{title}」</span>
        </button>
      )}
      {receipt && (edit || receipt.exportId || editingStep(receipt.step)) && <CutReceipt store={store} receipt={receipt} inSheet />}
      {receipt?.outcome === 'capped' && (
        <button type="button" className="btn small" onClick={() => jump(store, { ...placeAt('external-agents'), setting: 'turnCap' })}>
          调整上限
        </button>
      )}
      {again !== undefined && (
        <button type="button" className="btn small" disabled={busy} onClick={() => void act.askAgent(store, again)}>
          重试
        </button>
      )}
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
      {failing.map((p) => (
        <p key={p.id} className="task-reason">
          「{p.name}」需要修复：{p.repair.errors.at(-1)} <RepairLink store={store} plugin={p} />
        </p>
      ))}
      {said && (
        <div className="task-said">
          {priorReview ? '小派原话：' : saidText({ name: end.name ?? 'Agent' })}
          {reply(said)}
        </div>
      )}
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
