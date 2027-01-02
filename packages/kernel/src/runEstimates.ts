import type { CommandBus, ProjectDocument } from '@picreation/core'
import type { Job } from './backend'
import { byTheHour, dearer, estimate, type Pricing } from './estimate'
import type { KeptRun, KeptRuns } from './keptRuns'
import { forAccount, type PictureJobs } from './pictureJobs'
import type { Project } from './project'
import { askedFor, type RunCosts, type Told } from './runCosts'
import type { Run, RunQueue } from './runs'
import type { SessionBackends } from './session'
import type { RunKind } from './shared/api'
import { readImage, sumCosts, type Recipe, type Result } from './shared/image'
import type { ShownPlaces, ShownPrice } from './shared/places'
import { KernelError } from './shared/rpc'
import type { StepsRun } from './shared/steps'
import { beyond, NOTHING, toCome, together, unpaid, type Estimate, type Making } from './spend'
import { freeOf, type StepRuns } from './stepRuns'
import type { Cost } from '@picreation/plugin-api'

/** What a run's results have cost so far; one run's requests all go to one backend, which charges in one currency. */
export function spentOn(results: Result[]): Cost | undefined {
  return sumCosts(results.flatMap((r) => r.made?.cost ?? []))[0]
}

/**
 * Held run `kept` as the person lets it go, whose press said that making its pictures costs `price` and its edit steps
 * what they were `shown`: it is held to that where nothing held it as it was started, as an agent's run.
 */
export const letGo = (kept: KeptRun, price: ShownPrice | null | undefined, shown: ShownPlaces | undefined): KeptRun => ({
  ...kept,
  ...(kept.told === undefined && price !== undefined ? { told: price } : {}),
  ...(!kept.named?.shown && shown ? { named: { tasks: freeOf(kept.named?.tasks), shown } } : {}),
})

interface RunEstimatesOptions {
  bus: Pick<CommandBus, 'document'>
  project: Pick<Project, 'assetPath'>
  backends: Pick<SessionBackends, 'listed' | 'unpriced' | 'check' | 'starting' | 'platforms'>
  jobs: Pick<PictureJobs, 'job' | 'alternative'>
  steps: Pick<StepRuns, 'estimate' | 'afterGeneration' | 'taken'>
  runs: Pick<RunQueue, 'states' | 'estimated' | 'spent' | 'has' | 'stopping'>
  costs: Pick<RunCosts, 'paid' | 'over' | 'recorded' | 'weighed' | 'onOrder'>
  kept: Pick<KeptRuns, 'list'>
  error: (error: unknown) => void
}

/** What remains to spend, for both budget authorization and the price shown beside a run. */
export class RunEstimates {
  readonly #use: RunEstimatesOptions

  constructor(options: RunEstimatesOptions) {
    this.#use = options
  }

  readonly pricing: Pricing = {
    // A platform that lists no price may charge all the same, and its check may name what.
    priced: (job) => !!this.#use.backends.listed(job)?.prices.length || this.#use.backends.unpriced(job) !== undefined,
    check: (job) => this.#use.backends.check(job, (asset) => this.#use.project.assetPath(asset)),
  }

  /**
   * About what a run of `node` would cost now, for the budget to weigh: making it, by the backend's check times the
   * pictures it makes (with `recipe` in place of its own, for a picture about to be added with `node`'s inputs), and then
   * its edit steps that are on, which the new picture puts out of date (`generate`); its edit steps, the ones `how` asks
   * for, or for its run under way those it still has to make. Steps cost what `checkSteps` says, up to the first that
   * cannot run, where the run stops. For making it, only a priced model is checked, since a check can take seconds (an
   * engine still loading) and a free run cannot take the spend anywhere. Edit steps are always checked: a step may draw
   * on a priced model of its own, whatever the recipe's. A check that fails adds nothing: the run itself reports what
   * goes wrong. Checked as a run for `account` would be, its steps going where the person was `shown` they go
   * (`runSteps`). What a step paid for or ordered before costs nothing more (`StepRuns`); a run under way that only waits
   * for a job costs what the job does, and one called off or over nothing more (`openCosts`). One that would stop now, as
   * the picture costs more than the `price` shown, costs that at most, should it have come down again by the time it is
   * sent; nothing where none was shown. A `held` one keeps to what the person was shown as they started it before `shown`
   * and `price`. It costs what is left of it, which is refused while the place it runs at
   * has yet to say its price; any other run under way costs what was noted of it at least (`#noted`), when a check fails
   * or while a plugin that starts cannot say. A call on a platform that tells no cost is named instead (`Unpriced`).
   */
  async estimate(
    node: string,
    kind: RunKind | 'held',
    account: string | undefined,
    recipe?: Recipe,
    how?: StepsRun,
    shown?: ShownPlaces,
    price?: ShownPrice | null,
    held?: Estimate,
    document?: ProjectDocument,
  ): Promise<Estimate> {
    if (!recipe && (this.#use.costs.over(node) || this.#use.runs.stopping(node))) return NOTHING
    // Read before the check is awaited, though that may tell: a plugin that stops meanwhile fails the check, and ends the
    // run after the gate read what was open.
    const noted = recipe || kind === 'held' ? NOTHING : this.#noted(node, kind, held)
    const starting = this.#use.backends.starting()
    const { untold, missed: _missed, asks: _asks, ...told } = await this.told(node, kind, account, recipe, how, shown, price, document)
    if (!untold && !starting && !this.#use.backends.starting()) return told
    const { past } = beyond(told, noted)
    return { ...told, cost: sumCosts([...told.cost, ...past.cost]), unpriced: [...told.unpriced, ...past.unpriced] }
  }

  /**
   * What the run under way for `node` still costs by what it was weighed at, or by what the queue shows for one nobody
   * weighed, and what its request was noted to cost as it left, for a generation with what it has spent, as its estimate
   * is; but for the requests of its step that ended without an answer, which count as open (`openCosts`).
   */
  #noted(node: string, kind: RunKind, held: Estimate | undefined): Estimate {
    const spent = this.#use.costs.recorded(node)
    const weighed = held ?? this.#use.costs.weighed(node) ?? NOTHING
    const run = this.#use.runs.states().find((r) => r.node === node)
    const shown = run && run.state !== 'failed' && run.cost
    const taken = this.#use.steps.taken(node)
    const lost = this.#use.costs.paid.all().filter((r) => taken?.has(r.id) && !r.charged && (r.status === 'lost' || r.status === 'unknown'))
    const cost = weighed.cost.length || !shown ? toCome(weighed, spent) : unpaid([shown], spent)
    const { past: left } = beyond(askedFor(lost), { cost, unpriced: weighed.unpriced })
    const { past } = beyond(left, this.#use.costs.onOrder(node))
    return {
      cost: [...(kind === 'steps' ? [] : spent), ...left.cost, ...past.cost].filter((c) => c.amount > 0),
      unpriced: [...left.unpriced, ...past.unpriced],
    }
  }

  /** `estimate` by what the places say now, and what they did not (`Told`). */
  async told(
    node: string,
    kind: RunKind | 'held',
    account: string | undefined,
    recipe: Recipe | undefined,
    how: StepsRun | undefined,
    shown: ShownPlaces | undefined,
    price?: ShownPrice | null,
    document = this.#use.bus.document,
  ): Promise<Told> {
    if (kind === 'steps') return this.#use.steps.estimate(node, account, how, shown, document)
    const going = !recipe && this.#use.runs.has(node)
    const kept = going && this.#use.kept.list().find((k) => k.job.node === node)
    // Every generation is kept from when it is queued but one that waits for a job (`#goOn`).
    if (going && !kept) return { ...this.#use.costs.onOrder(node), untold: false }
    if (kind === 'held' && kept && this.#use.backends.starting()) {
      const place = this.#use.backends.platforms.platformOf(kept.job.recipe.model, account)
      if (place === undefined) throw new KernelError('unavailable', '引擎正在启动：稍后再继续')
    }
    const { named, told: said } = kind === 'held' && kept ? letGo(kept, price, shown) : { named: { shown }, told: price }
    const to = named?.shown
    if (kept && !kept.sent && kept.index >= kept.job.recipe.count)
      return this.told(node, 'steps', account, undefined, how, to, undefined, document)
    // One under way is sent as it was queued, whatever its card says now.
    const job = kept
      ? kept.job
      : recipe
        ? this.#use.jobs.alternative(node, account, recipe, document)
        : this.#use.jobs.job(node, account, undefined, document)
    if (typeof job === 'string') return { ...NOTHING, untold: false }
    const asked = forAccount(job, account)
    const stops =
      said !== undefined &&
      this.pricing.priced(asked) &&
      (await dearer(asked, said, (r) => this.pricing.check({ ...asked, recipe: r })).catch(() => null))
    const {
      untold,
      missed,
      asks: making,
      ...made
    }: Making & Told = stops ? { cost: said?.cost ? [said.cost] : [], unpriced: [], untold: false } : await this.makingCost(asked)
    // A picture about to be added has no steps of its own.
    if (recipe) return { ...made, untold }
    const { untold: more, missed: failed, asks: after, ...steps } = await this.#use.steps.afterGeneration(node, account, to, document)
    const all = together([made, steps])
    return {
      ...all,
      cost: sumCosts(all.cost),
      generation: { making: made, steps },
      untold: untold || more,
      missed: missed || failed,
      asks: { ...making, steps: { ...after?.steps } },
    }
  }

  /** What making `job`'s pictures would cost now, or that nobody knows it, and where they would be made. */
  async makingCost(job: Job): Promise<Making & Told> {
    const at = this.#use.backends.listed(job)
    const price = await estimate(job, this.pricing)
    const cost = price?.cost
    const unknown = cost ? undefined : this.#use.backends.unpriced(job)
    // Each picture is a request of its own.
    const requests = job.recipe.count - (job.skip ?? 0)
    return {
      cost: cost ? [cost] : [],
      unpriced: unknown ? Array.from({ length: requests }, () => unknown) : [],
      ...byTheHour(at, requests, cost),
      ...(at ? { at, goes: [at.on] } : {}),
      untold: price !== null && !cost,
      missed: price === undefined,
      ...(price ? { asks: { price, steps: {} } } : {}),
    }
  }

  /**
   * Puts a cost beside a queued `run`: what it has spent, for one kept from before a restart that already made some
   * results, and about what it comes to (`#estimated`). Spend is reported at once, so `run` must be in the queue by then.
   */
  price(kept: KeptRun, run: Run): void {
    const spent = spentOn(kept.results)
    if (spent) this.#use.runs.spent(run, spent)
    this.estimated(kept.job.node, 'generate', run, kept.origin?.account, kept.named?.shown)
  }

  /**
   * Puts beside `run` of `node`, once it can be told, about what all of it costs, its edit steps' with its picture's, as
   * its button said and the budget gate weighs it (`#told`).
   */
  estimated(node: string, kind: RunKind, run: Run, account: string | undefined, shown: ShownPlaces | undefined): void {
    this.told(node, kind, account, undefined, undefined, shown).then((told) => {
      const { steps = {} } = told.asks ?? {}
      const nameless = Object.values(steps).some((s) => !s.cost.length && Object.values(s.places).some((place) => place?.paid))
      const hasSteps = kind === 'steps' || !!readImage(this.#use.bus.document.nodes[node])?.steps.some((s) => s.on)
      // It shows one currency.
      const unpriced = told.cost.length > 1 || told.unpriced.length > 0 || nameless || (hasSteps && !!told.missed)
      if (told.cost.length || unpriced) this.#use.runs.estimated(run, told.cost[0], { unpriced, after: told.generation?.steps.cost[0] })
    }, this.#use.error)
  }
}
