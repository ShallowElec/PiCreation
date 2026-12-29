import type { AgentTurn } from '@picreation/kernel/shared/agent'
import { createContext, useContext, type ReactNode } from 'react'
import { useNow } from '../chrome/settings/Machines'
import { useStore, type Store } from '../store'
import { activity, turnText } from './receiptText'

type Surface = 'prompt' | 'glance' | 'bar' | 'list' | 'creation'

const Clock = createContext(0)

/** The dock and the bar share one clock. Only their elapsed labels subscribe to its ticks. */
export function ProgressClock({ store, children }: { store: Store; children: ReactNode }) {
  const ticking = useStore(store, (s) => s.agent?.running.some((t) => t.waitingSince !== undefined) ?? false)
  const now = useNow(ticking)
  return <Clock value={now}>{children}</Clock>
}

function Elapsed({ since, compact }: { since: number; compact: boolean }) {
  const now = useContext(Clock)
  const seconds = Math.max(0, Math.floor((now - since) / 1000))
  return (
    <span className="agent-elapsed" role="timer">
      {compact ? '' : ' · '}已等 {seconds} 秒
    </span>
  )
}

/** The check count belongs to its turn, not to the last tool reported by the project's live list. */
export function Progress({ turn, surface }: { turn: AgentTurn; surface: Surface }) {
  const status = activity(turn)
  const paused = turn.pause === 'paused' || turn.stopping
  const inspections = paused ? 0 : (turn.inspections ?? 0)
  const split = status.indexOf('\n')
  const operation = split < 0 ? status : status.slice(0, split)
  const compact = surface === 'bar' || surface === 'creation' || surface === 'list'
  return (
    <span
      className={compact ? 'agent-brief' : 'agent-status'}
      data-agent-progress={surface}
      data-turn={turn.turn}
      data-inspections={inspections}
      data-tip={compact ? turnText(turn) : undefined}
    >
      <span className="agent-operation">{turn.activePicture ? <strong>{operation}</strong> : operation}</span>
      {split >= 0 && <span className="agent-finding">{status.slice(split)}</span>}
      {!paused && turn.waitingSince !== undefined && <Elapsed since={turn.waitingSince} compact={compact} />}
      {inspections > 0 && (
        <span className="agent-checks">
          {compact && split < 0 ? '' : ' · '}连续检查 {inspections} 次
        </span>
      )}
    </span>
  )
}
