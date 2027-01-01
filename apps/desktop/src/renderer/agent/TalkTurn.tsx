/**
 * One turn of the conversation with 小派: what the person said, what 小派 said word for word with the steps between its
 * words folded to a line, and once it is over what came of it: the pictures, how it ended, and what it spent and changed
 * behind one line. The words are the conversation's own; the rest is read from 活动 and the project each time, so a
 * turn whose pictures are gone or whose record was trimmed still reads as it was said.
 */
import type { AgentTurn, Receipt } from '@picreation/kernel/shared/agent'
import { thumbUrl } from '@picreation/kernel/shared/api'
import { money, readImage, sumCosts, titleAt } from '@picreation/kernel/shared/image'
import { stillOf } from '@picreation/kernel/shared/media'
import { countWords, isRedrawn } from '@picreation/kernel/shared/turnCounts'
import type { TalkEnd, TalkPart, TalkTurn } from '@picreation/kernel/shared/talk'
import { memo, useEffect, useMemo, useState } from 'react'
import * as act from '../actions'
import { Lines, UndoAll, useNames } from '../activity/Lines'
import { hasSettled, linesOf, type Line } from '../activity/outcome'
import { tasksOf, undoIdOf, wasUndone, type Task } from '../activity/tasks'
import type { Read } from '../activity/useActivity'
import { clock, taskCostText } from '../activity/words'
import { api } from '../bridge'
import { useNow } from '../chrome/settings/Machines'
import { SettingsText } from '../chrome/settings/sections'
import * as icon from '../icons'
import { goTo } from '../pages'
import { jump, placeAt } from '../places/places'
import { holds, useStore, type State, type Store } from '../store'
import { Status } from '../ui/labels'
import { CreationFacts } from './Creation'
import { CutReceipt, type Ending } from './CutReceipt'
import { pageTurn } from './follow'
import { Face, Figure, type Mood } from './pia'
import type { Failing } from './repair'
import { Reading, TaskFacts } from './Receipt'
import { Progress } from './Progress'
import { canRetry, spendText } from './receiptText'
import { RepairLink } from './RepairLink'
import { asksInTalk, BUSY, runningTurn } from './conversation'
import { Words } from './Words'

/** How many pictures of a turn show before the rest are asked for. */
const FEW = 6
/** How long a turn goes on before it counts as a long task. */
const LONG_MS = 30_000

type Did = Extract<TalkPart, { is: 'did' }>
type Bit = { said: string } | { did: Did[] }
type Block = { mine: string; with?: string[] | undefined } | { its: Bit[] }

/** The parts as they are drawn: the person's words, and what 小派 said and did between them. */
function blocksOf(parts: readonly TalkPart[], open: boolean): Block[] {
  const blocks: Block[] = []
  const its = (): Bit[] => {
    const last = blocks.at(-1)
    if (last && 'its' in last) return last.its
    const bits: Bit[] = []
    blocks.push({ its: bits })
    return bits
  }
  for (const part of parts) {
    if (part.is === 'asked') blocks.push({ mine: part.text, with: part.with })
    else if (part.is === 'answered') blocks.push({ mine: part.text })
    else if (part.is === 'said') its().push({ said: part.text })
    else {
      const bits = its()
      const last = bits.at(-1)
      if (last && 'did' in last) last.did.push(part)
      else bits.push({ did: [part] })
    }
  }
  // How it ended, and that it works, are its own to say.
  if (open) its()
  return blocks
}

/** 「读取画布、检查图片 3 次」, and of many kinds of steps how many they are. */
function stepsText(steps: readonly Did[]): string {
  const kinds = [...Map.groupBy(steps, ({ title }) => title)].map(([title, of]) => (of.length > 1 ? `${title} ${of.length} 次` : title))
  return kinds.length > 2 ? `${kinds.slice(0, 2).join('、')}等 ${steps.length} 步` : kinds.join('、')
}

function Steps({ steps }: { steps: readonly Did[] }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="talk-steps">
      <button type="button" className="talk-fold" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{stepsText(steps)}</span>
        <icon.ChevronDown />
      </button>
      {open && (
        <ol>
          {steps.map(({ title, failed }, i) => (
            <li key={i}>
              {title}
              {failed && <Status tone="warn">没做成</Status>}
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

interface Made {
  id: string
  name: string
  /** The picture it made; none while it is still to come. */
  asset?: string | undefined
}

/** The pictures of a turn: those its runs made or are to make, and the one it recommends. */
function madeBy(lines: readonly Line[], ended: TalkTurn['ended']): Made[] {
  const made = lines.flatMap(({ id, name, picture, run, made, outside }): Made[] => {
    if (outside || !run) return []
    const after = picture?.after
    if (made) return after && 'asset' in after ? [{ id, name, asset: after.asset }] : []
    return run.outcome === 'running' ? [{ id, name }] : []
  })
  const best = ended?.recommendation
  return best && !made.some(({ id }) => id === best.node) ? [{ id: best.node, name: '', asset: best.asset }, ...made] : made
}

/** Where picture `asset` is among the results of its card; -1 once either is gone. */
const indexOf = (doc: State['doc'], { id, asset }: Made): number =>
  readImage(doc.nodes[id])?.results.findIndex((result) => result.asset === asset || stillOf(result) === asset) ?? -1

function Picture({ store, made, best, chosen, choose }: { store: Store; made: Made; best: boolean; chosen: boolean; choose(): void }) {
  const still = useStore(store, (s) => {
    const result = readImage(s.doc.nodes[made.id])?.results[indexOf(s.doc, made)]
    return result && stillOf(result)
  })
  const name = useStore(store, (s) => titleAt(s.doc, made.id)) || made.name || '未命名'
  const isThere = useStore(store, (s) => !!s.doc.nodes[made.id])
  const run = useStore(store, (s) => s.runs.get(made.id))
  const [broken, setBroken] = useState(false)
  if (!made.asset && isThere)
    return (
      <li className="talk-picture coming">
        <span className="talk-still" />
        <span>{name}</span>
        <span>{run?.state === 'running' ? `${Math.floor(run.progress * 100)}%` : run?.state === 'queued' ? '排队中' : ''}</span>
      </li>
    )
  if (!still || broken) return <li className="talk-picture gone">图片已移除</li>
  return (
    <li className="talk-picture" data-best={best} data-chosen={chosen}>
      <button type="button" aria-label={`查看「${name}」`} onClick={choose}>
        <img className="talk-still" src={thumbUrl(still)} alt="" loading="lazy" onError={() => setBroken(true)} />
      </button>
      <span>{name}</span>
      {best && <span className="talk-best">小派推荐</span>}
    </li>
  )
}

/** The pictures, and for the last turn what the person can do with the one they chose, the recommended one at first. */
function Pictures({ store, pictures, ended, last }: { store: Store; pictures: readonly Made[]; ended: TalkTurn['ended']; last: boolean }) {
  const [all, setAll] = useState(false)
  const [picked, setPicked] = useState<string>()
  const best = ended?.recommendation?.node
  const doc = useStore(store, (s) => s.doc)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const busy = useStore(store, (s) => s.runs)
  const there = pictures.filter((made) => made.asset && indexOf(doc, made) >= 0)
  const chosen = there.find(({ id }) => id === (picked ?? best)) ?? (there.length === 1 ? there[0] : undefined)
  const at = chosen ? indexOf(doc, chosen) : -1
  const image = chosen && readImage(doc.nodes[chosen.id])
  const liked = !!image?.results[at]?.liked
  const name = chosen && (titleAt(doc, chosen.id) || '这张')
  const show = (id: string) => goTo(store, { card: id })
  const use = async () => {
    if (!chosen) return
    if (image?.current !== at) await act.setCurrent(store, chosen.id, at)
    await act.likeResult(store, chosen.id, at, true)
    show(chosen.id)
  }
  const state = chosen && busy.get(chosen.id)?.state
  return (
    <>
      <ul className="talk-pictures" aria-label="做出来的图片">
        {(all ? pictures : pictures.slice(0, FEW)).map((made) => (
          <Picture
            key={made.id}
            store={store}
            made={made}
            best={made.id === best}
            chosen={made.id === chosen?.id}
            choose={() => {
              setPicked(made.id)
              show(made.id)
            }}
          />
        ))}
      </ul>
      {!all && pictures.length > FEW && (
        <button type="button" className="link" onClick={() => setAll(true)}>
          还有 {pictures.length - FEW} 张
        </button>
      )}
      {last && ended && chosen && mayEdit && (
        <div className="talk-actions">
          <button
            type="button"
            className="btn small primary"
            disabled={liked}
            data-tip="标为喜欢，并设为这张卡片的画面"
            onClick={() => void use()}
          >
            {liked ? '已喜欢' : `用「${name}」`}
          </button>
          {mayRun && image?.recipe && (
            <button
              type="button"
              className="btn small"
              disabled={state === 'running' || state === 'queued'}
              onClick={() => void act.run(store, [chosen.id])}
            >
              再来一版
            </button>
          )}
        </div>
      )}
    </>
  )
}

const lasted = (ms: number) => {
  const seconds = Math.max(1, Math.round(ms / 1000))
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分${seconds % 60 ? ` ${seconds % 60} 秒` : ''}`
}

/** What the turn cost, how long it took and what it changed, in a line that opens on each of them. */
function Details({
  store,
  turn,
  end,
  task,
  lines,
  read,
}: {
  store: Store
  turn: TalkTurn
  end: Ending
  task: Task | undefined
  lines: readonly Line[]
  read: Read
}) {
  const [open, setOpen] = useState(false)
  const requests = useStore(store, (s) => s.openRequests)
  const names = useNames(store)
  const cost = task ? taskCostText(task, read, requests) : ''
  const settings = lines.filter(({ setting }) => setting).length
  const counted = lines.filter(({ setting }) => !setting).map((line) => ({ ...line, redrawn: line.made }))
  const made = counted.filter((line) => line.made && line.came !== 'new' && !isRedrawn(line))
  const facts = [
    cost === '待确认' ? '花费待确认' : cost && cost !== '无费用记录' ? `花了 ${cost}` : '',
    `用时 ${lasted(end.at - turn.at)}`,
    ...countWords(counted).map(([, words]) => words),
    settings ? `改了 ${settings} 项设置` : '',
    made.length ? (made.every(({ still }) => still) ? `出了 ${made.length} 张新图` : `生成了 ${made.length} 项`) : '',
    task && wasUndone(task) ? '已撤销' : '',
  ].filter(Boolean)
  // The record is read back only for who asks what an old turn did.
  const [oldest] = read.entries?.slice(-1) ?? []
  const missing = open && !task && !!oldest && oldest.at > turn.at ? read.older : undefined
  useEffect(() => missing?.(), [missing])
  const last = task?.entries.find(({ kind }) => kind === 'end')
  const undo = task && undoIdOf(task)
  return (
    <div className="talk-details">
      <button
        type="button"
        className="talk-fold"
        aria-expanded={open}
        aria-label={`明细：${facts.join('，')}`}
        onClick={() => setOpen(!open)}
      >
        <span>{facts.join('，')}</span>
        <icon.ChevronDown />
      </button>
      {open && (
        <div className="talk-record">
          <time>{clock(turn.at)}</time>
          {end.detail && <code className="task-detail">{end.detail}</code>}
          {!task && (missing || !read.entries) && <Reading read={read} />}
          {!task && !missing && read.entries && <p className="task-none">这一轮没有留下记录</p>}
          {task && (
            <>
              <TaskFacts {...{ store, end: last, task, lines, read }} />
              {last?.creation && <CreationFacts progress={last.creation} historical />}
              <Lines store={store} task={undo} lines={lines} names={names} own={read.own} />
              <footer>
                {undo !== undefined && <UndoAll store={store} task={undo} lines={lines} own={read.own} project={read.project} />}
                {last && (
                  <button type="button" className="btn small" onClick={() => jump(store, { place: 'activity', entry: last.id })}>
                    <icon.Activity />
                    每一步
                  </button>
                )}
              </footer>
            </>
          )}
        </div>
      )}
    </div>
  )
}

/** How a turn ended where its own words do not say it, what the kernel knows beside them, and the way on. */
function HowEnded({ store, turn, end, task, last }: { store: Store; turn: TalkTurn; end: Ending; task: Task | undefined; last: boolean }) {
  const receipt = useStore(store, (s) => s.agent?.receipts.find((r) => r.turn === turn.turn))
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const busy = useStore(store, (s) => !!s.agentSending || !!runningTurn(s))
  const sent = useStore(store, (s) => s.agentPrompts.findLast((prompt) => prompt.turn === turn.turn))
  const asked = turn.parts.find((part) => part.is === 'asked')
  // A reload forgets what the words pointed at, and their chips tell only the person.
  const pointed = asked && 'text' in asked && sent?.text === asked.text ? sent.pointed : undefined
  const isLost = !!asked && 'with' in asked && !!asked.with?.length && !pointed
  const said = turn.parts.some((part) => part.is === 'said' && !!end.message && part.text.includes(end.message))
  // What was found then, which the turns since or the person may have mended; only the receipt of the last still hears of it.
  const isPast = (end.outcome === 'unverified' || end.outcome === 'partial') && (!last || !receipt)
  const isBad = end.outcome === 'error' || end.outcome === 'capped'
  const creation = task?.entries.find(({ kind }) => kind === 'end')?.creation
  const failing = last && receipt ? plugins.flatMap((p): Failing[] => (p.repair ? [{ ...p, repair: p.repair }] : [])) : []
  return (
    <>
      {isPast && <p className="talk-note">这是当时的结果，之后可能变了</p>}
      {end.message && !said ? (
        <p className={isBad ? 'talk-ended bad' : 'talk-ended'}>
          {/* It names where it is mended, such as 「设置 › 小派」 for a key refused, which leads there. */}
          <SettingsText store={store} text={end.message} />
        </p>
      ) : (
        end.outcome === 'aborted' && <p className="talk-ended">已停止</p>
      )}
      {[...(end.notes ?? []), ...(receipt?.warning ? [receipt.warning] : [])].map((note) => (
        <p key={note} className="talk-note">
          <SettingsText store={store} text={note} />
        </p>
      ))}
      {task && !hasSettled(task.entries) && <p className="talk-note">还在生成，做好的会出现在画布上</p>}
      <CutReceipt store={store} end={end} plan={creation} last={last} />
      {last && end.outcome === 'capped' && (
        <button type="button" className="btn small" onClick={() => jump(store, { ...placeAt('external-agents'), setting: 'turnCap' })}>
          调整上限
        </button>
      )}
      {last && receipt && !creation && !sent?.resumed && canRetry(receipt) && asked && 'text' in asked && !isLost && (
        <button
          type="button"
          className="btn small"
          disabled={busy}
          data-tip={busy ? BUSY : undefined}
          onClick={() => void act.askAgent(store, asked.text, undefined, pointed)}
        >
          重试
        </button>
      )}
      {last && receipt && !creation && !sent?.resumed && canRetry(receipt) && isLost && 'text' in asked && (
        <button
          type="button"
          className="btn small"
          data-tip="当时选中的内容已不在，请重新选择后发送"
          onClick={() => {
            const { agentDraft } = store.state
            store.set({ agentDraft: [agentDraft.trim(), asked.text].filter(Boolean).join('\n'), openAgent: true })
          }}
        >
          放回输入框
        </button>
      )}
      {failing.map((p) => (
        <p key={p.id} className="talk-note">
          「{p.name}」需要修复：{p.repair.errors.at(-1)} <RepairLink store={store} plugin={p} />
        </p>
      ))}
    </>
  )
}

/** What it does right now, in plain words; stopped, it does nothing more. */
function Doing({ store, turn, waits, elsewhere }: { store: Store; turn: AgentTurn; waits: boolean; elsewhere: boolean }) {
  const stopped = useStore(store, (s) => !!s.agents.find((a) => a.id === turn.turn)?.stopped)
  const cut = elsewhere && !!turn.desk?.pending
  if (waits) return <p className="talk-doing">{cut ? '在另一个窗口等你确认剪辑' : '等你决定'}</p>
  return !stopped && <Progress turn={turn} surface="prompt" />
}

/** What the turn cost and took so far, where its details come to be (`Details`). */
function Spending({ turn, since }: { turn: AgentTurn; since: number }) {
  const now = useNow(true)
  const { label, tip, text } = spendText(turn)
  const cost = sumCosts(turn.spent).filter(({ amount }) => amount > 0)
  const facts = [cost.length ? `花了 ${cost.map(money).join(' + ')}` : '', `用时 ${lasted(now - since)}`]
  return (
    <p className="talk-spending" data-tip={`${label} ${text}，${tip}`}>
      {facts.filter(Boolean).join('，')}
    </p>
  )
}

/** The figure that shows a turn goes on for long. */
function LongRun({ since }: { since: number }) {
  const [long, setLong] = useState(() => Date.now() - since > LONG_MS)
  useEffect(() => {
    if (long) return
    const timer = setTimeout(() => setLong(true), Math.max(0, since + LONG_MS - Date.now()))
    return () => clearTimeout(timer)
  }, [long, since])
  return long && <Figure pose="run" />
}

/** `ended` as its receipt tells it, which may have settled what `ended` still says is open. */
function endingOf(turn: string, { message, notes, ...ended }: TalkEnd, receipt: Receipt | undefined): Ending {
  const now = receipt ? receipt.message : message
  const beside = receipt ? receipt.notes : notes
  return {
    ...ended,
    turn,
    ...(now !== undefined && { message: now }),
    ...(beside && { notes: beside }),
    ...(receipt && { outcome: receipt.outcome, ...(receipt.undone && { undone: true }) }),
  }
}

export const Turn = memo(function Turn({ store, turn, read, last }: { store: Store; turn: TalkTurn; read: Read; last: boolean }) {
  const { ended, parts, hidden, trimmed, lapsed } = turn
  const live: AgentTurn | undefined = useStore(store, (s) => (ended ? undefined : s.agent?.running.find((r) => r.turn === turn.turn)))
  const elsewhere = useStore(store, (s) => !!live && pageTurn(s)?.turn !== live.turn)
  const waits = useStore(store, (s) => !!live && (asksInTalk(s) || !!live.desk?.pending))
  // Its receipt hears later what the turn itself did not know, such as that the person took the film as it is.
  const receipt = useStore(store, (s) => (ended ? s.agent?.receipts.find((r) => r.turn === turn.turn) : undefined))
  const end = ended && endingOf(turn.turn, ended, receipt)
  const task = useMemo(
    () => tasksOf(read.entries ?? []).find(({ entries }) => entries.some((e) => e.turn === turn.turn)),
    [read.entries, turn.turn],
  )
  const lines = useMemo(() => (task ? linesOf(task, read.project) : []), [task, read.project])
  const pictures = useMemo(() => madeBy(lines, ended), [lines, ended])
  if (hidden) return <p className="talk-note talk-hidden">这一轮只在发起的设备上显示</p>
  const mood: Mood = !end
    ? waits
      ? 'ask'
      : live?.activePicture
        ? 'draw'
        : 'think'
    : end.outcome === 'error' || end.outcome === 'capped'
      ? 'stuck'
      : end.outcome === 'waiting'
        ? 'ask'
        : end.outcome === 'done' && pictures.length
          ? 'happy'
          : 'calm'
  const blocks = blocksOf(parts, true)
  return (
    <>
      {trimmed && <p className="talk-note">这一轮太长，前面的部分没有保留</p>}
      {blocks.map((block, i) => {
        if ('mine' in block)
          return (
            <p key={i} className="talk-mine">
              {block.with && (
                <span className="talk-pointed">
                  {block.with.map((label) => (
                    <span key={label}>{label}</span>
                  ))}
                </span>
              )}
              {block.mine}
            </p>
          )
        const isLast = i === blocks.length - 1
        return (
          <div key={i} className="talk-its">
            <Face mood={isLast ? mood : 'calm'} />
            <div>
              {block.its.map((bit, j) => ('said' in bit ? <Words key={j} text={bit.said} /> : <Steps key={j} steps={bit.did} />))}
              {isLast && live && <Doing {...{ store, turn: live, waits, elsewhere }} />}
              {isLast && pictures.length > 0 && <Pictures {...{ store, pictures, ended, last }} />}
              {isLast && lapsed && <p className="talk-note">PiCreation 关闭后，这个询问已失效。还需要的话，再说一遍</p>}
              {isLast && end && <HowEnded {...{ store, turn, end, task, last }} />}
              {isLast && end && <Details {...{ store, turn, end, task, lines, read }} />}
              {isLast && live && !waits && <LongRun since={turn.at} />}
              {isLast && live && <Spending turn={live} since={turn.at} />}
              {isLast && live && elsewhere && (
                <p className="talk-note">
                  {live.desk?.pending ? '' : '正在另一个窗口里进行 '}
                  <button
                    type="button"
                    className="link"
                    disabled={live.stopping}
                    onClick={() => void api.stopAgent(live.turn).catch(act.failed)}
                  >
                    停止
                  </button>
                </p>
              )}
            </div>
          </div>
        )
      })}
    </>
  )
})
