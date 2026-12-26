import { useEffect, useState } from 'react'
import { Alert } from '../../icons'
import { Said } from '../../said'
import { OVER_STYLE } from '../CardControls'
import type { NotMade } from '../hooks/useDraft'

/**
 * Why the kernel did not make a card, or bring it in, and the one thing that may help: over the foot of its media, or
 * `under` the box of a card of words, which it would cover.
 */
export function NotMadeBand({ notMade, under = false }: { notMade: NotMade; under?: boolean }) {
  const go = notMade.disconnect ?? notMade.retry
  return (
    <div className={under ? 'card2d-under' : 'card2d-over'} style={OVER_STYLE}>
      <div className="card2d-error" role="alert">
        <Alert />
        <span className="card2d-reason" data-tip={notMade.message}>
          {notMade.message}
        </span>
        {/* Pressed while the words are typed on, it leaves them their field until it sends them with the rest. */}
        {go && (
          <button className="chip card2d-retry" onMouseDown={(e) => e.preventDefault()} onClick={go}>
            {notMade.disconnect ? '断开' : '重试'}
          </button>
        )}
        <Said text={notMade.detail} />
      </div>
    </div>
  )
}

/** `NotMadeBand` where the card is too small on screen for its words. */
export const NotMadeDot = ({ notMade: { message } }: { notMade: NotMade }) => (
  <span className="card2d-state dot failed" role="img" aria-label={message} data-tip={message} />
)

/** How long, in ms, the kernel may take to make a new card before the one that stands there says that it does. */
const AT_ONCE_MS = 300

/** Whether the kernel has taken longer than that for a new card that `waits` for it. */
export function useLate(waits: boolean): boolean {
  const [late, setLate] = useState(false)
  useEffect(() => {
    if (!waits) return
    const timer = setTimeout(() => setLate(true), AT_ONCE_MS)
    return () => {
      clearTimeout(timer)
      setLate(false)
    }
  }, [waits])
  return late
}

/**
 * What a card says on its media while the kernel is asked for it, unless the answer comes at once: `words`, or at
 * `compact` a `dot` with them in its tip.
 */
export function MakingBadge({ words = '正在新建', dot = false }: { words?: string; dot?: boolean }) {
  const late = useLate(true)
  const look = 'card2d-state running making'
  return (
    <div role="status">
      {late &&
        (dot ? <span className={`${look} dot`} role="img" aria-label={words} data-tip={words} /> : <span className={look}>{words}</span>)}
    </div>
  )
}
