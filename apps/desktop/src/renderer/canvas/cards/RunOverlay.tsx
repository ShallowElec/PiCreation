import { previewUrl, type RunState } from '@picreation/kernel/shared/api'
import { money, readImage } from '@picreation/kernel/shared/image'
import { useStore, type Store } from '../../store'
import { isUnanswered } from '../CardControls'
import { useRunStep } from '../hooks/useCheck'
import { LATE, madeCount, overdue, PAUSED, phaseOf, type QueuePlace, startsInText, useQueuePlace, waiting, waitText } from '../RecipeBar'
import { runLook } from '../runLook'
import { Instead } from '../RunStatus'
import type { RunStep } from '../stepState'

interface BadgeProps {
  run: RunState | undefined
  /** The edit step the run is on (`useRunStep`), which it names in place of the engine's phase. */
  step: RunStep | undefined
  queue: QueuePlace | null
  /** What it waits for on this page before it is asked for (`State.starting`). */
  starting: string | undefined
}

/** What `run` costs, as a priced one says wherever it says how far it is. */
const costOf = (run: RunState | undefined): string | null =>
  run?.state !== 'queued' && run?.state !== 'running' ? null : run.cost ? `约 ${money(run.cost)}` : run.unpriced ? '价格未知' : null

/**
 * What a run is doing, or where it waits, on the media's corner; nothing while no run is under way or failed. Its
 * place in the queue is words, 第 2 位, as a round badge would read as a count, such as the ×N of a run that makes
 * `count` pictures, which a run under way shows beside what it is doing.
 */
function RunBadge({ run, step, queue, count, starting }: BadgeProps & { count: number }) {
  const cost = costOf(run)
  const price = cost && <span className="card2d-cost">{cost}</span>
  // Held after a restart, it waits for the person, not for its turn: it has no place in the queue.
  if (run?.state === 'queued' && run.paused)
    return (
      <span className="card2d-state" data-tip={PAUSED}>
        <span>已暂停</span>
        {price}
      </span>
    )
  // One a platform queues is under way in the app's queue, so it has no place in it.
  if (waiting(run))
    return (
      <span className="card2d-state" data-tip={starting && `排队中：${starting}`}>
        <span>{waitText(run)}</span>
        {price}
        {queue && (
          <span className="card2d-eta" data-tip={`排队位置：${queue.position}`}>
            第 {queue.position} 位
          </span>
        )}
        {queue?.startsIn !== undefined && <span className="card2d-eta">{startsInText(queue.startsIn)}开始</span>}
      </span>
    )
  if (run?.state === 'failed')
    return run.interrupted ? (
      <span className="card2d-state waits" data-tip={run.message}>
        <span>{run.message.startsWith('已中断') ? run.message : `已中断：${run.message}`}</span>
      </span>
    ) : (
      <span className="card2d-state failed" data-tip={run.message}>
        失败
      </span>
    )
  if (run?.state !== 'running') return null
  if (run.waits)
    return (
      <span className="card2d-state running waits" data-tip={run.waits.why}>
        <span>{run.waits.why}</span>
        {price}
      </span>
    )
  const left = (step ?? run).etaSeconds
  const eta = left !== undefined && left >= 1 ? Math.ceil(left) : null
  const late = overdue(run, left)
  const made = madeCount(run, count)
  return (
    <span className="card2d-state running">
      <span>{phaseOf(run, step)}</span>
      {made !== undefined && (
        <span className="card2d-eta" data-tip={`数量 ${made}`}>
          ×{made}
        </span>
      )}
      <b>{Math.round(run.progress * 100)}%</b>
      {price}
      {eta !== null && <span className="card2d-eta">约 {eta} 秒</span>}
      {late && <span className="card2d-eta">{LATE}</span>}
    </span>
  )
}

/**
 * The badge of a run at `compact`, where its words, drawn at the world's scale, would be a few px tall: a dot in the
 * state's colour, which says the words in its tip, as a warning in the title row does there.
 */
function RunDot({ run, step, queue, starting }: BadgeProps) {
  if (!run || (run.state !== 'queued' && run.state !== 'running' && run.state !== 'failed')) return null
  const look = runLook(run)
  const state = look === 'running' && waiting(run) ? 'queued' : look
  const said =
    run.state === 'failed'
      ? run.interrupted
        ? run.message
        : `失败：${run.message}`
      : look === 'paused'
        ? PAUSED
        : run.state === 'running' && state !== 'queued'
          ? (run.waits?.why ?? (isUnanswered(run) ? phaseOf(run) : `${phaseOf(run, step)} ${Math.round(run.progress * 100)}%`))
          : `${waitText(run)}${queue ? `：第 ${queue.position} 位` : starting ? `：${starting}` : ''}`
  const tip = [said, costOf(run)].filter(Boolean).join('，')
  return <span className={`card2d-state dot ${state}`} role="img" aria-label={tip} data-tip={tip} />
}

/**
 * The state of picture `id`'s run over its media, on its card and in its focus view alike, as design §3 keeps it always
 * visible: the live preview, the badge, under it what the person may press instead of waiting for an engine to start
 * (`Instead`), clear of the run's stop, and the progress along the bottom. The badge is in words; a `dot` on a card at
 * `compact`; and none on a card too narrow on screen for its title to read (`Drawn`), where the bar alone says it.
 */
export function RunOverlay({
  store,
  id,
  run: last,
  badge = 'words',
}: {
  store: Store
  id: string
  run: RunState | undefined
  badge?: 'words' | 'dot' | null
}) {
  const starting = useStore(store, (s) => s.starting.get(id))
  const run: RunState | undefined = starting === undefined ? last : { node: id, state: 'queued', kind: 'generate' }
  const queue = useQueuePlace(store, id)
  const count = useStore(store, (s) => readImage(s.doc.nodes[id])?.recipe?.count ?? 1)
  const step = useRunStep(store, id, run)
  return (
    <>
      {run?.state === 'running' && run.preview && (
        <img className="card2d-preview" src={previewUrl(id, run.preview)} alt="" draggable={false} />
      )}
      {badge === 'words' && <RunBadge run={run} step={step} queue={queue} count={count} starting={starting} />}
      {badge === 'dot' && <RunDot run={run} step={step} queue={queue} starting={starting} />}
      {badge === 'words' && run?.state === 'running' && run.waits && (
        // On the picture's card, whose click chooses it.
        <span className="card2d-instead" onClick={(e) => e.stopPropagation()}>
          <Instead store={store} id={id} run={run} />
        </span>
      )}
      {(run?.state === 'running' || run?.state === 'queued') && (
        <span className="card2d-progress">
          <i style={{ width: `${run.state === 'running' && !waiting(run) ? Math.round(run.progress * 100) : 0}%` }} />
        </span>
      )}
    </>
  )
}
