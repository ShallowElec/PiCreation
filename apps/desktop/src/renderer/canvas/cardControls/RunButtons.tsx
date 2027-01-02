import type { RunState } from '@picreation/kernel/shared/api'
import { readImage, type Freshness, type Provenance, type Recipe } from '@picreation/kernel/shared/image'
import { useRef, useState, type ReactNode } from 'react'
import * as act from '../../actions'
import type { ModelPick } from '../../actions'
import { Again, Generate, Play, Stop } from '../../icons'
import { mayContinue } from '../../chrome/queue'
import { useKeyOf } from '../../registry'
import { awaitStart, StartMenu } from '../../firstRun/start'
import { holds, useStore, type Store } from '../../store'
import type { ForRun, PicturePlan } from '../engineTime'
import type { useNewCost } from '../hooks/useCheck'
import { runClick, saidOf, useDrawn } from '../prices'
import type { PlaceBlocker } from '../ModelPicker'
import { heldCost, ReadinessChip, useServerRate } from '../RecipeBar'
import { PlaceAction } from './RecipeChips'
import { busy, startsFrom, type CardActions } from './run'
import { estimateText, estimateTip, inputShortLabel, mayCost, timingOf, useRunGo } from './runCheck'
import { DeclinedMenu, TierMenu } from './RunMenus'

/**
 * The one run button of the one picture selected, in its card's control row or, where the card has none, the bar
 * over it: the estimate of every model a run makes it with, the recipe's own and `others`; none while a run is
 * under way. While something keeps the recipe from running the button is greyed and never starts a run: where it runs
 * says so in the estimate's place, and the button goes to fix it (`go`); what it lacks is its 缺 N 项 badge, whose
 * menu gets each and which the button opens, as `needing` does from elsewhere; a backend's refusal says 无法生成.
 */
export function RunGo({
  store,
  id,
  recipe,
  made,
  run,
  freshness,
  others,
  go,
  needing,
  apart,
}: {
  store: Store
  id: string
  recipe: Recipe
  /** Where the current result came from, which tells the files the recipe needs by their hashes. */
  made: Provenance | undefined
  run: RunState | undefined
  freshness: Freshness
  others: ModelPick[]
  go(): void
  /** Whether the 缺 N 项 menu is open and how to open it, for a card whose Enter and 重试 open it too. */
  needing?: readonly [boolean, (open: boolean) => void] | undefined
  apart?: 'all' | 'price' | undefined
}) {
  const said = useRunGo(store, id, recipe, made, run, freshness, others)
  return <RunButton store={store} id={id} run={run} go={go} needing={needing} said={said} apart={apart} />
}

/** The run key still opens the full chooser; only pressing a named target can authorize a location. */
function WhereToRun({ store, model, stop, go, ...context }: ForRun & { store: Store; model: string; stop: PlaceBlocker; go(): void }) {
  return (
    <span className="card2d-go blocked" data-choose-place>
      <PlaceAction store={store} model={model} look="card2d-run" {...context}>
        <button type="button" className="card2d-run" aria-description={stop.reason} data-tip={stop.reason} onClick={runClick(store, go)}>
          <Generate />
          <span className="card2d-warn">{stop.label}</span>
        </button>
      </PlaceAction>
    </span>
  )
}

/**
 * RunGo's button, from what `said` of it (`useRunGo`). On a card its estimate stands `apart`, before it: whatever it
 * says (`all`), or only a price (`price`) on one that is closed, whose button tells the time in its tip.
 */
export function RunButton({
  store,
  id,
  run,
  go,
  needing,
  said,
  apart,
}: {
  store: Store
  id: string
  run: RunState | undefined
  go(): void
  needing?: readonly [boolean, (open: boolean) => void] | undefined
  said: ReturnType<typeof useRunGo>
  apart?: 'all' | 'price' | undefined
}) {
  const { blocked, needs, input, inputLabel, refusal, stop, label, about, estimate, paid, timing } = said
  const own = useState(false)
  const shown = needing ?? own
  const key = useKeyOf(store)
  const at = useRef<HTMLSpanElement>(null)
  const model = useStore(store, (s) => readImage(s.doc.nodes[id])?.recipe?.model)
  const starts = useStore(store, (s) => startsFrom(s.backend, blocked))
  const studio = useStore(store, (s) => holds(s, 'edit') && !!readImage(s.doc.nodes[id])?.recipe?.creation?.studio)
  const stopped = useStopped(store, id)
  const ordering = useStore(store, (s) => s.starting.has(act.comparisonOf(id)))
  const lacking = needs && `缺 ${needs.needs.length} 项：补齐后才能生成`
  const declined = blocked?.fix === 'swap'
  const offTier = blocked?.fix === 'tier'
  // A run that stops at a step says where, as 全部更新 on the picture's page does, so its time is not taken for all of them.
  const stops = stop ? `；「${stop.name}」${stop.tip}` : ''
  const tip = blocked?.reason ?? lacking ?? input ?? refusal?.tip ?? `${label}${about}${stops} ${key('run')}`
  if (busy(run)) return null
  if (stopped) return <Stopped said={stopped} />
  if (ordering) return <Stopped said="生成中" icon={<Generate />} />
  if (!studio && blocked?.fix === 'choose' && model !== undefined)
    return <WhereToRun store={store} model={model} node={id} stop={blocked} go={go} />
  const button = (
    <span className={`card2d-go${blocked || needs || inputLabel ? ' blocked' : ''}`} ref={at}>
      <button
        className="card2d-run"
        data-may-charge={said.charge || undefined}
        aria-description={tip}
        data-tip={tip}
        onClick={
          studio && (needs || blocked || input || refusal)
            ? () => store.set({ studio: { id } })
            : needs || declined || offTier || starts
              ? () => shown[1](true)
              : runClick(store, go)
        }
      >
        {label === '生成' ? <Generate /> : <Again />}
        {blocked?.fix !== 'choose' && !inputLabel && <span className="card2d-value">{label}</span>}
        {!apart && estimate && <span className="card2d-estimate">{estimate}</span>}
        {/* What it lacks is said beside it, and is why the check fails too. */}
        {(blocked || inputLabel || (refusal && !needs)) && (
          <span className="card2d-warn">{blocked ? blocked.label : (inputLabel ?? refusal?.label)}</span>
        )}
      </button>
      {needs && !studio && (
        <ReadinessChip
          store={store}
          state={needs}
          shown={shown}
          pictures={() => [id]}
          onUse={() => needs.fill && act.setRecipe(store, id, needs.fill)}
        />
      )}
      {declined && model !== undefined && <DeclinedMenu store={store} anchor={at} shown={shown} rows={[{ model, ids: [id] }]} />}
      {offTier && <TierMenu store={store} anchor={at} shown={shown} ids={[id]} />}
      {starts && <StartMenu store={store} anchor={at} shown={shown} />}
    </span>
  )
  if (!estimate || !apart || (apart === 'price' && !paid)) return button
  return (
    <>
      <Estimate text={estimate} timing={timing} />
      {button}
    </>
  )
}

/** What a run takes or costs, before its button, with why it takes that long in the tip. */
function Estimate({ text, timing }: { text: string; timing: string | undefined }) {
  return (
    <span className="card2d-estimate" data-tip={timing} aria-description={timing}>
      {text}
    </span>
  )
}

/**
 * The run button of a new picture not made yet: 生成 with what a run of `recipe` takes and costs (`cost`), or, while
 * `blocked`, what keeps it from running. `go` makes it, or goes to the fix. The fix may be its menu, open while
 * `menu` says: the way out of a workflow its server's owner declined (DeclinedMenu), whose 换成默认模型 puts the model in
 * by `put`, or, while nothing at all can run, the ways to start (StartMenu), whose start the card then waits on to run.
 * On the empty canvas the estimate stands before the button (`apart`), which is `wordless`, and dimmed, until there are
 * words to make the picture from.
 */
export function DraftGo({
  store,
  recipe,
  draft,
  cost,
  blocked,
  issue,
  go,
  menu,
  put,
  apart,
  wordless,
  keyless,
}: {
  store: Store
  recipe: Recipe
  draft?: PicturePlan
  cost: ReturnType<typeof useNewCost>
  blocked: PlaceBlocker | null
  issue?: string | null | undefined
  apart?: boolean
  /** That it has no words to be made from, or what to do about that. */
  wordless?: boolean | string
  /** Ctrl+Enter does not press it. */
  keyless?: boolean
  go(): void
  menu: readonly [boolean, (open: boolean) => void]
  put(model: string): void
}) {
  const backend = useStore(store, (s) => s.backend)
  const models = [recipe.model, ...(cost?.said.copies ?? []).map((c) => c.model)]
  const rate = useServerRate(store, models)
  const key = useKeyOf(store)
  const at = useRef<HTMLSpanElement>(null)
  if (blocked?.fix === 'choose')
    return <WhereToRun store={store} model={recipe.model} draft={draft ?? { recipe, sockets: [] }} stop={blocked} go={go} />
  const inputLabel = !blocked && issue ? inputShortLabel(issue) : null
  const estimated = blocked || inputLabel ? null : cost
  const unknownCost = !!estimated?.unpriced
  const estimate = estimateText(estimated, unknownCost)
  const tip =
    blocked?.reason ??
    (inputLabel ? issue : null) ??
    (typeof wordless === 'string' ? wordless : null) ??
    `生成${estimateTip(estimated, unknownCost, rate)}${keyless ? '' : ` ${key('run')}`}`
  const took = estimate && <Estimate text={estimate} timing={timingOf(estimated)} />
  // useNewCost waits only for checks of models that may charge, including a comparison copy.
  const charge = !keyless && !wordless && !blocked && !issue && (!cost || mayCost(backend, models, cost, rate))
  return (
    <>
      {apart && took}
      <span className={`card2d-go${blocked || inputLabel ? ' blocked' : ''}`} ref={at}>
        <button
          className="card2d-run"
          data-may-charge={charge || undefined}
          aria-label={blocked?.reason ?? (inputLabel ? issue : null) ?? '生成'}
          aria-description={tip}
          data-tip={tip}
          disabled={!!wordless}
          onClick={runClick(store, go)}
        >
          <Generate />
          {!inputLabel && <span className="card2d-value">生成</span>}
          {(blocked || inputLabel) && <span className="card2d-warn">{blocked ? blocked.label : inputLabel}</span>}
          {!apart && took}
        </button>
        {blocked?.fix === 'swap' && (
          <DeclinedMenu store={store} anchor={at} shown={menu} rows={[{ model: recipe.model, ids: [] }]} put={put} />
        )}
        {startsFrom(backend, blocked) && <StartMenu store={store} anchor={at} shown={menu} started={(ask) => awaitStart(store, ask)} />}
      </span>
    </>
  )
}

/** What picture `id`'s run buttons say in their place for a moment after the person stopped its run (`act.stopRun`). */
export const useStopped = (store: Store, id: string): string | null =>
  useStore(store, (s) => (busy(s.runs.get(id)) ? null : (s.stopped.get(id)?.said ?? null)))

/**
 * A stopped run's word in its run button's place, greyed, which a second click of the stop does nothing on; or, with
 * its `icon`, that of one just ordered.
 */
export function Stopped({ said, icon = <Stop /> }: { said: string; icon?: ReactNode }) {
  return (
    <span className="card2d-go blocked">
      <span className="card2d-run" role="status">
        {icon}
        <span className="card2d-value">{said}</span>
      </span>
    </span>
  )
}

/**
 * What cancelling `run` does, as its button says: one that waits leaves the queue, one under way stops, and one held
 * after a restart, which waits for no turn, is cancelled.
 */
export const cancelLabel = (run: RunState | undefined): string =>
  run?.state === 'queued' ? (run.paused ? '取消' : '取消排队') : isStopping(run) ? '正在停止' : '停止生成'

/** Whether `run` was called off and has yet to end, as a platform takes its time to say so: there is nothing more to stop. */
export const isStopping = (run: RunState | undefined): boolean => run?.state === 'running' && !!run.stopping

/** What the button of a run whose engine has not stopped (`RunState.unanswered`) says, and what else its press does. */
export const RESTART = '重新启动引擎'
export const RESTART_TIP = '引擎中的其他任务也会中断'

/** Whether `run` was called off, and its engine does not answer that. */
export const isUnanswered = (run: RunState | undefined): boolean => run?.state === 'running' && !!run.unanswered

/**
 * The controls of `run`, which waits or is under way, in its run button's place, worded, as a bare stop sign could be
 * read as clearing the description or closing a panel: its stop, and for one held after a restart that the page may let
 * go (`mayContinue`), 继续 before a stop sign that cancels it, as its run button is then.
 */
export function BusyRun({ store, id, run, actions }: { store: Store; id: string; run: RunState | undefined; actions: CardActions }) {
  const held = useStore(store, (s) => run !== undefined && mayContinue(s, run))
  const estimate = heldCost(run)
  const said = saidOf(run)
  useDrawn(store, held ? said : null)
  const go = () => void act.continueRuns(store, [id], said)
  if (held)
    return (
      <span className="card2d-go">
        <button
          className="card2d-run"
          data-may-charge={(run?.state === 'queued' && (run.unpriced || !!run.cost?.amount || !!run.asks?.price?.hourly)) || undefined}
          data-tip={estimate ? `继续，预计${estimate}` : undefined}
          onClick={runClick(store, go)}
        >
          <Play playing={false} />
          <span className="card2d-value">继续</span>
          {estimate && <span className="card2d-estimate">{estimate}</span>}
        </button>
        <button className="card2d-icon" aria-label={cancelLabel(run)} data-tip={cancelLabel(run)} onClick={() => actions.cancel(id)}>
          <Stop />
        </button>
      </span>
    )
  if (isUnanswered(run))
    return (
      <span className="card2d-go">
        <button className="card2d-run" data-tip={RESTART_TIP} onClick={act.restartEngine}>
          <Again />
          <span className="card2d-value">{RESTART}</span>
        </button>
      </span>
    )
  return (
    <span className="card2d-go">
      <button className="card2d-run" disabled={isStopping(run)} onClick={() => actions.cancel(id)}>
        <Stop />
        <span className="card2d-value">{cancelLabel(run)}</span>
      </button>
    </span>
  )
}
