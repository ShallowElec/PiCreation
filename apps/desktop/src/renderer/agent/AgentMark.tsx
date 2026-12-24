import { useCallback, useSyncExternalStore, type CSSProperties } from 'react'
import type { Store } from '../store'
import { CountBadge } from '../ui/labels'
import { marksOf } from './marks'
import './agentMark.css'

/** The outline and name of the agent at work at `place`, a card's id or a `filmPiece`, drawn inside what stands for it; nothing while none is. */
export function AgentMark({ store, place }: { store: Store; place: string }) {
  const marks = marksOf(store)
  const mark = useSyncExternalStore(
    useCallback((listener) => marks.listen(place, listener), [marks, place]),
    () => marks.of(place),
  )
  if (!mark) return null
  return (
    <span className={`agent-mark${mark.fading ? ' fading' : ''}`} style={{ '--agent': mark.hue } as CSSProperties}>
      <span className="agent-plate">
        <b>{mark.name}</b> {mark.word}
        {mark.more !== undefined && <CountBadge count={mark.more + 1} />}
      </span>
    </span>
  )
}
