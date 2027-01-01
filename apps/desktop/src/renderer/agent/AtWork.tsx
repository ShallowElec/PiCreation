/**
 * The agents at work, wherever the person is: at the right end of the bar, and in the window's corner while no bar is drawn. One says its name, what it does, what it spent and 停止; of several, one that waits for an
 * answer before all, else one that is busy for as long as it is (`useNamed`). It opens on a list of them all. For a while
 * after its task is over (results.ts) an agent says there how that ended instead, and opens what it came to (Receipt.tsx).
 * With none at work the bar has the way to the external agents and to what they did, whose list is the same one, so that
 * it stays open as an agent begins.
 */
import type { Place } from '@picreation/core'
import { builtinAgent, type AgentTurn } from '@picreation/kernel/shared/agent'
import { BUILTIN, modeShown } from '@picreation/kernel/shared/agentMode'
import type { AgentAtWork, AgentStep, AgentStopped } from '@picreation/kernel/shared/live'
import { spaced } from '@picreation/kernel/shared/reason'
import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import * as act from '../actions'
import { pageAsks, visibleAsks } from '../ask/asks'
import { api, client } from '../bridge'
import { PanelButton } from '../chrome/PanelButton'
import { MenuButton } from '../home/MenuButton'
import * as icon from '../icons'
import { stayed } from '../modal'
import { goTo } from '../pages'
import { jump, placeAt, PLACE_NAMES, type Away, type Where } from '../places/places'
import { listAgentTokens, type ListedToken } from '../chrome/settings/agentTokens'
import { useNow } from '../chrome/settings/Machines'
import { holds, useStore, type Store } from '../store'
import { Chip, CountBadge, Stat, Status, StatusDot } from '../ui/labels'
import { CreationEntry } from './Creation'
import { agentHue, agentName } from './marks'
import { ModeBadge, ModeControl, useModeChanges, useModesHere, type ModeAgent } from './ModeControl'
import { Progress } from './Progress'
import { Results, Who as Named } from './Receipt'
import { costsText, turnCosts, turnText } from './receiptText'
import { atWorkOf, endedOf, hasSheet, openQuestion, openResult, resultsOf, type TaskResult } from './results'
import './atWork.css'

/** What came of a stop: 「取消 2 个，1 个已提交给平台、可能仍会计费，保留 5 张」. */
export function stopCounts({ cancelled, submitted, charged, unsure, downloads, kept }: AgentStopped): string {
  return [
    cancelled && `取消 ${cancelled} 个`,
    submitted && `${submitted} 个已提交给平台、可能仍会计费`,
    charged && `${charged} 个已计费`,
    unsure && `${unsure} 个待确认`,
    downloads && `停止 ${downloads} 个下载`,
    kept && `保留 ${kept} 张`,
  ]
    .filter(Boolean)
    .join('，')
}

export function stoppedText(stopped: AgentStopped): string {
  const counts = stopCounts(stopped)
  return `${stopped.wants ? '想开始新任务，' : ''}已停止${counts && `：${counts}`}`
}

/** The previous edit can outlive a check in the live list. An active card or running job still has its own target. */
function progressOf({ step, stopped, silent, waiting }: AgentAtWork, turn?: AgentTurn) {
  if (!turn || stopped || silent !== undefined || waiting) return
  if (turn.activePicture) return turn
  if (step && !step.over && (step.target || step.id === 'downloads' || step.at === 'film')) return
  return turn
}

/** What it does now, in a line: 「移动「灯塔」」. */
export function doingText(agent: AgentAtWork, turn?: AgentTurn): string {
  const { step, stopped, silent, runs, waiting } = agent
  if (stopped) return stoppedText(stopped)
  if (waiting) return step ? `待确认：${stepText(step, runs, false)}` : '等你回答'
  if (silent !== undefined) return `${Math.floor((Date.now() - silent) / 60_000)} 分钟没有动静`
  const progress = progressOf(agent, turn)
  if (progress) return turnText(progress)
  return step ? stepText(step, runs) : '正在思考'
}

/** The same for the bar, which says how many pictures are being made rather than of what. */
const shortDoing = (agent: AgentAtWork, turn?: AgentTurn): string =>
  agent.step?.id.startsWith('run:') && agent.runs && !agent.stopped ? `${agent.step.title} ${agent.runs}` : doingText(agent, turn)

function stepText(step: AgentStep, runs: number, over = !!step.over): string {
  const name = step.target?.name
  const count = step.id.startsWith('run:') ? runs : (step.more ?? 0) + 1
  // Between two calls it is what it did last, which a call refused or cut short may not have done.
  return `${over ? '上一步：' : ''}${step.title}${name ? (name.includes('「') ? name : `「${name}」`) : ''}${count > 1 ? ` 等 ${count} 项` : ''}`
}

/** The page that shows where an agent works when it is not the canvas or the film's pages. */
const AWAY: Partial<Record<Place, Where>> = {
  models: { place: 'models' },
  engines: { place: 'engines' },
  plugins: { place: 'plugins' },
  settings: { place: 'settings' },
  members: { place: 'members' },
  servers: { place: 'servers' },
  activity: { place: 'activity' },
}

const SlotContext = createContext<{ setSlot(slot: HTMLElement | null): void; setTight(tight: boolean): void }>({
  setSlot: () => undefined,
  setTight: () => undefined,
})

/** Where the bar of a page has the agents at work. `tight`, it has room for the icon alone of what is there without any (header.css). */
export function AgentsSlot({ tight = false }: { tight?: boolean }) {
  const { setSlot, setTight } = useContext(SlotContext)
  useEffect(() => setTight(tight), [setTight, tight])
  return <span className="at-work-slot" ref={setSlot} />
}

/** How long after its last call an external agent still counts as connected: it calls when it has work, over no session. */
const CONNECTED_MS = 5 * 60_000

/** A grant outlives the task and even a restart. Only a confirmed project read tells whether a global grant applies here. */
function useGranted(store: Store, mayOwn: boolean) {
  const onServer = useStore(store, (s) => s.server !== undefined)
  const allowed = useStore(store, (s) => holds(s, s.server ? 'own' : 'admin'))
  const own = useStore(store, (s) => (mayOwn ? s.preferences.agentMode : undefined))
  const [listed, setTokens] = useState<ListedToken[]>([])
  const latest = useRef(0)
  const tokens = allowed ? listed : undefined
  const ids = useMemo(() => (mayOwn ? [BUILTIN, ...(tokens ?? []).map(({ id }) => id)] : []), [mayOwn, tokens])
  const [here, read] = useModesHere(store, ids)
  const refresh = useCallback(() => {
    if (!allowed) return read()
    const request = ++latest.current
    void listAgentTokens(onServer).then(
      (next) => request === latest.current && setTokens(next),
      (error: unknown) => console.warn('[bar] could not list the external agents:', error),
    )
  }, [allowed, onServer, read])
  useModeChanges(store, refresh)
  const ticking =
    ids.some((id) => {
      const mode = here.get(id)
      return mode && mode !== 'failed' && mode.until !== undefined
    }) ||
    own?.until !== undefined ||
    tokens?.some((token) => token.mode?.until !== undefined || token.expiresAt !== null)
  const now = useNow(!!ticking)
  const grants = useMemo(() => {
    const active: ModeAgent[] = []
    const add = (id: string, name: string, mode: ListedToken['mode'], onPage?: boolean) => {
      const project = here.get(id)
      if (project === undefined || project === 'failed') return
      const shown = modeShown(project ?? undefined, mode, now)
      if (shown.back !== undefined) active.push({ id, name, mode: shown, ...(onPage && { onPage }) })
    }
    add(BUILTIN, '小派', own)
    for (const token of tokens ?? [])
      if (token.expiresAt === null || token.expiresAt > now) add(token.id, token.name, token.mode, token.onPage)
    return active
  }, [here, now, own, tokens])
  return { tokens, grants, refresh }
}

/** `agent` as its mode is set by the person it is of; undefined for another's. */
function modeAgent(agent: AgentAtWork, tokens: readonly ListedToken[] = []): ModeAgent | undefined {
  if (!agent.mode || agent.locked) return undefined
  const id = agent.actor.startsWith('external:') ? agent.actor.slice('external:'.length) : BUILTIN
  const onPage = tokens.some((token) => token.id === id && token.onPage)
  return { id, name: agentName(agent), mode: agent.mode, ...(onPage && { onPage }) }
}

/** How long after its last call an agent still counts as busy, as between one call and the next. */
const BUSY_MS = 10_000

/**
 * The agent the bar names, by its id: the same one while it is busy, whoever calls meanwhile, until it is stopped, silent
 * or gone or another waits for an answer.
 */
function useNamed(agents: readonly AgentAtWork[]): string | undefined {
  const next = (id: string | undefined, step: string | undefined, busyAt: number) => {
    const now = Date.now()
    const it = agents.find((a) => a.id === id)
    const at = it && (it.runs || !it.step?.over || it.step.id !== step) ? now : busyAt
    const asking = agents.find((a) => a.waiting !== undefined)
    if (it && !it.stopped && it.silent === undefined && (it.waiting !== undefined || (!asking && now - at < BUSY_MS)))
      return { agents, id, step: it.step?.id, at }
    const other = asking ?? agents[0]
    return { agents, id: other?.id, step: other?.step?.id, at: now }
  }
  const [last, setLast] = useState(() => next(undefined, undefined, 0))
  if (last.agents === agents) return last.id
  const named = next(last.id, last.step, last.at)
  setLast(named)
  return named.id
}

/**
 * Draws the agents at work once for all pages, in the bar of the one that shows, else in the corner. The project page's
 * bar has them only while there is something to say: 外部 Agent is in 设置 there.
 */
export function AgentsFrame({ store, children }: { store: Store; children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  const [tight, setTight] = useState(false)
  const bar = useMemo(() => ({ setSlot, setTight }), [])
  const onHome = useStore(store, (s) => s.home && s.place.place === 'canvas')
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const agents = useStore(store, (s) => s.agents)
  const named = useNamed(agents)
  return (
    <SlotContext value={bar}>
      {children}
      {mayEdit && <Told agents={agents} />}
      {slot ? (
        createPortal(
          <>
            <CreationEntry store={store} />
            <AtWork store={store} named={named} inBar={onHome ? undefined : tight ? 'tight' : 'wide'} />
          </>,
          slot,
        )
      ) : (
        <div className="at-work-corner">
          <AtWork store={store} named={named} />
        </div>
      )}
      <Results store={store} />
    </SlotContext>
  )
}

/** How long the bar goes on naming an agent once the pointer or the focus left it, as a touch leaves between two taps. */
const HOLD_MS = 1000

function AtWork({ store, named, inBar }: { store: Store; named: string | undefined; inBar?: 'wide' | 'tight' | undefined }) {
  const elsewhere = useStore(store, (s) => (s.home ? s.project.name : undefined))
  const everyone = useStore(store, (s) => s.agents)
  const own = useStore(store, (s) => builtinAgent(s.principal.account))
  // In the project the person's own 小派 has its button and its conversation.
  const isElse = useCallback(({ actor }: { actor: string }) => elsewhere !== undefined || actor !== own, [elsewhere, own])
  const all = useMemo(() => everyone.filter(isElse), [everyone, isElse])
  const builtin = useStore(store, (s) => s.agent)
  const turn = builtin?.running.findLast((t) => t.client === client)
  const following = useStore(store, (s) => s.following)
  const results = useStore(store, (s) => s.results)
  const mine = useStore(store, (s) => s.questions).filter(isElse)
  const question = useStore(store, (s) => s.question)
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const { tokens, grants, refresh } = useGranted(store, mayOwn)
  const agents = useMemo(() => atWorkOf(all, results), [all, results])
  const ended = useMemo(() => endedOf(results, agents), [results, agents])
  // Under the pointer and the keyboard's focus it stays the same agent, though it left meanwhile, so that no other's
  // 停止 comes to where one was about to be pressed.
  const [held, setHeld] = useState<AgentAtWork>()
  /** The result under the pointer, by its id, which stays there too, whoever begins meanwhile. */
  const [kept, setKept] = useState<string>()
  /** The pointer or the focus came as no agent was at work: one that begins meanwhile has no 停止 there yet. */
  const [idle, setIdle] = useState(false)
  const holding = useRef({ pointer: false, focus: false })
  const letGo = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(letGo.current), [])
  const stoppedAt = useRef(0)
  /** Whom a press here stopped, until the pointer comes anew. */
  const pressed = useRef<string>(undefined)
  // The one followed is the one the page shows.
  const there = agents.find((a) => a.id === (held?.id ?? following))
  // Show a new turn of the same agent immediately, but never put its stop under the previous turn's pointer.
  const left = !!held && !there
  const next = left ? agents.find((a) => a.actor === held.actor && !a.stopped) : undefined
  const first = there ?? next ?? held ?? agents.find((a) => a.id === named) ?? agents[0]
  const gone = left && !next
  const preview = first && inBar && elsewhere === undefined && builtin?.creation?.turn === first.id && (!turn || turn.turn === first.id)
  const spent = first && !gone && !preview && (turnCosts(builtin, first.id) ?? first.spent)
  const starting = gone && held.actor.startsWith('agent:') && !held.locked && turn && turn.turn !== held.id
  const running = first && builtin?.running.find((t) => t.turn === first.id)
  const progress = starting ? turn : first && !gone && progressOf(first, running)
  const doing =
    first && (starting ? turnText(turn) : gone ? '已结束' : first.stopped ? stopCounts(first.stopped) : shortDoing(first, running))
  // A turn of the built-in agent that was stopped has nothing to press either (`Stop`).
  const stops = !!first && !idle && !left && !kept && first.silent === undefined && !(first.stopped && first.actor.startsWith('agent:'))
  const letGoSoon = () => {
    clearTimeout(letGo.current)
    if (holding.current.pointer || holding.current.focus) return
    letGo.current = setTimeout(() => {
      setHeld(undefined)
      setKept(undefined)
      setIdle(false)
    }, HOLD_MS)
  }
  useEffect(() => {
    if (stops) return
    // The focus went with the button, which no blur tells of.
    holding.current.focus = false
    letGoSoon()
  }, [stops])
  // Under a pointer that rests where it pressed 停止, how that ended may show, but never the 停止 of another.
  const alone = gone && agents.length === 0
  const outcome = alone ? ended.find(({ end }) => end.actor === held.actor)?.end.id : undefined
  useEffect(() => {
    if (outcome === undefined || pressed.current === undefined) return
    const timer = setTimeout(() => {
      setHeld(undefined)
      setKept(holding.current.pointer ? outcome : undefined)
    }, HOLD_MS)
    return () => clearTimeout(timer)
  }, [outcome])
  const list = (close: () => void) => (
    <AgentList
      store={store}
      agents={agents}
      ended={ended}
      stoppedAt={stoppedAt}
      tokens={tokens}
      grants={grants}
      changed={refresh}
      close={close}
    />
  )
  // How a task ended is news, which one that only sat there since is not.
  const isNews = !held && (!first || first.silent !== undefined || (first.stopped && !first.stopped.wants))
  const pinned = kept && results.find(({ end }) => end.id === kept)
  const mark = pinned ? (ended.find(({ end }) => end.actor === pinned.end.actor) ?? pinned) : isNews ? ended[0] : undefined
  const superseded = mark && agents.some((a) => a.actor === mark.end.actor && a.id !== mark.end.turn && !a.stopped)
  const result = superseded || (turn && mark?.end.actor.startsWith('agent:') && turn.turn !== mark.end.turn) ? undefined : mark
  const current = first && (!result || !isNews)
  const others = agents.length + ended.length - (result && ended.includes(result) ? 1 : 0)
  const connected = tokens?.some(({ lastUsedAt }) => lastUsedAt !== undefined && Date.now() - lastUsedAt < CONNECTED_MS)
  const isListed = !!first || others > 0
  // A question can outlive its agent, or another agent may be held under the pointer or followed.
  const waiting = current && !gone ? first.waiting : undefined
  const beside = mine.find(({ id }) => id === waiting)
  const asked = beside ?? mine[0]
  const live = current && !gone && mayOwn ? modeAgent(first, tokens) : undefined
  const loose = live?.mode.back !== undefined ? live : (grants.find((a) => a.mode.is === 'bypass') ?? grants[0])
  if (!result && !isListed && !asked && !loose && !(inBar && tokens)) return null
  const hold = (by: 'pointer' | 'focus') => {
    clearTimeout(letGo.current)
    holding.current[by] = true
    pressed.current = undefined
    if (result) setKept(result.end.id)
    else if (first) setHeld(first)
    else setIdle(true)
  }
  // One element for both, so that it hears the pointer leave though what is in it changed under it.
  return (
    <span
      className="at-work"
      onPointerEnter={() => hold('pointer')}
      onPointerLeave={() => {
        holding.current.pointer = false
        letGoSoon()
      }}
      onFocus={() => {
        // That of a press stays on the button once the pointer is gone, and would hold it for good.
        if (!result && !holding.current.pointer) hold('focus')
      }}
      onBlur={() => {
        holding.current.focus = false
        letGoSoon()
      }}
    >
      {result && <EndedPill store={store} result={result} />}
      {/* One button whoever is at work and with none, as another in its place would close the list. */}
      {(isListed || loose || (inBar && tokens)) && (
        <MenuButton
          key="list"
          look={`home-nav-btn ${result || first ? 'at-work-button' : 'agents-button'}`}
          label={current ? `Agent：${agentName(first)}` : others > 0 ? `其他 ${others} 个 Agent` : '外部 Agent'}
          tip={current ? false : !!result || inBar === 'tight'}
          description={current ? (gone ? doing || undefined : doingText(first, running)) : connected ? '已连接' : undefined}
          menuClass="flyout at-work-list"
          align="window"
          menu={list}
        >
          {current ? (
            <>
              <Who agent={first} />
              {elsewhere !== undefined && <span className="at-work-doing">「{elsewhere}」</span>}
              {following === first.id && <Chip tone="info">跟随中</Chip>}
              {/* What the card asks; a question has its own button beside this one. */}
              {waiting !== undefined && asked?.id !== waiting && <Chip tone="warn">等你回答</Chip>}
              {/* A bar short of room leaves words out; that it was stopped or fell silent stays. */}
              {!gone && first.stopped && (first.stopped.wants ? <Chip tone="warn">想开始新任务</Chip> : <Chip>已停止</Chip>)}
              {(gone || first.waiting === undefined) &&
                (!preview || first.stopped) &&
                doing &&
                (progress ? (
                  <Progress turn={progress} surface="bar" />
                ) : (
                  <span className={gone || first.silent !== undefined || first.runs ? 'at-work-doing' : 'at-work-doing wide-word'}>
                    {doing}
                  </span>
                ))}
              {spent && spent.length > 0 && <span className="at-work-spent ui-mono wide-word">本轮 {costsText(spent, false)}</span>}
              {others > 1 && <CountBadge count={others} />}
              <icon.ChevronDown />
            </>
          ) : others > 0 ? (
            <>
              <CountBadge count={others} />
              <icon.ChevronDown />
            </>
          ) : (
            <>
              {connected && <StatusDot tone="ok" label="已连接" />}
              <span className="tight-icon">
                <icon.Terminal />
              </span>
              <span className="wide-word">外部 Agent</span>
            </>
          )}
        </MenuButton>
      )}
      {loose && (
        <ModeBadge
          agent={loose}
          named={loose.id !== live?.id}
          changed={() => {
            setKept(undefined)
            refresh()
          }}
        />
      )}
      {asked && (
        <PanelButton
          side="right"
          open={question === asked.id}
          set={(on) => (on ? openQuestion(store, asked.id) : store.set({ question: null }))}
          className={result || gone ? 'btn small at-work-ask at-work-ask-before' : 'btn small at-work-ask'}
          aria-label={`${beside && first ? agentName(first) : asked.agent}：等你回答`}
        >
          {!beside && <span className="at-work-ask-name">{asked.agent}</span>}
          等你回答
          <icon.ArrowForward />
        </PanelButton>
      )}
      {!result && first && stops && (
        <Stop store={store} agent={first} stoppedAt={stoppedAt} onPress={(stopped) => (pressed.current = stopped)} />
      )}
    </span>
  )
}

const Who = ({ agent }: { agent: AgentAtWork }) => <Named name={agentName(agent)} hue={agentHue(agent)} />

/** The agent whose task ended last: how that went, and at a press what it came to. */
function EndedPill({ store, result: { end, word, tone } }: { store: Store; result: TaskResult }) {
  const open = useStore(store, (s) => s.result === end.id && hasSheet(s))
  const name = end.name ?? '小派'
  return (
    <PanelButton
      side="right"
      open={open}
      set={(on) => (on ? openResult(store, end.id) : store.set({ result: null }))}
      className="home-nav-btn at-work-button"
      data-result-turn={end.turn}
      aria-label={`任务结果：${spaced(name)}${word}`}
      aria-description={end.outcome === 'failed' ? end.reason : undefined}
    >
      <Named name={name} hue={agentHue(end)} />
      <HowEnded word={word} tone={tone} />
    </PanelButton>
  )
}

const HowEnded = ({ word, tone }: Pick<TaskResult, 'word' | 'tone'>) =>
  tone === 'ok' ? <Chip icon={<icon.Check />}>{word}</Chip> : <Status tone={tone}>{word}</Status>

/** How long news stays for a screen reader. */
const SAID_MS = 1000
/** Within how long two presses are one double click: the second does nothing, whichever agent it falls on. */
const DOUBLE_MS = 500

/** 停止, or 继续 for one that was stopped and may go on; nothing for whoever may not. */
function Stop({
  store,
  agent,
  stoppedAt,
  onPress,
}: {
  store: Store
  agent: AgentAtWork
  /** When 停止 or 继续 was last pressed, of any agent. */
  stoppedAt: RefObject<number>
  /** Hears whom a press stopped, or of one that let the agent go on. */
  onPress?(stopped: string | undefined): void
}) {
  const { id, stopped, locked, actor } = agent
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  if (!mayEdit || locked) return null
  if (!stopped)
    return (
      <button
        type="button"
        className="btn small"
        aria-label={`停止「${agentName(agent)}」`}
        onClick={() => {
          if (Date.now() - stoppedAt.current < DOUBLE_MS) return
          stoppedAt.current = Date.now()
          onPress?.(id)
          void api.stopAgent(id).catch(act.failed)
        }}
      >
        停止
      </button>
    )
  // A turn of the built-in agent is over once stopped: it goes on with the next thing it is asked.
  if (actor.startsWith('agent:')) return null
  return (
    <button
      type="button"
      className="btn small"
      aria-label={`继续「${agentName(agent)}」`}
      onClick={() => {
        // It takes the place of 停止, and 停止 its, where the second press falls.
        if (Date.now() - stoppedAt.current < DOUBLE_MS) return
        stoppedAt.current = Date.now()
        onPress?.(undefined)
        void api.resumeAgent(id).catch(act.failed)
      }}
    >
      继续
    </button>
  )
}

/**
 * `agents` in the order they had as this was first drawn, those that came since at the end, and those that left where
 * they were, as last known: nothing moves under the pointer.
 */
function useStanding(agents: readonly AgentAtWork[]): readonly AgentAtWork[] {
  const [last, setLast] = useState(agents)
  const [rows, setRows] = useState(agents)
  if (last === agents) return rows
  const now = [
    ...rows.map((row) => agents.find((a) => a.id === row.id) ?? row),
    ...agents.filter((a) => !rows.some((row) => row.id === a.id)),
  ]
  setLast(agents)
  setRows(now)
  return now
}

function AgentList({
  store,
  agents,
  ended,
  stoppedAt,
  tokens,
  grants,
  changed,
  close,
}: {
  store: Store
  agents: readonly AgentAtWork[]
  ended: readonly TaskResult[]
  stoppedAt: RefObject<number>
  tokens: readonly ListedToken[] | undefined
  grants: readonly ModeAgent[]
  changed(): void
  close(): void
}) {
  const rows = useStanding(agents)
  const builtin = useStore(store, (s) => s.agent)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  // There from the start or not at all, as it would push the rows down.
  const [several] = useState(agents.length > 1)
  // Those long silent take one line from the start; no row changes its height while the list is open.
  const [folded] = useState(() => new Set(agents.filter((a) => a.silent !== undefined).map((a) => a.id)))
  const going = agents.filter((a) => !a.stopped && !a.locked && a.silent === undefined)
  const allAsks = useStore(store, (s) => s.asks)
  const questions = useStore(store, (s) => s.questions)
  // One for another page of the person's is answered there.
  const asks = visibleAsks(pageAsks({ asks: allAsks, joins: [] }), client)
  const now = useNow(agents.some((a) => a.silent !== undefined))
  const manages = useStore(store, (s) => holds(s, s.server ? 'own' : 'admin'))
  const go = (to: Where) => {
    close()
    if (!stayed()) jump(store, to)
  }
  const last = resultsOf(useStore(store, (s) => s.results))
  const toResult = ({ end }: TaskResult) => (
    <button
      type="button"
      className="btn small"
      onClick={() => {
        close()
        openResult(store, end.id)
      }}
    >
      任务结果
    </button>
  )
  return (
    <>
      {several && mayEdit && (
        <div className="at-work-all">
          <button
            type="button"
            className="btn small"
            disabled={!going.length}
            onClick={() => {
              stoppedAt.current = Date.now()
              for (const { id } of going) void api.stopAgent(id).catch(act.failed)
            }}
          >
            全部停止
          </button>
        </div>
      )}
      <ul>
        {rows.map((agent) => {
          const here = agents.some((a) => a.id === agent.id)
          // Nothing of its goes on, so there is nothing to follow or to stop.
          const over = !here || agent.silent !== undefined
          const running = builtin?.running.find((t) => t.turn === agent.id)
          // A check between calls must not link to the card of an earlier edit.
          const progress = !over && progressOf(agent, running)
          const { at, target } = progress ? {} : (agent.step ?? {})
          const away = !over && !agent.stopped && at && AWAY[at]
          const card = progress ? progress.activePicture : !over && !agent.stopped && at === 'canvas' ? target?.id : undefined
          const text = !here ? '已结束' : over ? agent.step && stepText(agent.step, 0) : doingText(agent, running)
          const spent = here ? (turnCosts(builtin, agent.id) ?? agent.spent) : undefined
          const asked = questions.some(({ id }) => id === agent.waiting)
          const moded = mayOwn ? modeAgent(agent, tokens) : undefined
          const ago = here && agent.silent !== undefined && <time>{Math.max(1, Math.floor((now - agent.silent) / 60_000))} 分钟前</time>
          if (folded.has(agent.id))
            return (
              <li key={agent.id} className={over ? 'folded over' : 'folded'}>
                <Who agent={agent} />
                <p>{text}</p>
                {ago}
                {!over && <Stop store={store} agent={agent} stoppedAt={stoppedAt} />}
              </li>
            )
          const detail = progress && <Progress turn={progress} surface="list" />
          return (
            <li key={agent.id} className={over ? 'over' : agent.waiting ? 'waiting' : undefined}>
              <header>
                <Who agent={agent} />
                {agent.waiting !== undefined &&
                  (asked || !over) &&
                  (asked || asks.some((ask) => ask.id === agent.waiting) ? (
                    <button
                      type="button"
                      className="btn small at-work-ask"
                      onClick={() => {
                        close()
                        if (asked) openQuestion(store, agent.waiting!)
                        else store.set({ askFirst: { id: agent.waiting! } })
                      }}
                    >
                      等你回答
                    </button>
                  ) : (
                    <Chip tone="warn">等你回答</Chip>
                  ))}
                {last
                  .filter(({ end }) => end.actor === agent.actor)
                  .map((result) => (
                    <Fragment key={result.end.id}>{toResult(result)}</Fragment>
                  ))}
                {!over && !agent.stopped && (
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => {
                      // Closed first: the press that closes it later would let go again.
                      close()
                      // A page that keeps the window, such as a token shown once, refuses.
                      goTo(store, {}, { around: (move) => void (move() && store.set({ following: agent.id })) })
                    }}
                  >
                    <icon.Eye />
                    跟随
                  </button>
                )}
                {!over && <Stop store={store} agent={agent} stoppedAt={stoppedAt} />}
              </header>
              <div className="at-work-now">
                {agent.task && !agent.stopped && <p className="at-work-task">{agent.task}</p>}
                <div>
                  {card ? (
                    <button
                      type="button"
                      className="link"
                      onClick={() => {
                        close()
                        goTo(store, { card })
                      }}
                    >
                      {detail || text}
                    </button>
                  ) : (
                    detail || <p data-tip={agent.stopped && text}>{text}</p>
                  )}
                  {away && (
                    <button type="button" className="link" onClick={() => go(away)}>
                      在{PLACE_NAMES[away.place as Away]}
                    </button>
                  )}
                  {ago}
                  {!!spent?.length && (
                    <Stat label="本轮" mono>
                      {costsText(spent, false)}
                    </Stat>
                  )}
                </div>
              </div>
              {/* There for one that left too, as it would pull the rows up under the pointer. */}
              {moded && (
                <fieldset disabled={!here}>
                  <ModeControl agent={moded} steady />
                </fieldset>
              )}
            </li>
          )
        })}
        {ended
          .filter(({ end }) => !rows.some(({ actor }) => actor === end.actor))
          .map((result) => (
            <li key={result.end.id} className="folded">
              <Named name={result.end.name ?? '小派'} hue={agentHue(result.end)} />
              <HowEnded word={result.word} tone={result.tone} />
              {toResult(result)}
            </li>
          ))}
        {grants
          .filter(({ id }) => !rows.some((row) => modeAgent(row)?.id === id))
          .map((agent) => (
            <li key={agent.id}>
              <strong>{agent.name}</strong>
              <ModeControl agent={agent} changed={changed} steady />
            </li>
          ))}
      </ul>
      <footer>
        <button type="button" className="btn small" onClick={() => go({ place: 'activity' })}>
          <icon.Clock />
          全部活动
        </button>
        {manages && (
          <button type="button" className="btn small" onClick={() => go(placeAt('external-agents'))}>
            接入与管理
          </button>
        )}
      </footer>
    </>
  )
}

/** Says to a screen reader that an agent began, was stopped or needs an answer, and none of its steps. */
function Told({ agents }: { agents: readonly AgentAtWork[] }) {
  const [said, setSaid] = useState('')
  const before = useRef<ReadonlyMap<string, string> | null>(null)
  useEffect(() => {
    const now = new Map(
      agents.map(
        (a) =>
          [
            a.id,
            `${agentName(a)} ${a.stopped ? (a.stopped.wants ? '想开始新任务' : '已停止') : a.waiting ? '需要你决定' : '开始工作'}`,
          ] as const,
      ),
    )
    const was = before.current
    before.current = now
    // Those already at work as the page opened are shown, not told; nor is one going on after an answer.
    const news = was && [...now].filter(([id, word]) => was.get(id) !== word && (!was.has(id) || !word.endsWith('开始工作')))
    if (news?.length) setSaid(news.map(([, word]) => word).join('，'))
  }, [agents])
  useEffect(() => {
    if (!said) return
    // The same news a second time is read out only if the words went in between.
    const timer = setTimeout(() => setSaid(''), SAID_MS)
    return () => clearTimeout(timer)
  }, [said])
  return (
    // Not a status: that is the page's toasts.
    <span className="sr-only" aria-live="polite">
      {said}
    </span>
  )
}
