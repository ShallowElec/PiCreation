/**
 * The agents at work, at the right end of the bar: one says its name, what it does, what it spent and 停止; of several,
 * the first of the list, one that waits for an answer before all. It opens on a list of them all. Nothing shows while
 * none is at work.
 */
import type { Place } from '@picreation/core'
import type { AgentAtWork, AgentStep, AgentStopped } from '@picreation/kernel/shared/live'
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import * as act from '../actions'
import { visibleAsks } from '../ask/asks'
import { api, client } from '../bridge'
import { MenuButton } from '../home/MenuButton'
import * as icon from '../icons'
import { goTo } from '../pages'
import { CANVAS, jump, placeAt, PLACE_NAMES, type Away, type Where } from '../places/places'
import { useNow } from '../chrome/settings/Machines'
import { holds, useStore, type Store } from '../store'
import { Chip, CountBadge, Stat } from '../ui/labels'
import { agentHue, agentName } from './marks'
import { costsText } from './receiptText'
import './atWork.css'

/** What came of a stop: 「取消 2 个，1 个已提交给平台、可能仍会计费，保留 5 张」. */
function stopCounts({ cancelled, submitted, unsure, downloads, kept }: AgentStopped): string {
  return [
    cancelled && `取消 ${cancelled} 个`,
    submitted && `${submitted} 个已提交给平台、可能仍会计费`,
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

/** What it does now, in a line: 「移动「灯塔」」. */
export function doingText({ step, stopped, silent, runs }: AgentAtWork): string {
  if (stopped) return stoppedText(stopped)
  if (silent !== undefined) return '一段时间没有动静'
  return step ? stepText(step, runs) : '正在思考'
}

function stepText(step: AgentStep, runs: number): string {
  const name = step.target?.name
  const count = step.id.startsWith('run:') ? runs : (step.more ?? 0) + 1
  // Between two calls it is what it did last, which a call refused or cut short may not have done.
  return `${step.over ? '上一步：' : ''}${step.title}${name ? (name.includes('「') ? name : `「${name}」`) : ''}${count > 1 ? ` 等 ${count} 项` : ''}`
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

export function AtWork({ store }: { store: Store }) {
  const agents = useStore(store, (s) => s.agents)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const following = useStore(store, (s) => s.following)
  // The one followed is the one the page shows.
  const first = agents.find((a) => a.id === following) ?? agents[0]
  const doing = first && (first.stopped ? stopCounts(first.stopped) : doingText(first))
  return (
    <>
      {mayEdit && <Told agents={agents} />}
      {first && (
        <span className="at-work">
          <MenuButton
            look="home-nav-btn at-work-button"
            label={`Agent：${agentName(first)}`}
            tip={false}
            description={doingText(first)}
            menuClass="flyout at-work-list"
            menu={(close) => <AgentList store={store} agents={agents} close={close} />}
          >
            <Who agent={first} />
            {following === first.id && <Chip tone="info">跟随中</Chip>}
            {first.waiting !== undefined && <Chip tone="warn">等你回答</Chip>}
            {/* A bar short of room leaves words out; that it was stopped or fell silent stays. */}
            {first.stopped && (first.stopped.wants ? <Chip tone="warn">想开始新任务</Chip> : <Chip>已停止</Chip>)}
            {first.waiting === undefined && doing && (
              <span className={first.silent !== undefined ? 'at-work-doing' : 'at-work-doing wide-word'}>{doing}</span>
            )}
            {!!first.spent?.length && <span className="at-work-spent ui-mono wide-word">{costsText(first.spent, false)}</span>}
            {agents.length > 1 && <CountBadge count={agents.length} />}
            <icon.ChevronDown />
          </MenuButton>
          {agents.length === 1 && first.silent === undefined && <Stop store={store} agent={first} />}
        </span>
      )}
    </>
  )
}

const Who = ({ agent }: { agent: AgentAtWork }) => (
  <span className="agent-who" style={{ '--agent': agentHue(agent) } as CSSProperties}>
    <i />
    {agentName(agent)}
  </span>
)

/** How long news stays for a screen reader. */
const SAID_MS = 1000
/** Within how long two presses are one double click. */
const DOUBLE_MS = 500

/** 停止, or 继续 for one that was stopped and may go on; nothing for whoever may not. */
function Stop({ store, agent: { id, stopped, locked, actor } }: { store: Store; agent: AgentAtWork }) {
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const stoppedAt = useRef(0)
  if (!mayEdit || locked) return null
  if (!stopped)
    return (
      <button
        type="button"
        className="btn small"
        onClick={() => {
          stoppedAt.current = Date.now()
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
      onClick={() => {
        // It takes the place of 停止, so the second press of a double click falls on it.
        if (Date.now() - stoppedAt.current >= DOUBLE_MS) void api.resumeAgent(id).catch(act.failed)
      }}
    >
      继续
    </button>
  )
}

function AgentList({ store, agents, close }: { store: Store; agents: readonly AgentAtWork[]; close(): void }) {
  const allAsks = useStore(store, (s) => s.asks)
  // One for another page of the person's is answered there.
  const asks = visibleAsks(allAsks, client)
  const now = useNow(agents.some((a) => a.silent !== undefined))
  const manages = useStore(store, (s) => holds(s, s.server ? 'own' : 'admin'))
  const go = (to: Where) => {
    close()
    jump(store, to)
  }
  return (
    <>
      <ul>
        {agents.map((agent) => {
          const { at, target } = agent.step ?? {}
          const away = at && AWAY[at]
          const card = at === 'canvas' ? target : undefined
          // Nothing of its goes on, so there is nothing to follow or to stop.
          if (agent.silent !== undefined)
            return (
              <li key={agent.id} className="silent">
                <Who agent={agent} />
                <p>{agent.step && stepText(agent.step, 0)}</p>
                <time>{Math.max(1, Math.floor((now - agent.silent) / 60_000))} 分钟前</time>
              </li>
            )
          return (
            <li key={agent.id} className={agent.waiting ? 'waiting' : undefined}>
              <header>
                <Who agent={agent} />
                {agent.waiting !== undefined &&
                  (asks.some((ask) => ask.id === agent.waiting) ? (
                    <button
                      type="button"
                      className="btn small at-work-ask"
                      onClick={() => {
                        close()
                        store.set({ askFirst: { id: agent.waiting! } })
                      }}
                    >
                      等你回答
                    </button>
                  ) : (
                    <Chip tone="warn">等你回答</Chip>
                  ))}
                {!agent.stopped && (
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => {
                      // Closed first: the press that closes it later would let go again.
                      close()
                      goTo(store, {})
                      store.set({ following: agent.id, place: CANVAS })
                    }}
                  >
                    <icon.Eye />
                    跟随
                  </button>
                )}
                <Stop store={store} agent={agent} />
              </header>
              {agent.task && <p className="at-work-task">{agent.task}</p>}
              {card && !agent.stopped ? (
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    close()
                    goTo(store, { card: card.id })
                  }}
                >
                  {doingText(agent)}
                </button>
              ) : (
                <p>{doingText(agent)}</p>
              )}
              {away && !agent.stopped && (
                <button type="button" className="link" onClick={() => go(away)}>
                  在{PLACE_NAMES[away.place as Away]}
                </button>
              )}
              {!!agent.spent?.length && (
                <Stat label="已花" mono>
                  {costsText(agent.spent, false)}
                </Stat>
              )}
            </li>
          )
        })}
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
