/**
 * What the panels of a picture's page share: the panel that folds to a bar, and what stands at its foot, the one bright
 * button or, in its place, what stops the run under way, and how far that is.
 */
import { useEffect, useRef, type ReactNode } from 'react'
import * as act from '../actions'
import { mayContinue } from '../chrome/queue'
import { SidePanel } from '../chrome/SidePanel'
import { Again, Film, Picture, Spark, Stop } from '../icons'
import { openPanel } from '../panels'
import { useKeyOf } from '../registry'
import { useStore, type Store } from '../store'
import { Chip, Stat } from '../ui/labels'
import { cancelLabel, isStopping, isUnanswered, RESTART, RESTART_TIP, useStopped } from './CardControls'
import { mediaOf } from './EditLayer'
import { Reason } from './EditReason'
import { useRunStep } from './hooks/useCheck'
import type { EditPage } from './hooks/useEditPage'
import { saidOf } from './prices'
import { aboutSeconds, heldCost, LATE, priceTip, startsInText, statusOf, useQueuePlace, type StepsPrice } from './RecipeBar'
import './editPanel.css'

/** The panel of whatever the page is about, which folds to a bar at the page's top right. */
export function PagePanel({
  store,
  page,
  foot,
  ...parts
}: {
  store: Store
  page: EditPage
  icon?: ReactNode
  name: string
  context?: ReactNode
  menu?: ((close: () => void) => ReactNode) | undefined
  foot?: ReactNode
  action?: ReactNode
  children: ReactNode
}) {
  const folded = useStore(store, (s) => s.inspectorFolded)
  const keys = useKeyOf(store)('inspector')
  return (
    <SidePanel
      label="编辑面板"
      icon={mediaOf(page.doc) === 'video' ? <Film /> : <Picture />}
      fold={{ folded, keys, set: (next) => openPanel(store, 'right', !next) }}
      foot={
        page.elsewhere ? (
          <>
            <Reason store={store} text="已在另一个窗口修改" />
            {foot}
          </>
        ) : (
          foot
        )
      }
      {...parts}
    />
  )
}

/**
 * The bright button, which Ctrl+Enter presses too. Its tip has all that stands round it, which a folded panel leaves
 * out: why it would do nothing (`off`), greyed then, and what a press takes and costs.
 */
export function Bright({
  store,
  icon,
  label,
  keys = 'run',
  about,
  off,
  price,
  onPress,
}: {
  store: Store
  icon: ReactNode
  label: string
  /** The command whose keys press it too. */
  keys?: 'run' | 'putToolAway'
  /** What a press does besides what its word says. */
  about?: string | undefined
  off?: string | undefined
  price?: StepsPrice | null
  onPress(): void
}) {
  const keyOf = useKeyOf(store)
  const tip = [off ?? `${label} ${keyOf(keys)}`, off === undefined && about, price && priceTip(price)].filter(Boolean).join('\n')
  return (
    <button
      className="edit-action"
      data-edit-action
      aria-disabled={off === undefined ? undefined : true}
      aria-description={tip}
      data-tip={tip}
      onClick={() => off === undefined && onPress()}
    >
      {icon}
      {label}
    </button>
  )
}

/** How long, in ms, 停止 takes no press after it came: it stands where the button was, and the end of a double click there is no stop. */
const STOPS_AFTER_MS = 500

/** Stops what is under way, where the bright button was; off while there is nothing to stop yet (no `onStop`). */
export function StopAction({ label = '停止', onStop }: { label?: string; onStop: (() => void) | undefined }) {
  const came = useRef(Infinity)
  useEffect(() => {
    came.current = performance.now()
  }, [])
  return (
    <button
      className="edit-action quiet"
      disabled={!onStop}
      onClick={() => {
        if (performance.now() - came.current >= STOPS_AFTER_MS) onStop?.()
      }}
    >
      <Stop />
      {label}
    </button>
  )
}

/** Stops the run under way, or takes it out of the queue; one held after a restart goes on with the bright button. */
export function BusyAction({ store, page: { run, node } }: { store: Store; page: EditPage }) {
  const held = useStore(store, (s) => run !== undefined && mayContinue(s, run))
  const estimate = heldCost(run)
  if (isUnanswered(run))
    return (
      <span className="edit-actions">
        <button className="edit-action quiet" data-tip={RESTART_TIP} onClick={act.restartEngine}>
          <Again />
          {RESTART}
        </button>
      </span>
    )
  return (
    <span className="edit-actions">
      <StopAction
        {...((run?.state === 'queued' || isStopping(run)) && { label: cancelLabel(run) })}
        onStop={isStopping(run) ? undefined : () => act.stopRun(store, node)}
      />
      {held && (
        <Bright
          store={store}
          icon={<Spark />}
          label={estimate ? `继续 · ${estimate}` : '继续'}
          onPress={() => void act.continueRuns(store, [node], saidOf(run))}
        />
      )}
    </span>
  )
}

/** The button, or for a moment after the person stopped the picture's run, that it stopped. */
export function StoppedOr({ store, id, children }: { store: Store; id: string; children: ReactNode }) {
  const said = useStopped(store, id)
  return said === null ? (
    children
  ) : (
    <span className="edit-action quiet" role="status">
      {said}
    </span>
  )
}

/** How far the run is, with a line of it along the foot's edge, and how long it still takes; or where it waits. */
export function Progress({ store, page: { run, node } }: { store: Store; page: EditPage }) {
  const step = useRunStep(store, node, run)
  const queue = useQueuePlace(store, node)
  const status = statusOf(run, 'fresh', queue, undefined, step)
  if (!status) return null
  const { progress, eta, late, text } = status
  if (progress === undefined)
    return (
      <span className="run-estimate">
        {queue ? (
          <Stat label={text} mono>
            第 {queue.position} 位
          </Stat>
        ) : (
          <span>{text}</span>
        )}
        {queue?.startsIn !== undefined && (
          <Stat label="开始" mono>
            {startsInText(queue.startsIn)}
          </Stat>
        )}
      </span>
    )
  return (
    <Percent label={text} share={progress}>
      {late ? <Chip tone="warn">{LATE}</Chip> : eta === undefined ? <Stat label="状态">{text}</Stat> : null}
      {eta !== undefined && (
        <Stat label="还需" mono>
          {aboutSeconds(eta)}
        </Stat>
      )}
    </Percent>
  )
}

/** How far what is under way is (`share`), as a line along the foot's edge and in figures after what `children` say of it. */
export function Percent({ label, share, children }: { label: string; share: number; children?: ReactNode }) {
  const percent = Math.round(share * 100)
  return (
    <span className="run-estimate">
      <span className="edit-progress" role="progressbar" aria-label={label} aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
        <i style={{ width: `${percent}%` }} />
      </span>
      {children}
      <Stat label="进度" mono>
        {percent}%
      </Stat>
    </span>
  )
}
