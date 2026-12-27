import type { AgentTurn } from '@picreation/kernel/shared/agent'
import { turnText } from './receiptText'

type Surface = 'prompt' | 'glance' | 'bar' | 'list' | 'creation'

/** The check count belongs to its turn, not to the last tool reported by the project's live list. */
export function Progress({ turn, surface }: { turn: AgentTurn; surface: Surface }) {
  const { status, inspections = 0 } = turn
  const split = status.indexOf('\n')
  const compact = surface === 'bar' || surface === 'creation' || surface === 'list'
  return (
    <span
      className={compact ? 'agent-brief' : 'agent-status'}
      data-agent-progress={surface}
      data-turn={turn.turn}
      data-inspections={inspections}
      data-tip={compact ? turnText(turn) : undefined}
    >
      <span className="agent-operation">{split < 0 ? status : status.slice(0, split)}</span>
      {split >= 0 && <span className="agent-finding">{status.slice(split)}</span>}
      {inspections > 0 && (
        <span className="agent-checks">
          {compact && split < 0 ? '' : ' · '}连续检查 {inspections} 次
        </span>
      )}
    </span>
  )
}
