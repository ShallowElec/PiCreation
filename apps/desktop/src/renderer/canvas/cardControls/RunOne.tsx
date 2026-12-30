import { freshness, inputEdges, readImage, type ImageParams, type Recipe } from '@picreation/kernel/shared/image'
import { useMemo, useSyncExternalStore } from 'react'
import type { ModelPick } from '../../actions'
import { holds, useStore, type Store } from '../../store'
import { useRunStep } from '../hooks/useCheck'
import type { CardTiers } from '../lod'
import { othersOf, statusOf, useQueuePlace } from '../RecipeBar'
import { RunStatus } from '../RunStatus'
import { busy, choosePlace, runOrFix, type CardActions } from './run'
import { BusyRun, RunGo } from './RunButtons'
import { useNeeding } from './RunMenus'
import { RunSummary } from './RunSummary'

interface Props {
  store: Store
  id: string
  actions: CardActions
  /** The other models it is made with too. */
  also: ModelPick[] | undefined
}

/**
 * The run of picture `id`, the only card selected, in the bar over it while the card is drawn too small for its own
 * controls, as several pictures' is (`RunAll`): its run button with what a run takes and costs, or, while one is under
 * way, how far it is, what else it may do, and its stop.
 */
export function RunOne({ tiers, ...props }: Props & { tiers: CardTiers }) {
  const { store, id } = props
  const tier = useSyncExternalStore(tiers.subscribe, () => tiers.of(id))
  const node = useStore(store, (s) => s.doc.nodes[id])
  const p = useMemo(() => readImage(node), [node])
  const going = useStore(store, (s) => busy(s.runs.get(id)))
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  if (!p || tier === 'full') return null
  if (going)
    return (
      <div className="bar selection-run">
        <Going {...props} stops={mayRun} />
      </div>
    )
  return (
    p.recipe &&
    mayRun && (
      <div className="bar selection-run">
        <Idle {...props} p={p} recipe={p.recipe} />
      </div>
    )
  )
}

function Going({ store, id, actions, stops }: Props & { stops: boolean }) {
  const run = useStore(store, (s) => s.runs.get(id))
  const queue = useQueuePlace(store, id)
  const step = useRunStep(store, id, run)
  return (
    <>
      <RunStatus store={store} status={statusOf(run, 'fresh', queue, undefined, step)} run={run} className="bar-status" />
      {stops && <BusyRun store={store} id={id} run={run} actions={actions} />}
    </>
  )
}

function Idle({ store, id, actions, also, p, recipe }: Props & { p: ImageParams; recipe: Recipe }) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const run = useStore(store, (s) => s.runs.get(id))
  const needing = useNeeding(store, [id], true)
  const made = p.results[p.current]?.made?.provenance
  const others = othersOf(
    also,
    recipe,
    backend,
    inputEdges(doc, id).map((e) => e.role),
  )
  const go = () => runOrFix(store, id, actions, { choose: () => choosePlace(store, id), lacking: () => needing[1](true) })
  return (
    <>
      <RunSummary store={store} id={id} recipe={recipe} made={made} others={others} />
      <RunGo
        store={store}
        id={id}
        recipe={recipe}
        made={made}
        run={run}
        freshness={freshness(doc, id)}
        others={others}
        go={go}
        needing={needing}
      />
    </>
  )
}
