import type { ProjectDocument } from '@picreation/core'
import type { RunState } from '@picreation/kernel/shared/api'
import { money, readImage, type Provenance, type Recipe } from '@picreation/kernel/shared/image'
import { stepsOf } from '@picreation/kernel/shared/steps'
import { useRef } from 'react'
import * as act from '../../actions'
import type { ModelPick } from '../../actions'
import { Again, Generate, Stop } from '../../icons'
import { useKeyOf } from '../../registry'
import { StartMenu } from '../../firstRun/start'
import { lostJob, useProjectSpent, useStore, type Store } from '../../store'
import { Stat } from '../../ui/labels'
import { Meter } from '../../ui/meters'
import { useEstimate } from '../hooks/useCheck'
import { useDrawn } from '../prices'
import { Estimate, ReadinessChip, runsFree, useServerRate, waiting, isDone, waitLabel, waitTip } from '../RecipeBar'
import {
  busy,
  chooseModel,
  choosePlace,
  declinedOf,
  lacksOf,
  offTierOf,
  openPlaceFix,
  runAll,
  runnableOf,
  startsFrom,
  stopOf,
  type CardActions,
} from './run'
import { inputShortLabel, useLacking, useRunCheck } from './runCheck'
import { DeclinedMenu, TierMenu, useNeeding } from './RunMenus'
import { cancelLabel, isStopping, isUnanswered, RESTART, RESTART_TIP } from './RunButtons'

/**
 * The inspector's foot while the card of the one picture selected holds its run button: what a run would take and cost,
 * or what keeps it from running, so the inspector says it wherever the button is, and goes to fix it as the button
 * does (`openPlaceFix`), its menu opening here.
 */
export function RunSummary({
  store,
  id,
  recipe,
  made,
  others,
  needing,
}: {
  store: Store
  id: string
  recipe: Recipe
  made: Provenance | undefined
  others: ModelPick[]
  /** Whether its 缺 N 项 menu is open and how to open it, as a run of the description's Enter does. */
  needing: readonly [boolean, (open: boolean) => void]
}) {
  const { blocked, needs, input, refusal, estimated } = useRunCheck(store, id, recipe, made, others)
  const backend = useStore(store, (s) => s.backend)
  const free = runsFree(backend, [recipe.model, ...others.map((o) => o.model)])
  const rate = useServerRate(store, [recipe.model, ...others.map((o) => o.model)])
  const warning = useRef<HTMLSpanElement>(null)
  return (
    <span className="inspector-summary">
      {blocked ? (
        <span ref={warning}>
          <button
            className="card2d-warn"
            data-tip={blocked.reason}
            onClick={() =>
              openPlaceFix(store, blocked, {
                choose: () => choosePlace(store, id),
                model: () => chooseModel(store, id),
                lacking: () => needing[1](true),
              })
            }
          >
            {blocked.label}
          </button>
          {blocked.fix === 'swap' && (
            <DeclinedMenu store={store} anchor={warning} shown={needing} rows={[{ model: recipe.model, ids: [id] }]} />
          )}
          {blocked.fix === 'tier' && <TierMenu store={store} anchor={warning} shown={needing} ids={[id]} />}
          {startsFrom(backend, blocked) && <StartMenu store={store} anchor={warning} shown={needing} />}
        </span>
      ) : input ? (
        <span className="card2d-warn" data-tip={input}>
          {inputShortLabel(input)}
        </span>
      ) : (
        refusal && (
          <span className="card2d-warn" data-tip={refusal.tip}>
            {refusal.label}
          </span>
        )
      )}
      <Estimate estimate={estimated} free={free} rate={rate} />
      {needs && (
        <ReadinessChip
          store={store}
          state={needs}
          shown={needing}
          pictures={() => [id]}
          onUse={() => needs.fill && act.setRecipe(store, id, needs.fill)}
        />
      )}
      <BudgetLeft store={store} />
    </span>
  )
}

/** What is left of the project's budget, in its currency, beside what a run is about to cost; nothing without a budget. */
export function BudgetLeft({ store }: { store: Store }) {
  const budget = useStore(store, (s) => s.preferences.budget)
  const spent = useProjectSpent(store)
  if (!budget) return null
  const inBudget = spent.find((c) => c.currency === budget.currency)?.amount ?? 0
  return (
    <Stat label="本项目预算还剩" mono>
      {money({ amount: Math.max(0, budget.amount - inBudget), currency: budget.currency })}
    </Stat>
  )
}

/** Count audio and video clips in 段, still pictures in 张, mixed runs in 项. */
export function unitOf(doc: ProjectDocument, ids: readonly string[]): string {
  let clips = 0
  for (const id of ids) {
    const output = readImage(doc.nodes[id])?.recipe?.output
    if (output === 'audio' || output === 'video') clips++
  }
  return !clips ? '张' : clips === ids.length ? '段' : '项'
}

/**
 * The run button of several pictures selected, or of a frame's, in the inspector's foot as the one picture's is; while
 * any of them is queued or under way, what the set's run has done and the one button that cancels it all (`SetRun`).
 */
export function RunAll({ store, ids, actions }: { store: Store; ids: string[]; actions: Pick<CardActions, 'select' | 'askPrompt'> }) {
  const runs = useStore(store, (s) => s.runs)
  const going = ids.flatMap((id) => {
    const run = runs.get(id)
    return busy(run) ? [run] : []
  })
  return going.length ? <SetRun store={store} ids={ids} going={going} /> : <RunSet store={store} ids={ids} actions={actions} />
}

/**
 * A set's run while `going`, its runs queued or under way: 排队中 until one starts, then 生成中 with how many of the
 * pictures it goes through are done and a bar of the whole, each one under way counted by its own share done. No
 * estimate, as the one picture's button shows none while it runs. One worded button cancels every run of the set; it
 * says 取消排队, as the one picture's does, only while every run still waits in the app's queue.
 */
function SetRun({ store, ids, going }: { store: Store; ids: readonly string[]; going: (RunState & { state: 'queued' | 'running' })[] }) {
  const doc = useStore(store, (s) => s.doc)
  const runs = useStore(store, (s) => s.runs)
  // Those a run can go through: made from a recipe, or an imported one with edit steps, and any with a run listed, so
  // every run cancelled here is counted; an imported one stays counted once its steps' run ends. One that cannot run
  // here, such as a grid's cell its model does not take, was skipped, so it is not counted until a run of it is.
  const { blocked } = runnableOf(store, ids)
  const counted = ids.filter((id) => {
    const p = readImage(doc.nodes[id])
    return p && (runs.has(id) || ((p.recipe || stepsOf(p).length > 0) && !blocked.includes(id)))
  })
  // Done once it has a result and no run of it waits, goes or has failed.
  const done = counted.filter((id) => {
    const p = readImage(doc.nodes[id])
    return p?.results[p.current] !== undefined && !runs.has(id)
  }).length
  const started = going.filter((r) => r.state === 'running' && !waiting(r))
  const share = started.reduce((sum, r) => sum + (r.state === 'running' ? r.progress : 0), done) / Math.max(counted.length, 1)
  const ending = going.every(isStopping)
  const restart = ending && going.some(isUnanswered)
  const label = ending ? '正在停止' : `全部${cancelLabel(going.find((r) => r.state !== 'queued' && !isStopping(r)) ?? going[0])}`
  return (
    <>
      <span className="inspector-summary">
        {started.length ? (
          <Meter value={share} label="生成中" valueText={`${done}/${counted.length}`} progress />
        ) : (
          <Stat label="排队中" mono>
            {going.length} {unitOf(doc, counted)}
          </Stat>
        )}
      </span>
      <span className="card2d-go">
        <button
          className="card2d-run"
          data-tip={restart ? RESTART_TIP : undefined}
          disabled={ending && !restart}
          onClick={() => (restart ? act.restartEngine() : void act.cancelRuns(store, going))}
        >
          {restart ? <Again /> : <Stop />}
          <span className="card2d-value">{restart ? RESTART : label}</span>
        </button>
      </span>
    </>
  )
}

/**
 * The run button of a set none of whose runs waits or goes: 全部生成, or 全部重新生成 once each has a result, and above it
 * what running them all takes and costs, what is left of the budget, and what any of them lacks, each file or plugin
 * once, whose way forward is taken in every picture that lacks it. Only those that can run here are run, which the
 * button counts (生成 M/N 张, 段 or 项); with none that can, it is greyed and goes to the first one's fix (`runAll`).
 */
function RunSet({ store, ids, actions }: { store: Store; ids: string[]; actions: Pick<CardActions, 'select' | 'askPrompt'> }) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  // `runnableOf` reads the store as it is; the reads above draw the button again as what it reads changes.
  const { runnable, blocked } = runnableOf(store, ids)
  const estimated = useEstimate(store, runnable)
  useDrawn(store, estimated?.said)
  const needing = useNeeding(store, ids, true)
  const key = useKeyOf(store)
  const { lacking, fills } = useLacking(
    store,
    ids.flatMap((id) => {
      const p = readImage(doc.nodes[id])
      return p?.recipe ? [{ id, recipe: p.recipe, made: p.results[p.current]?.made?.provenance }] : []
    }),
  )
  const needs = [...new Map(lacking.flatMap((l) => l.needs).map((n) => [JSON.stringify(n), n])).values()]
  const models = runnable.flatMap((id) => readImage(doc.nodes[id])?.recipe?.model ?? [])
  const free = runsFree(backend, models)
  const rate = useServerRate(store, models)
  const pictures = [...runnable, ...blocked]
  const unit = unitOf(doc, pictures)
  const mixed = runnable.length > 0 && blocked.length > 0
  // As the one picture's button says 重新生成 once it has a result (`runLabel`), so does this one once each of them it
  // runs has, as a finished grid's cells have, whose cells that cannot run never had one.
  const runs = mixed ? runnable : pictures
  const again =
    runs.length > 0 &&
    runs.every((id) => {
      const p = readImage(doc.nodes[id])
      return p?.results[p.current] !== undefined
    })
  // While each it runs has a job that was lost, it only waits for those, as the one picture's button does.
  const requests = useStore(store, (s) => s.openRequests)
  const lost = runs.flatMap((id) => lostJob({ openRequests: requests }, id) ?? [])
  const waits = runs.length > 0 && lost.length === runs.length
  const waited = {
    ...(lost.every(isDone) && { unfetched: true as const }),
    ...(lost.some((r) => r.outdated) && { outdated: true as const }),
  }
  const verb = waits ? waitLabel(waited) : again ? '全部重新生成' : undefined
  const label = mixed ? `${verb ?? '生成'} ${runnable.length}/${runnable.length + blocked.length} ${unit}` : (verb ?? '全部生成')
  // With none that can run, the tip says what keeps the first from running, which a click goes to fix.
  const first = runnable.length ? undefined : blocked[0]
  const stop = first === undefined ? null : stopOf(store, first)
  // A first one whose workflow its server's owner declined opens the way out of each declined one in place of 缺 N 项,
  // one at a 质量 its model has none of, the highest in each such one, and one that waits for an engine or a key while
  // nothing can run, the ways to start.
  const place = stop !== null && stop !== 'lacking' && stop !== 'prompt' && !('input' in stop) ? stop : null
  const declined = place?.fix === 'swap'
  const offTier = place?.fix === 'tier'
  const starts = startsFrom(backend, place)
  const at = useRef<HTMLSpanElement>(null)
  const rows = declined
    ? [
        ...Map.groupBy(
          blocked.filter((id) => declinedOf(store.state, id)),
          (id) => readImage(doc.nodes[id])?.recipe?.model ?? '',
        ),
      ].map(([model, of]) => ({ model, ids: of }))
    : []
  const tip =
    first !== undefined && stop
      ? stop === 'lacking'
        ? `缺 ${lacksOf(store.state, first)} 项：补齐后才能生成`
        : stop === 'prompt'
          ? '先输入提示词'
          : 'input' in stop
            ? stop.input
            : stop.reason
      : `${label}${waits ? `：${waitTip(waited)}` : ''}${blocked.length ? `，跳过 ${blocked.length} ${unit}无法生成的` : ''} ${key('run')}`
  return (
    <>
      <span className="inspector-summary">
        <Estimate estimate={estimated} free={free} rate={rate} />
        {needs.length > 0 && (
          <ReadinessChip
            store={store}
            state={{ needs }}
            shown={[needing[0] && !declined && !offTier && !starts, needing[1]]}
            pictures={(need) => lacking.filter((l) => l.needs.some((n) => JSON.stringify(n) === JSON.stringify(need))).map((l) => l.id)}
            onUse={() => act.setRecipes(store, fills)}
          />
        )}
        <BudgetLeft store={store} />
      </span>
      <span className={`card2d-go${runnable.length ? '' : ' blocked'}`} ref={at}>
        <button
          className="card2d-run"
          aria-description={tip}
          data-tip={tip}
          onClick={() => runAll(store, ids, { select: actions.select, lacking: () => needing[1](true), prompt: actions.askPrompt })}
        >
          {again || waits ? <Again /> : <Generate />}
          <span className="card2d-value">{label}</span>
        </button>
        {declined && <DeclinedMenu store={store} anchor={at} shown={needing} rows={rows} />}
        {offTier && <TierMenu store={store} anchor={at} shown={needing} ids={blocked.filter((id) => offTierOf(store.state, id))} />}
        {starts && <StartMenu store={store} anchor={at} shown={needing} />}
      </span>
    </>
  )
}
