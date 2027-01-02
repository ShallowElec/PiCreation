import type { Cost } from '@picreation/plugin-api'
import { shareOf } from './estimate'
import type { GenerationRuns } from './generation'
import type { GenerationResults } from './generationResults'
import type { KeptRun, KeptRuns, PaidRequest } from './keptRuns'
import type { PaidRequests } from './paid'
import type { ProjectEdits } from './projectEdits'
import { letGo, spentOn, type RunEstimates } from './runEstimates'
import { laneAt, LOCAL_LANE, machineLane, type FailedRun, type Held, type Run, type RunQueue } from './runs'
import type { SessionBackends } from './session'
import { madeFrom, readImage } from './shared/image'
import type { ShownPlaces, ShownPrice } from './shared/places'
import { NOTHING, type Estimate, type WeighMore } from './spend'
import type { StepRuns } from './stepRuns'

/** What asking for a job says while a run of its picture is under way. */
const BUSY = '这张图片正在运行：结束后再试'
/** How long after a check of what a held run costs could not be made it is made again, twice as long each time, and at most. */
const PRICE_AGAIN_MS = 400
const PRICE_AGAIN_MAX_MS = 15_000

/** What is left of `kept` once its card has what it made: a run of its other pictures and its edit steps, not started. */
const restOf = ({ job, index, origin, named, told, press }: KeptRun): KeptRun => ({
  job: { ...job, skip: index },
  results: [],
  index,
  ...(origin ? { origin } : {}),
  ...(named ? { named } : {}),
  ...(told === undefined || index >= job.recipe.count
    ? {}
    : { told: told && shareOf(told, job.recipe.count - index, job.recipe.count - (job.skip ?? 0)) }),
  ...(press === undefined ? {} : { press }),
})

/**
 * A run that is held: its work, whether every place it goes to has said its price, or when they are asked `again`, what
 * its 继续 `said` that it costs, and what the budget gate weighed it at as the person let it go, with how it is weighed again (`more`).
 */
interface HeldRun {
  run: Run
  priced?: boolean
  again?: NodeJS.Timeout
  said?: Estimate
  weighed?: Estimate
  more?: WeighMore | undefined
}

const INTERRUPTED_PAID = '已中断：平台可能已经计费'

/** A remote worker's handover, not a platform order even if the model now runs on one. */
export const machineState = (state: KeptRun['state']): state is { machine: string; key: string } =>
  typeof state === 'object' &&
  state !== null &&
  'machine' in state &&
  typeof state['machine'] === 'string' &&
  'key' in state &&
  typeof state['key'] === 'string'

/** The request kept separately from its generation, if a platform has it. */
export function sentOf({ job, index, sent }: KeptRun, requests: readonly PaidRequest[]): PaidRequest | undefined {
  return sent
    ? requests.find((r) => r.status === 'sent' && r.node === job.node && r.of?.kind === 'generate' && r.of.index === index)
    : undefined
}

/** There is no transition from a restart to a new order, even if the provider may not have received the last one. */
function recoveryOf(kept: KeptRun, requests: readonly PaidRequest[]): 'paused' | 'collect' | 'finished' | FailedRun {
  if (!kept.sent) return 'paused'
  if (kept.state !== undefined) return 'collect'
  const sent = sentOf(kept, requests)
  // The destination selects a plugin; only the job state makes it resume instead of placing a new order.
  if (sent?.to && sent.state !== undefined) return 'collect'
  const { job, index } = kept
  // Only the edit steps were cut off. The picture is whole and its steps will show as out of date.
  if (index >= job.recipe.count) return 'finished'
  const cut =
    sent ?? requests.findLast((r) => r.status === 'unknown' && r.node === job.node && r.of?.kind === 'generate' && r.of.index === index)
  return {
    node: job.node,
    kind: 'generate',
    message: cut || kept.told ? INTERRUPTED_PAID : '已中断：应用关闭时还在生成',
    interrupted: true,
    ...(cut ? { request: cut.id } : {}),
    ...(index ? { partial: { made: index, of: job.recipe.count } } : {}),
  }
}

interface RunRecoveryOptions {
  edits: Pick<ProjectEdits, 'bus' | 'closed' | 'accountNeeded'>
  backends: Pick<SessionBackends, 'laneOf' | 'platforms' | 'starting' | 'running'>
  kept: Pick<KeptRuns, 'set' | 'list' | 'failures' | 'fail' | 'forget' | 'finished' | 'wasCut'>
  paid: Pick<PaidRequests, 'keep' | 'release' | 'all' | 'told'>
  runs: Pick<RunQueue, 'has' | 'add' | 'restore' | 'leave' | 'place' | 'spent' | 'origin' | 'unpause' | 'states' | 'estimated' | 'failures'>
  steps: Pick<StepRuns, 'chainToRun' | 'asksStill' | 'isUsed' | 'reconnect'>
  estimates: Pick<RunEstimates, 'price' | 'told'>
  generation: Pick<GenerationRuns, 'lane' | 'restore' | 'collect' | 'fetch'>
  results: Pick<GenerationResults, 'finishGeneration' | 'placeFor' | 'putBack'>
  error: (error: unknown) => void
}

/** Restores existing work. Only an explicit continuation releases a held run. */
export class RunRecovery {
  readonly #use: RunRecoveryOptions
  /**
   * While `resume` queues the kept runs one by one: a run kept for a node not queued yet is still to be picked up, not
   * done with, so the runs are not forgotten as the queue changes meanwhile.
   */
  #resuming = false
  /** Each node's run that is held (`resume`). */
  readonly #held = new Map<string, HeldRun>()

  constructor(options: RunRecoveryOptions) {
    this.#use = options
  }

  changed(live: ReadonlySet<string>): void {
    // A kept run is done with once its node is neither queued nor running: made, failed or cancelled.
    if (!this.#resuming) this.#use.kept.forget((node) => live.has(node)).catch(this.#use.error)
    this.#use.kept.fail(this.#use.runs.failures()).catch(this.#use.error)
    for (const node of this.#held.keys()) if (!live.has(node)) this.#held.delete(node)
  }

  weighed(node: string): Estimate | undefined {
    return this.#held.get(node)?.weighed
  }

  /**
   * Queues the runs kept from before, to finish what they started, and lists the failures kept from before again. A
   * request a platform has is waited for, as it was paid for already; so is one of an edit step, whose run is not kept.
   * One that may have been sent, which nothing can find again, is not sent again, as a platform may charge for it twice:
   * its run keeps the pictures it made, which were charged as they came, and shows as interrupted, for the person to run
   * again, unless it had made them all. A run that had not started is held (`RunState.paused`) until the person lets it
   * go (`continueRuns`): the app may have been closed to stop it, and on a platform it would spend as the project opens.
   * So is the rest of one that has a request to fetch, once that has come (`GenerationRuns`).
   */
  resume(): void {
    // Read first: each change to the runs below keeps the failures the queue has, which are none yet.
    const failures = this.#use.kept.failures()
    this.#resuming = true
    try {
      for (const made of this.#use.kept.finished()) this.#use.results.putBack(made)
      this.#requeue()
    } finally {
      this.#resuming = false
    }
    for (const failed of failures) if (this.#use.edits.bus.document.nodes[failed.node]) this.#use.runs.restore(failed)
    for (const request of this.#use.paid.all()) {
      const { id, node, status, of, late } = request
      if (status === 'made' && (!this.#use.results.placeFor(request) || (this.#use.steps.isUsed(request) && !late)))
        this.#use.paid.release(id)
      // An edit step's run is not kept, so its card says what became of one the app was stopped on as it left.
      if (this.#use.kept.wasCut(id) && node !== undefined && of?.kind === 'step' && this.#use.steps.asksStill(request)) {
        const { input, call } = of.from
        const step = { id: of.step, input, call }
        this.#use.runs.restore({ node, kind: 'steps', message: INTERRUPTED_PAID, step, until: of.step, interrupted: true, request: id })
      }
      // Without a job identifier there is nothing to reconnect to when the plugin returns.
      if (status === 'sent' && !(node !== undefined && this.#use.runs.has(node))) {
        if (request.state === undefined) this.#use.paid.keep({ ...request, status: 'unknown' })
        else this.#use.paid.keep({ ...request, status: 'lost', gone: true })
      }
    }
  }

  /** Looking for a receipt, waiting for confirmation and continuing it all belong to the same worker. */
  #lane({ job, origin, named, state, told }: KeptRun, held = false) {
    if (told?.video && machineState(state)) return machineLane(state.machine)
    return held
      ? this.#use.backends.laneOf(job.recipe.model, origin?.account)
      : this.#use.generation.lane(job.node, job.recipe.model, origin, named?.shown)
  }

  /** Queues each run kept from before, or lists it as interrupted, as `resume` says. */
  #requeue(): void {
    const requests = this.#use.paid.all()
    for (const kept of this.#use.kept.list()) {
      const recovery = recoveryOf(kept, requests)
      if (recovery === 'paused') {
        // Its card shows what it made before the person decides about the others.
        this.#hold(kept.results.length && this.#use.results.finishGeneration(kept) ? restOf(kept) : kept)
        continue
      }
      if (recovery !== 'collect') {
        const { node } = kept.job
        if (kept.results.length) this.#use.results.finishGeneration(kept)
        this.#use.kept.forget((n) => n !== node).catch(this.#use.error)
        if (recovery !== 'finished' && this.#use.edits.bus.document.nodes[node]) this.#use.runs.restore(recovery)
        continue
      }
      const run = this.#use.generation.restore(kept, {
        kind: 'collect',
        hold: (next, after) => this.#hold(next.sent ? restOf(next) : next, after),
      })
      const { node, recipe, inputs, cast } = kept.job
      // It runs the recipe it was queued with, whose model may not be its picture's now.
      this.#use.runs.add(node, run, this.#lane(kept), kept.origin, madeFrom(recipe, inputs, cast))
      this.#use.estimates.price(kept, run)
    }
  }

  /**
   * Holds `kept`, a run that makes pictures or only runs the edit steps of those made, until the person lets it go; with
   * `after`, the run under way it is the rest of, once that has ended. One with nothing left to do is let go of.
   */
  #hold(kept: KeptRun, after?: Run): void {
    const { job, index, origin } = kept
    const { node, recipe, inputs, cast } = job
    const making = index < recipe.count
    const chain = this.#use.steps.chainToRun(node)
    if (!making && (typeof chain === 'string' || !chain.steps.length)) {
      this.#use.kept.forget((n) => n !== node).catch(this.#use.error)
      return
    }
    if (!this.#use.kept.list().includes(kept)) this.#use.kept.set(kept).catch(this.#use.error)
    const run = this.#use.generation.restore(kept, { kind: 'continue', terms: () => this.#held.get(node) })
    const held: Held = { kind: making ? 'generate' : 'steps', ...(making && index ? { partial: { made: index, of: recipe.count } } : {}) }
    if (after) this.#use.runs.leave(after, run, held)
    else this.#use.runs.add(node, run, this.#lane(kept, true), origin, madeFrom(recipe, inputs, cast), held)
    this.#held.set(node, { run })
    const spent = spentOn(kept.results)
    if (spent) this.#use.runs.spent(run, spent)
    this.#priceHeld()
  }

  /**
   * Puts about what is left of each held run costs beside it, again as plugins start, until every place it goes to has
   * said its price.
   */
  #priceHeld(): void {
    const wait = this.#use.backends.starting() ? undefined : PRICE_AGAIN_MS
    for (const [node, held] of this.#held) if (!held.priced && !held.weighed) void this.#askOf(node, held.run, wait)
  }

  /**
   * Puts beside held `run` of `node` about what is left of it costs, as its 继续 says, and what of that the press carries
   * (`RunState.asks`): not what the run is held to already, nor what that one price leaves out, as it is money of another
   * currency. While a check cannot be made it asks again after `wait`, until the person lets the run go; with none, as
   * while the backends start, one that has started asks again (`#priceHeld`). Meanwhile a run held to what it was started at,
   * which its 继续 lets spend that, says what is known and that the rest is not; any other says no price, as its press
   * would be a yes to that one.
   */
  async #askOf(node: string, run: Run, wait?: number): Promise<void> {
    const told = await this.#use.estimates
      .told(node, 'held', this.#use.runs.origin(node)?.account, undefined, undefined, undefined)
      .catch(() => undefined)
    const held = this.#held.get(node)
    const kept = this.#use.kept.list().find((k) => k.job.node === node)
    // One asked before the answer that settled it knows no more than that.
    if (this.#use.edits.closed || held?.run !== run || held.priced || !kept) return
    const missed = !told || !!told.missed
    if (wait !== undefined && !held.weighed) {
      held.priced = !missed
      clearTimeout(held.again)
      if (missed) held.again = setTimeout(() => void this.#askOf(node, run, Math.min(wait * 2, PRICE_AGAIN_MAX_MS)), wait).unref()
    }
    const places = Object.values(kept.named?.shown ?? {})
    const pays = !!kept.told || places.some((s) => s.cost.length || Object.values(s.places).some((place) => place?.paid))
    if (!told || (!pays && (missed || wait === undefined))) return
    const { untold: _untold, missed: _missed, asks, ...costs } = told
    held.said = costs
    const [cost] = costs.cost
    const unpriced = missed || costs.unpriced.length > 0
    const isSaid = (c: Cost | undefined) => (c ? c.currency === cost?.currency : unpriced)
    const price = kept.told === undefined && asks?.price && isSaid(asks.price.cost) ? asks.price : undefined
    const steps = kept.named?.shown ? [] : Object.entries(asks?.steps ?? {}).filter(([, step]) => step.cost.every(isSaid))
    const carried = price || steps.length ? { ...(price && { price }), steps: Object.fromEntries(steps) } : undefined
    this.#use.runs.estimated(run, cost, { unpriced: unpriced || costs.cost.length > 1, asks: carried })
  }

  /**
   * Lets the held runs of `nodes` go (`resume`), each `weighed` as the budget gate did and again by `more` as it is sent,
   * those `account` started: on a server, a held run of someone else's would spend their money, so it stays held for them.
   * What the press said each costs, its steps in `shown` and its pictures in `prices`, holds one that nothing did (`letGo`).
   * One the gate did not weigh, as a person with no budget pressed, goes on at what its 继续 said: they said yes to that,
   * so what an agent's run costs of it is no reason to ask them again.
   */
  continueRuns(
    nodes: readonly string[],
    account: string | undefined,
    weighed?: Map<string, Estimate>,
    more?: WeighMore,
    { shown = {}, prices = {} }: { shown?: Record<string, ShownPlaces>; prices?: Record<string, ShownPrice | null> } = {},
  ): void {
    const own = nodes.filter((node) => !this.#use.edits.accountNeeded || this.#use.runs.origin(node)?.account === account)
    for (const node of own) {
      const held = this.#held.get(node)
      if (!held || held.weighed) continue
      const at = weighed?.get(node) ?? NOTHING
      this.#held.set(node, { ...held, weighed: at === NOTHING ? (held.said ?? NOTHING) : at, more })
      const kept = this.#use.kept.list().find((k) => k.job.node === node)
      if (kept) this.#use.kept.set(letGo(kept, prices[node], shown[node])).catch(this.#use.error)
    }
    this.#use.runs.unpause(own, (node) => {
      const kept = this.#use.kept.list().find((k) => k.job.node === node)
      return kept && this.#lane(kept)
    })
  }

  /**
   * Names where each held run makes its picture, which nothing knew as it was held before its plugin started. It holds
   * no place in any lane, so the one its edit steps may need is told only once it is let go. A model no plugin offers
   * now, as one that stopped, says nothing of where it runs.
   */
  #placeHeld(): void {
    this.#use.runs.place((node) => {
      const kept = this.#use.kept.list().find((k) => k.job.node === node)
      const lane = kept && this.#lane(kept, true)
      return lane?.id === LOCAL_LANE.id ? undefined : lane
    })
  }

  /**
   * Goes on with the jobs whose plugin is there again, after it stopped under their runs, and with those of an app that
   * did not keep where they went. Called once the project is the one open, too, which an edit step reads its files from.
   */
  pluginsChanged(): void {
    this.#placeHeld()
    this.goOnWhereBack()
  }

  goOnWhereBack(): void {
    for (const request of this.#use.paid.all()) {
      const { to, of, status, gone, node } = request
      if (request.state === undefined) continue
      if (to) {
        if (status !== 'lost' || !gone || !this.#use.backends.platforms.holds(to)) continue
        const steps = node === undefined ? undefined : readImage(this.#use.edits.bus.document.nodes[node])?.steps
        const step = of?.kind === 'step' ? steps?.find((s) => s.id === of.step) : undefined
        if (!step || this.#use.backends.running(step.kind)) this.goOn(request)
        continue
      }
      if (of?.kind !== 'generate') continue
      const known = this.#use.backends.platforms.platformOf(of.job.recipe.model, request.origin?.account)
      if (known === null) this.#use.paid.release(request.id)
      else if (known) this.#use.generation.fetch({ ...request, to: known, status: 'cancelling' }, AbortSignal.abort(new Error('cancelled')))
    }
    // Which of them can be asked about now is what changed.
    if (this.#use.paid.all().length) this.#use.paid.told()
    this.#priceHeld()
  }

  /**
   * Queues a run that waits for the job of `request` and takes what it made; or answers why it cannot. A picture's goes
   * to its card, and an edit step's to the step, whose other requests are not made. The edit steps after it run as far as
   * they are free.
   */
  goOn(request: PaidRequest): string | undefined {
    const { id, node, of, to, origin } = request
    const p = node === undefined ? null : readImage(this.#use.edits.bus.document.nodes[node])
    if (!to || !of || !p || node === undefined) return '原来的卡片已删除：到平台查看'
    if (this.#use.runs.has(node)) return BUSY
    if (of.kind === 'step' && !this.#use.steps.asksStill(request)) return '这个编辑步骤已更改或删除：到平台查看'
    const { gone: _, late: __, ...rest } = request
    // What came after this request is still to make, unless the picture was run or changed since.
    const ended = this.#use.runs.failures().some((run) => run.node === node && run.request === id)
    this.#use.paid.keep({ ...rest, status: 'sent', at: Date.now() })
    if (of.kind === 'generate') {
      const { recipe, inputs, cast } = of.job
      const lane = laneAt({ plugin: to.plugin, cloud: true })
      this.#use.runs.add(
        node,
        (...run) => this.#use.generation.collect(rest, of, ended, ...run),
        lane,
        origin,
        madeFrom(recipe, inputs, cast),
      )
      return undefined
    }
    this.#use.steps.reconnect(request, node, p, of.step)
    return undefined
  }

  /**
   * The runs that quitting ends for good: how many of those under way nothing picks up as the app starts again, and
   * whether a platform may charge for one. A request a platform, a machine or an engine has a job for is waited for
   * again; one that answers with the picture itself comes only to the app that asked. What has not started is held.
   * One for a platform whose plugin says nothing of its requests may be charged for as well.
   */
  endedByQuitting(): { runs: number; billed: boolean } {
    let [runs, billed] = [0, false]
    for (const run of this.#use.runs.states()) {
      if (run.state !== 'running' || run.asking || run.stopping) continue
      const requests = this.#use.paid.all().filter((r) => r.node === run.node)
      const leaving = requests.some((r) => r.status === 'sending')
      const kept = this.#use.kept.list().find((k) => k.job.node === run.node)
      const making = kept && kept.index < kept.job.recipe.count ? kept : undefined
      if (!leaving && (requests.some((r) => r.status === 'sent') || making?.state !== undefined)) continue
      runs++
      billed ||=
        leaving || (making && this.#use.backends.laneOf(making.job.recipe.model, making.origin?.account).id.startsWith('cloud:')) === true
    }
    return { runs, billed }
  }

  /** Of the runs kept, lets go of those on an engine or a machine that were under way, unless the app is `quitting`. */
  keepForNext(quitting: boolean): void {
    const over = new Set<string>()
    for (const kept of this.#use.kept.list()) {
      const { job, index, sent, origin } = kept
      const open = this.#use.paid.all().some((r) => r.node === job.node && r.of?.kind === 'generate' && r.of.index === index)
      if (!sent || open || index >= job.recipe.count) continue
      const { sent: _, ...unsent } = kept
      // With nothing kept of the request it is on, that never left for its platform, so the run is held as one not started.
      if (!machineState(kept.state) && this.#use.generation.lane(job.node, job.recipe.model, origin).id.startsWith('cloud:'))
        this.#use.kept.set(unsent).catch(this.#use.error)
      else if (!quitting) over.add(job.node)
    }
    this.#use.kept.forget((node) => !over.has(node)).catch(this.#use.error)
  }
}
