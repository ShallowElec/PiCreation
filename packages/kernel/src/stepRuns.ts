import { existsSync } from 'node:fs'
import { copyFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { equal, type NodeRecord, type ProjectDocument } from '@picreation/core'
import type { Cost, Made, Output as MadeFile } from '@picreation/plugin-api'
import { referencedAssets } from './assetUsage'
import { OWNER } from './auth'
import { drawsAlike, Starting } from './backend'
import type { ContributedStep, NotedMade, StepInput, StepJob } from './editSteps'
import type { PaidRequest, StepFrom } from './keptRuns'
import { storeFiles, storeMedia } from './mediaFiles'
import { requestKey, type About, type Followed, type Paying } from './paid'
import type { Project } from './project'
import type { ProjectEdits } from './projectEdits'
import { askedFor, ownerOf, unpricedOf, type RunCosts, type Told } from './runCosts'
import {
  LOCAL_LANE,
  PluginGone,
  RunFailure,
  type Aside,
  type ExecutionPlan,
  type Lane,
  type Run,
  type RunOrigin,
  type RunQueue,
} from './runs'
import type { SessionBackends } from './session'
import type { StepChoice } from './shared/activity'
import { aiLabel } from './shared/aiLabel'
import { currentResult, pictureToCome, readImage, runRecipe, stepChain, sumCosts, type ImageParams, type Recipe } from './shared/image'
import { kindOf, type MediaAsset } from './shared/media'
import { renamedRecipe, type CurrentIds } from './shared/models'
import { placesShown, stepsShown, type NamedPlaces, type RunPlaces, type ShownPlaces } from './shared/places'
import { worded } from './shared/reason'
import {
  callOf,
  isSame,
  madeAsNow,
  newestOnly,
  resultsOf,
  shown,
  stepsOf,
  stepsToRun,
  usedOf,
  withResults,
  worksAtOnce,
  type Link,
  type Output,
  type Step,
  type StepCallRecord,
  type StepCheck,
  type StepResult,
  type StepsRun,
  type Tool,
} from './shared/steps'
import { agreedCost, beyond, NOTHING, together, unpaid, type Estimate, type StepTerms, type WeighMore } from './spend'

interface StepRunsOptions {
  edits: Pick<ProjectEdits, 'bus' | 'accountNeeded' | 'closed' | 'renameModels' | 'renamedSettings' | 'system' | 'onDisk' | 'startedBy'>
  project: Pick<Project, 'putFile' | 'assetPath' | 'peekAsset'>
  stepTurn(origin: RunOrigin): ((before: NodeRecord, choice: StepChoice) => void) | undefined
  backends: Pick<SessionBackends, 'current' | 'keepPlace' | 'laneOf' | 'named' | 'newRecipe' | 'quoted' | 'shown' | 'steps'>
  costs: Pick<RunCosts, 'paid' | 'charge' | 'ends' | 'weighed' | 'weigh' | 'onOrder'>
  runs: Pick<RunQueue, 'start' | 'has'>
  labelOf(assets: Iterable<string>): Promise<string | undefined>
  estimated(node: string, run: Run, account: string | undefined, shown: ShownPlaces | undefined): void
}

/** Those of `places` that cost nothing: where a step may go that the person was not told goes there. */
export const freeOf = (places: NamedPlaces = {}): NamedPlaces =>
  Object.fromEntries(Object.entries(places).filter(([, place]) => !place.paid))

/** Where the edit steps go of a run that nobody was shown a price for: only where it costs nothing. */
export const NOWHERE: RunPlaces = { tasks: {}, shown: {} }

/** Where each of `steps` goes in a run that goes to `places`, and what the person was told it costs there, for its check. */
const agreed = (steps: Step[], { tasks, shown = {} }: RunPlaces): NonNullable<StepJob['named']> =>
  Object.fromEntries(
    steps.map(({ id }) => {
      const { places, cost = [], hourly } = shown[id] ?? {}
      return [id, { places: { ...tasks, ...placesShown(places) }, cost, hourly }]
    }),
  )

/** What a step's check says it costs. */
const planOf = ({ costs, unpriced = [], hourly = [], shown }: StepCheck): Estimate => ({
  cost: costs,
  unpriced,
  hourly,
  goes: Object.values(placesShown(shown)).map((place) => place.backend),
})

/** Where the step of `check`, made as a run of it starts, goes in a run that goes to `places`. */
function placesOf({ id, shown }: StepCheck, places: RunPlaces): NamedPlaces {
  if (places.shown) return { ...places.tasks, ...placesShown(places.shown[id]?.places) }
  const named = { ...placesShown(shown), ...places.tasks }
  // An agent's generic task quote lacks the step's input count. Keep its destination, but use the step's
  // quote there if the generic check could not give one.
  for (const [task, at] of Object.entries(shown ?? {})) {
    const was = places.tasks[task]
    if (!was?.paid || !at?.paid || was.backend !== at.backend || was.model !== at.model || was.tier !== at.tier) continue
    if (at.paid.calls || (was.paid.untold && at.paid.cost)) named[task] = at
  }
  return named
}

/**
 * Where `request`, of an edit step of a picture made with `recipe`, was sent, for a run that fetches what it made there
 * (`reconnect`). It names no price: that was paid, whatever the platform asks by now.
 */
function sentTo({ to, request }: PaidRequest, { output, model, tier, width, height, duration }: Recipe): NamedPlaces {
  if (!to || !request) return {}
  const card = { output, model, tier, width, height, duration }
  const place = { backend: to.backend, name: to.platform, model: request.model, tier: request.tier, card, paid: {} }
  // A model shown a selection is asked for an edit from words, whichever of these the step makes (`ModelChoice.selection`).
  const tasks =
    request.task === 'instruct-edit'
      ? ['instruct-edit', 'inpaint', 'erase']
      : [request.task ?? (request.mask ? 'inpaint' : 'image-to-image')]
  return Object.fromEntries(tasks.map((task) => [task, place]))
}

/**
 * The edit step under way, what it was charged so far, the paid requests its run ordered or took up, and what the engine
 * calls the budget gate let the step make were weighed at (`StepRuns.#bought`).
 */
interface Bought {
  step: string
  charged: Cost[]
  taken: Set<string>
  calls: Estimate
}

/** The steps of a picture a run goes through, and what the first of them reads (`StepRuns.chainToRun`). */
interface ChainRun {
  p: ImageParams
  input: StepInput
  steps: Step[]
}

/** Reconnecting only collects the existing request; a new run accounts for calls inherited from earlier runs. */
type StepStart = StepTerms & ({ ordered: Estimate; collects?: never } | { collects: true; ordered?: never })

/** How a run goes through a picture's steps (`StepRuns.runChain`). */
interface ChainTerms {
  weighed: Estimate
  ordered?: Estimate | undefined
  named: RunPlaces
  free?: boolean
  collects?: boolean
  more?: WeighMore | undefined
}

/** What of `recipe` an edit step draws with, as its requests are kept with it. */
function drawn({ prompt, negative, model, tier, vae, loras, sampler, scheduler, steps, cfg, shift }: Recipe): StepFrom['recipe'] {
  return { prompt, negative, model, tier, vae, loras, sampler, scheduler, steps, cfg, shift }
}

/** What a step reads of a result, the picture's own or a step's: a picture or a video, by its asset; sound has no edit steps. */
function stepInput(r: MediaAsset): StepInput | null {
  const kind = kindOf(r)
  if (kind === 'audio') return null
  const { duration, fps } = r
  return {
    asset: r.asset,
    kind,
    width: r.width,
    height: r.height,
    ...(duration === undefined ? {} : { duration }),
    ...(fps === undefined ? {} : { fps }),
  }
}

export class StepRuns {
  readonly #o: StepRunsOptions
  /** How often the plugins changed (`pluginsChanged`). */
  #pluginNews = 0
  /** The nodes whose run ended on a plugin that came meanwhile: once they left the queue, their lost jobs go on. */
  readonly #unheard = new Set<string>()
  /**
   * Of each node's run of edit steps, what the step under way was charged so far, until it is stored, and which paid
   * requests that is for, or it waits for (`#payStep`): the others it may take of a run before cost nothing (`#ordered`).
   */
  readonly #bought = new Map<string, Bought>()
  /**
   * The steps each run of edit steps has still to make, by its node, each with what the run's check said it costs, once
   * that is back. One may be current, asked for again (`StepsRun.again`), and one switched off or deleted since counts
   * until its turn, as it may be put back before that.
   */
  readonly #toMake = new Map<string, Map<string, Estimate | undefined>>()
  /**
   * The results the document let go of steps that work at once (`newestOnly`), by picture and step, for an undo or a redo
   * back to the settings that made one to find it again: kept as long as that history is, until the project closes.
   */
  readonly #left = new Map<string, StepResult[]>()

  constructor(options: StepRunsOptions) {
    this.#o = options
  }

  pluginsChanged(): void {
    this.#pluginNews++
  }

  prune(live: ReadonlySet<string>): void {
    for (const of of [this.#bought, this.#toMake]) for (const node of of.keys()) if (!live.has(node)) of.delete(node)
  }

  /** Whether a run that ended is ready to pick up a lost job now that its plugin is back. */
  retry(live: ReadonlySet<string>): boolean {
    const over = [...this.#unheard].filter((node) => !live.has(node))
    for (const node of over) this.#unheard.delete(node)
    return over.length > 0
  }

  taken(node: string): ReadonlySet<string> | undefined {
    return this.#bought.get(node)?.taken
  }

  /**
   * Runs the edit steps of picture `node` that `how` asks for (`stepsToRun`), for `origin`; when that is none, there is
   * nothing to do. `weighed` is what the budget gate weighed them at, which their engine calls use up; what they cost
   * past it is weighed again. Whether a `free` run spends nothing is told by the steps as they are when it starts.
   * `shown` is where the person was told the steps go (`StepCheck.shown`), which the run holds to (`TaskCall.named`),
   * taking the place of a run that waits for an engine where it goes on at once elsewhere (`givesWay`).
   */
  start(node: string, origin?: RunOrigin, { weighed = NOTHING, how = {}, shown, more }: Partial<StepTerms> = {}): void {
    const steps = this.#stepsOf(node, (links) => stepsToRun(links, how))
    if (!steps.length && readImage(this.#o.edits.bus.document.nodes[node])) return
    const plan = () => {
      // What it takes of its last run was weighed at nothing, and yet its engine calls are for that too.
      const ordered = this.#ordered(node, steps, origin?.account)
      return this.#planSteps(node, origin, { weighed, how, ordered, shown, more })
    }
    this.#o.runs.start([node], plan, { kind: 'steps', origin, shown, until: how.until })
  }

  reconnect(request: PaidRequest, node: string, p: ImageParams, step: string): void {
    const { id, origin } = request
    const { recipe } = this.#stepJob(node, p, null, [])
    const shown = { [step]: { places: sentTo(request, recipe), cost: [] } }
    const how: StepsRun = { until: step, again: true }
    const plan = () => this.#planSteps(node, origin, { weighed: NOTHING, how, collects: true, shown })
    this.#o.runs.start([node], plan, { kind: 'steps', origin, until: step })
    // A step that cannot run now ends its run before it asks for anything.
    if (!this.#o.runs.has(node)) this.#o.costs.paid.unfollowed(id)
  }

  estimate(
    node: string,
    account: string | undefined,
    how: StepsRun | undefined,
    shown: ShownPlaces | undefined,
    document: ProjectDocument,
  ): Promise<Told> {
    // Read before the check is awaited, in one step with what the gate reads: each cost is in one place at any moment.
    const due = how ? undefined : this.#toMake.get(node)
    const steps = due ? [...due.keys()] : this.#stepsOf(node, (links) => stepsToRun(links, how), document)
    // The one under way has what it ordered to pay, though the person deleted it meanwhile.
    const making = this.#bought.get(node)?.step ?? []
    const left = new Map(steps.concat(making).map((step) => [step, this.#leftOf(node, step, account, document)]))
    return this.#stepsCost(node, account, shown, left, document)
  }

  afterGeneration(node: string, account: string | undefined, shown: ShownPlaces | undefined, document: ProjectDocument): Promise<Told> {
    const on = this.#stepsOf(node, (links) => links.filter((l) => l.step.on), document)
    return this.#stepsCost(node, account, shown, new Map(on.map((step) => [step, (plan) => plan])), document, true)
  }

  /** The steps of picture `node` that `which` picks, by their ids. */
  #stepsOf(node: string, which: (links: Link[]) => Link[], document = this.#o.edits.bus.document): string[] {
    const p = readImage(document.nodes[node])
    return p ? which(stepChain(p)).map((l) => l.step.id) : []
  }

  /**
   * What is left as of now of what `step` of `node` is planned to cost, in a run for `account`: what it was charged and
   * lost is taken off that, or off what its engine calls came to where that is more, as they may be past its plan. What
   * it waits for at its platform is left in any case, as the calls of a run that was not weighed are not known.
   */
  #leftOf(node: string, step: string, account: string | undefined, document: ProjectDocument): (plan: Estimate) => Estimate {
    const bought = this.#bought.get(node)
    const { charged, calls } = bought?.step === step ? bought : { charged: [], calls: NOTHING }
    const paid = together([{ cost: charged, unpriced: [] }, this.#ordered(node, [step], account, bought?.taken, document)])
    const waits = this.#o.costs.onOrder(node, step)
    return (plan) => {
      const { past: left } = beyond(paid, together([plan, beyond(plan, calls).past]))
      return together([left, beyond(left, waits).past])
    }
  }

  /**
   * What `steps` of `node` were charged for before in a run for `account`, or have at their platform, which the run takes
   * in place of ordering it again (`#payStep`), whether its price is known or not. Of the requests the run has `taken`,
   * what those cost that ended without an answer: they count as open (`openCosts`), and the step may go on without them.
   */
  #ordered(node: string, steps: string[], account = OWNER, taken?: ReadonlySet<string>, document = this.#o.edits.bus.document): Estimate {
    const before = this.#o.costs.paid.all().filter((r) => {
      const { of, status } = r
      if (r.node !== node || ownerOf(r) !== account || of?.kind !== 'step' || !steps.includes(of.step) || !this.asksStill(r, document))
        return false
      if (taken?.has(r.id)) return !r.charged && (status === 'lost' || status === 'unknown')
      return (status === 'made' && !this.isUsed(r, document)) || status === 'lost'
    })
    return {
      cost: before.flatMap(({ status, made, cost }) => (status === 'made' ? made?.cost : cost) ?? []),
      unpriced: before.map(unpricedOf),
    }
  }

  /**
   * What is `left` of what `check` says each of these steps of picture `node` would cost for `account`, up to the
   * first that cannot run, or that stops as it costs more than was `shown`. Of the rest, such as one deleted under its
   * run, it takes what the check of the run under way said, and leaves the others untold; with `anew`, after a run that
   * makes the picture first.
   */
  async #stepsCost(
    node: string,
    account: string | undefined,
    shown: ShownPlaces | undefined,
    left: ReadonlyMap<string, (plan: Estimate) => Estimate>,
    document: ProjectDocument,
    anew?: true,
  ): Promise<Told> {
    // Most pictures have no steps, and a check of none still reads the picture.
    if (!left.size) return { ...NOTHING, untold: false }
    const plans = new Map(this.#toMake.get(node))
    const all = await this.check(node, account, { shown, anew }, document).catch(() => undefined)
    const checks = (all ?? []).filter((c) => left.has(c.id))
    const stop = checks.findIndex((c) => c.blocker)
    const may = stop < 0 ? checks : checks.slice(0, stop)
    for (const c of may) plans.set(c.id, planOf(c))
    const told = [...left].flatMap(([id, of]) => {
      const plan = plans.get(id)
      return plan ? [{ ...plan, ...of(plan) }] : []
    })
    const sum = together(told)
    // A step's failed check comes back as its blocker, so it is as worth making again as one that rejected; and so is one
    // whose plugin or engine still starts.
    const cause = checks[stop]?.cause
    const missed = !all || cause === 'fault' || cause === 'starting'
    return { ...sum, cost: sumCosts(sum.cost), untold: told.length < left.size, missed, asks: { steps: stepsShown(may) } }
  }

  /**
   * What each of picture `node`'s edit steps would do as they are now for `account`, in order, each from the output the
   * one before it would make: why it cannot run, the size it makes, what its engine calls cost and who runs them. What
   * the system said goes to a page, as a failed run's does (`Backends.shown`). With `tool`, the steps up to where it
   * works and then the step it would add, on, whether or not the document has it as a draft; none when the step it works
   * after is gone. With `shown`, as a run started by what a page showed would go (`start`); with `anew`, as they would
   * after a run that makes the picture first (`pictureToCome`).
   */
  async check(
    node: string,
    account: string | undefined,
    { tool, shown: told, anew }: { tool?: Tool | undefined; shown?: ShownPlaces | undefined; anew?: true | undefined } = {},
    document = this.#o.edits.bus.document,
  ): Promise<StepCheck[]> {
    const p = readImage(document.nodes[node])
    if (!p) return []
    const base = currentResult(p)
    let steps = stepsOf(p)
    if (tool) {
      const before = tool.after === null ? 0 : steps.findIndex((s) => s.id === tool.after) + 1
      if (before === 0 && tool.after !== null) return []
      steps = [...steps.slice(0, before), { ...tool.step, on: true }]
    }
    // With another picture, what the steps have made is made again too.
    const made = new Map(
      (anew ? [] : stepChain(p)).flatMap(({ step, fresh, used }) => {
        const input = fresh && used ? stepInput(used) : null
        return input ? [[step.id, input] as const] : []
      }),
    )
    const checks = await this.#o.backends.steps.check({
      ...this.#stepJob(node, p, (anew && pictureToCome(p)) ?? (base ? stepInput(base) : null), steps, document),
      made,
      ...(account === undefined ? {} : { account }),
      ...(told ? { named: agreed(steps, { tasks: {}, shown: told }) } : {}),
    })
    const cut = this.#o.backends.shown ?? ((text: string) => text)
    return checks.map((check) => (check.detail === undefined ? check : { ...check, detail: cut(check.detail) }))
  }

  /**
   * Whether what `request` of an edit step made is among the step's results, which were stored after it came. It is kept
   * until they are on disk, and the step can run once more meanwhile, for others.
   */
  isUsed({ at, of, node = '' }: PaidRequest, document = this.#o.edits.bus.document): boolean {
    const outputs = readImage(document.nodes[node])?.outputs
    return of?.kind === 'step' && resultsOf(outputs?.[of.step]).some((r) => (r.made.at ?? 0) >= at)
  }

  /**
   * Whether the edit step `request` was sent for would run next, reading and drawing with what it did then (`StepFrom`).
   * One that is current by now would too: it may have been run for more results, and what the request makes is one.
   */
  asksStill({ of, node, request }: PaidRequest, document = this.#o.edits.bus.document): boolean {
    const { edits, backends } = this.#o
    const p = node === undefined ? null : readImage(document.nodes[node])
    if (node === undefined || !p || of?.kind !== 'step') return false
    const { input, call, recipe } = of.from
    const link = this.#nextAs(p, of.step, input, call)
    if (!link) return false
    const current: CurrentIds = (kind, id) => backends.current(kind, id)
    if (!recipe || !p.recipe) return !recipe && !p.recipe
    const now = runRecipe(document, node, p.recipe)
    const [before, after] = [renamedRecipe({ ...now, ...recipe }, current), renamedRecipe(now, current)]
    if (!request) return equal(before, after)
    const { kind } = link.step
    const model = current('model', request.model) ?? request.model
    const settings = edits.renamedSettings(kind, link.step.settings, current)
    const fields = Object.entries(backends.steps.contribution(kind)?.settings ?? {})
    const own = fields.some(([key, field]) => field.type === 'model' && settings[key] === model)
    return drawsAlike({ ...request, model }, before, after, own)
  }

  /** Step `id` of picture `p`, when it would be the next to run, current or not, and would read `input` with call `call`. */
  #nextAs(p: ImageParams, id: string, input: string, call: StepCallRecord): Link | undefined {
    const { edits, backends } = this.#o
    const link = stepsToRun(stepChain(p), { until: id, again: true })[0]
    const current: CurrentIds = (kind, model) => backends.current(kind, model)
    const named = ({ kind, settings, version }: StepCallRecord) => [kind, version, edits.renamedSettings(kind, settings, current)]
    return link?.step.id === id && link.input === input && equal(named(callOf(link.step)), named(call)) ? link : undefined
  }

  /** The models the settings of `step` name, one for each field that takes one; '' where it is left to the app. */
  #modelsOf({ kind, settings }: Step): string[] {
    const fields = Object.entries(this.#o.backends.steps.contribution(kind)?.settings ?? {})
    return fields.flatMap(([key, field]) => (field.type === 'model' ? [String(settings[key] ?? '')] : []))
  }

  /** Has the models that `steps` name stay where they go as a run of them for `account` is queued (`Backends.keepPlace`). */
  keepPlaces(steps: Step[], account: string | undefined): void {
    for (const model of steps.flatMap((step) => this.#modelsOf(step))) if (model) this.#o.backends.keepPlace(model, account)
  }

  /**
   * The lane a run of edit steps `steps` waits in, with `account`'s keys: where the models their settings name run,
   * when each step names its models, or the page that started the run `shown` where it goes, and all of them run in one
   * place. Else the kernel's machine's GPU: where a step goes that says neither is picked only as its plugin plans the
   * run, after it is queued.
   */
  lane(steps: Step[], account: string | undefined, shown: ShownPlaces = {}): Lane {
    const { backends } = this.#o
    const lanes = steps.map((step) => {
      const models = this.#modelsOf(step)
      const named = models.filter((m) => m !== '')
      if (models.length && named.length === models.length) return named.map((m) => backends.laneOf(m, account))
      // By the backend named, not its model: that may run elsewhere too, where this step does not go.
      const told = Object.values(shown[step.id]?.places ?? {})
      return told.length ? told.map((place) => (place ? backends.laneOf(place.model, account, place.backend) : LOCAL_LANE)) : [LOCAL_LANE]
    })
    const [first, ...rest] = lanes.flat()
    return first && rest.every((l) => l.id === first.id) ? first : LOCAL_LANE
  }

  /**
   * Puts what paid request `call` of an edit step made into the project, for the step to use now or as it runs again, and
   * writes down what it cost: a step whose later request fails pays for this one all the same, and only once.
   */
  async buy(call: Followed, made: Made, { origin, title, node }: About, late: boolean): Promise<void> {
    const owed = call.owed(made)
    this.#o.costs.charge(origin, title, node, owed.cost, late, owed.entry)
    try {
      const outputs = made.outputs.map(async (o): Promise<MadeFile> => {
        const { asset, poster } = await storeFiles(this.#o.project, o)
        return o.kind === 'video' && poster ? { ...o, file: asset, poster } : { ...o, file: asset }
      })
      call.bought({ ...made, outputs: await Promise.all(outputs) }, late)
    } catch (error) {
      throw call.unstored(error)
    }
  }

  /** What `bought` holds of the project's files, as copies in `dir` for a step to read as if it had just been made. */
  async #unpacked(bought: Made, dir: string): Promise<Made> {
    const copy = async (asset: string) => {
      const from = this.#o.project.assetPath(asset)
      if (!from) throw new Error('这一步之前的结果在项目里找不到了')
      const to = join(dir, basename(from))
      await copyFile(from, to)
      return to
    }
    const outputs = bought.outputs.map(async (o): Promise<MadeFile> => {
      const file = await copy(o.file)
      return o.kind === 'video' && o.poster ? { ...o, file, poster: await copy(o.poster) } : { ...o, file }
    })
    return { ...bought, outputs: await Promise.all(outputs) }
  }

  /**
   * What follows the paid requests edit step `step` of picture `node` makes as it runs `from` what it does. One like a
   * request of the step whose run for the same person ended before it was done, made or still at its platform, is taken
   * from there in place of ordering it again; a run that only `collects` orders none. Each is put down as spent when it
   * is made, and noted in `bought`.
   */
  #payStep(
    node: string,
    step: Pick<ContributedStep, 'id' | 'kind'>,
    from: StepFrom,
    origin: RunOrigin | undefined,
    signal: AbortSignal,
    collects: boolean,
    { charged, taken }: Bought,
  ): Paying {
    const { backends, costs } = this.#o
    const title = backends.steps.contribution(step.kind)?.name ?? step.kind
    const account = origin?.account ?? OWNER
    const before = costs.paid.all().flatMap((r) => {
      const taken = r.node === node && ownerOf(r) === account && ['made', 'sent', 'lost'].includes(r.status)
      const used = r.status === 'made' && this.isUsed(r)
      return taken && !used && r.of?.kind === 'step' && r.of.step === step.id ? [{ ...r, of: r.of }] : []
    })
    return async (to, request, price) => {
      const key = await requestKey(request)
      const same = before.filter((r) => r.of.key === key && r.to?.backend === to.backend)
      // Another seed asks for another picture, unless the step draws one each time it runs: its settings are the same then.
      const known = same.find((r) => r.request?.seed === request.seed) ?? same.find((r) => collects || equal(r.of.from.call, from.call))
      if (known) before.splice(before.indexOf(known), 1)
      else if (collects) throw new Error('这一步还有未生成的部分：重新运行这一步')
      if (known?.made) {
        taken.add(known.id)
        charged.push(...(known.made.cost ? [known.made.cost] : []))
        return { made: await this.#unpacked(known.made, request.dir) }
      }
      const about = { title, node, of: { kind: 'step' as const, step: step.id, key, from }, ...(origin ? { origin } : {}) }
      const call = costs.paid.follow(about, to, request, signal, known, price)
      taken.add(call.id)
      // Weighed at nothing while it counted as open (`#ordered`), it is the run's from here.
      const weighed = costs.weighed(node)
      if (known && !known.charged && weighed) costs.weigh(node, together([weighed, askedFor([known])]))
      return {
        ...call,
        finished: async (answer) => {
          const made = await call.finished(answer)
          // In the same step as the ledger has it.
          charged.push(...(made.cost ? [made.cost] : []))
          await this.buy(call, made, about, signal.aborted)
          return made
        },
      }
    }
  }

  /**
   * What edit `steps` of picture `node`, `p`, read, first `input`, and draw with: its recipe as it runs, its prompt
   * joined with the words of a text that feeds it; an imported picture's, the recipe a new one would get.
   */
  #stepJob<I extends StepJob['input']>(
    node: string,
    p: ImageParams,
    input: I,
    steps: Step[],
    document = this.#o.edits.bus.document,
  ): StepJob & { input: I } {
    const recipe = p.recipe && runRecipe(document, node, p.recipe)
    return { node, input, steps, description: recipe?.prompt ?? '', recipe: recipe ?? this.#o.backends.newRecipe() }
  }

  /**
   * Runs the steps `start` was asked for, each reading the result of the one before, and stores each one's results as
   * they are made, so a later step that fails or is cancelled keeps the earlier ones'. The steps are taken as they are
   * now. A failure names the step it stopped on, the picture that step read and its call, so pages stop showing it as
   * failed once any of those changes.
   */
  #planSteps(
    node: string,
    origin: RunOrigin | undefined,
    { weighed, how: asked, shown, ordered, collects, more }: StepStart,
  ): ExecutionPlan | string {
    // A card that an undo brought back may name its models as they were called before. What a step makes names them as
    // they are now, so the step would be out of date at once.
    this.#o.edits.renameModels()
    const chain = this.chainToRun(node, asked)
    if (typeof chain === 'string') return chain
    this.#toMake.set(node, new Map(chain.steps.map((s) => [s.id, undefined])))
    this.keepPlaces(chain.steps, origin?.account)
    const quoted = this.namedFor(node, origin, shown)?.quoted
    this.#o.costs.weigh(node, weighed)
    const how = { weighed, ordered, more, ...(asked.free ? { free: true } : {}), ...(collects ? { collects } : {}) }
    const run: Run = async (signal, progress, _preview, aside) => {
      try {
        await this.runChain(node, origin, chain, { ...how, named: (await quoted) ?? NOWHERE }, signal, progress, aside)
        if (collects && !signal.aborted) await this.runFree(node, origin, signal, progress, aside)
      } finally {
        for (const r of this.#o.costs.paid.all()) if (r.node === node && r.of?.kind === 'step') this.#o.costs.paid.unfollowed(r.id)
      }
    }
    this.#o.estimated(node, run, origin?.account, shown)
    this.#o.edits.startedBy(node, origin)
    const lane = this.lane(chain.steps, origin?.account, shown)
    return { run, lane, reads: [], agreed: agreedCost(weighed, more) }
  }

  /**
   * Where picture `node`'s edit steps go as a run of it for `origin` is started (`TaskCall.named`), and what they ask
   * there: as the page that started it `shown` the person, and where that has nothing, only places that cost nothing; a
   * run no page started, as an agent's, goes where it would by itself, at what the places' checks tell, which takes a
   * moment. None when no step is on.
   */
  namedFor(node: string, origin: RunOrigin | undefined, shown?: ShownPlaces): { named: RunPlaces; quoted: Promise<RunPlaces> } | undefined {
    const { edits, backends } = this.#o
    const p = readImage(edits.bus.document.nodes[node])
    if (!p?.steps.some((s) => s.on)) return undefined
    const { recipe } = this.#stepJob(node, p, null, [])
    const own = backends.named(recipe, origin?.account)
    if (!shown) return { named: { tasks: own }, quoted: backends.quoted(own, recipe, origin?.account).then((tasks) => ({ tasks })) }
    const named = { tasks: freeOf(own), shown }
    return { named, quoted: Promise.resolve(named) }
  }

  /** The steps of picture `node` that `how` asks for, with the picture and what the first of them reads; or why they cannot run. */
  chainToRun(node: string, how?: StepsRun): ChainRun | string {
    const p = readImage(this.#o.edits.bus.document.nodes[node])
    if (!p) return '这不是图片'
    const links = stepChain(p)
    const steps = stepsToRun(links, how)
    const before = steps[0] ? links.slice(0, links.indexOf(steps[0])) : links
    const first = shown(currentResult(p), before)
    if (!first) return '还没有可编辑的图片'
    const input = stepInput(first)
    if (!input) return '编辑步骤不能用于声音'
    return { p, input, steps: steps.map((l) => l.step) }
  }

  /** Runs the steps of picture `node` that are out of date as far as they are free, for a run nobody weighed them for. */
  async runFree(
    node: string,
    origin: RunOrigin | undefined,
    signal: AbortSignal,
    progress: Parameters<Run>[1],
    aside: Aside,
  ): Promise<void> {
    const chain = this.chainToRun(node)
    if (typeof chain === 'string' || !chain.steps.length) return
    await this.runChain(node, origin, chain, { weighed: NOTHING, named: NOWHERE, free: true }, signal, progress, aside)
  }

  /**
   * Runs `chain` of picture `node` for `origin`, weighed at `weighed` besides what it takes of the run before (`ordered`)
   * and going to `named`, and `free` or not, as `StepsRun` says; once `more` has weighed it again, when that weighs all
   * of it. One that `collects` makes nothing but what its steps were sent before (`reconnect`).
   */
  async runChain(
    node: string,
    origin: RunOrigin | undefined,
    { p, input, steps }: ChainRun,
    { weighed, ordered = NOTHING, named, free = false, collects = false, more }: ChainTerms,
    signal: AbortSignal,
    progress: Parameters<Run>[1],
    aside: Aside,
  ): Promise<void> {
    const { edits, backends, costs } = this.#o
    const { paid } = costs
    // A result records the step as the picture keeps it, so a step whose settings its plugin migrated to run stays current.
    const saved = (id: string): Step => {
      const step = steps.find((s) => s.id === id)
      if (!step) throw new Error(`没有要运行的这一步：${id}`)
      return step
    }
    // What stands on the card as a step's turn comes is what is asked for: it would be out of date at once were it, or a
    // step before it, changed since. That is of the picture the run began on, whichever is chosen by then, as its steps'
    // results come back with it; an imported one was replaced. What was sent before is paid, and fetched whatever stands
    // there; a free run may follow a slider, and shows where that was a moment ago.
    const stands = (id: string): boolean => {
      const now = readImage(edits.bus.document.nodes[node])
      if (collects || !now) return collects
      if (free) return stepsOf(now).some((s) => s.id === id && s.on)
      const current = now.recipe ? now.results.findIndex((r) => r.asset === currentResult(p)?.asset) : now.current
      return !!this.#nextAs({ ...now, current }, id, read, callOf(saved(id)))
    }
    const leftOut = new Set<string>()
    // The step a failure stops on: the first not stored or left out yet, reading what the one before it made.
    let at = 0
    let read = input.asset
    const news = this.#pluginNews
    const taken = new Set<string>()
    const job = this.#stepJob(node, p, input, steps)
    try {
      // A run of steps from here, before its check, which may wait on an engine or the network: the budget gate weighs a
      // run by its kind, and an estimate of making the pictures would count them again now that they are stored.
      const starting = (count: number) => steps[0] && progress({ fraction: 0, step: { id: steps[0].id, index: 0, count } })
      starting(steps.length)
      if (more?.whole) await more.weigh(node, undefined, weighed, signal, aside)
      // Checked once, from the picture it starts on, the chain runs the steps before the first that cannot run and
      // counts only those, as 全部更新 does; it then fails on that step, with its reason. So does one
      // that costs more than the person was shown, as of a larger picture or more of them than there were then.
      const checks = await backends.steps.check({
        ...job,
        ...(origin?.account === undefined ? {} : { account: origin.account }),
        ...(named.shown && !free && !collects ? { named: agreed(steps, named) } : {}),
      })
      // A free run ends before the first that calls an engine or costs anything, or cannot run, and fails nothing: nobody
      // asked for that one now. It stays out of date, for its run button.
      const stop = checks.findIndex((c) => c.blocker !== undefined || (free && (c.runs?.length || c.costs.length || c.waits)))
      const runnable = stop < 0 ? steps : steps.slice(0, stop)
      const planned = Object.fromEntries(checks.map((c) => [c.id, planOf(c)]))
      // What a free run leaves may be held for the person, who is then told what it costs.
      if (!free) this.#toMake.set(node, new Map(runnable.map((s) => [s.id, planned[s.id]])))
      /** Puts down what `step` spent besides its paid requests, each of which is as it is made (`#payStep`). */
      const charge = (step: ContributedStep, spent: Cost[]) => {
        const { charged = [] } = this.#bought.get(node) ?? {}
        const rest = unpaid(spent, charged).filter((c) => c.amount > 0)
        charged.push(...rest)
        costs.charge(origin, backends.steps.contribution(step.kind)?.name ?? step.kind, node, rest)
      }
      if (runnable.length && runnable.length !== steps.length) starting(runnable.length)
      await backends.steps.run(
        { ...job, steps: runnable, input },
        {
          signal,
          progress,
          // Only a single-user session runs steps nobody named, as the kernel's own calls do; those are the owner's.
          origin: origin ?? { actor: 'user' },
          weighed: together([weighed, ordered]),
          planned,
          wanted: ({ id }) => {
            if (stands(id)) return true
            this.#toMake.get(node)?.delete(id)
            leftOut.add(id)
            at++
            return false
          },
          lets: (call, past) => {
            const [bought, at] = [this.#bought.get(node), costs.weighed(node)]
            if (bought) bought.calls = together([bought.calls, call])
            if (at) costs.weigh(node, together([at, past]))
          },
          aside,
          named: Object.fromEntries(checks.map((c) => [c.id, placesOf(c, named)])),
          collects,
          pay: (step) => {
            const bought = { step: step.id, charged: [], taken, calls: NOTHING }
            this.#bought.set(node, bought)
            const from = { input: read, call: callOf(saved(step.id)), recipe: p.recipe && drawn(job.recipe) }
            return this.#payStep(node, step, from, origin, signal, collects, bought)
          },
          store: async (step, made, from, spent, producer) => {
            // A step the engine made spent its cost, even one whose output comes too late to be kept.
            charge(step, spent)
            const kept = saved(step.id)
            const about = {
              input: from,
              // As the picture names its models now, which may have changed while it ran (`renameModels`).
              step: {
                ...callOf(kept),
                settings: edits.renamedSettings(kept.kind, kept.settings, (kind, id) => backends.current(kind, id)),
              },
              ...(spent[0] ? { cost: spent[0] } : {}),
              at: Date.now(),
            }
            const results = await this.#storeResults(made, about, producer)
            const now = readImage(edits.bus.document.nodes[node])
            if (signal.aborted || edits.closed || !now) throw new Error('这次编辑已取消')
            this.#toMake.get(node)?.delete(step.id)
            const output = withResults(now.outputs[step.id], results)
            if (free || !origin?.turn) this.#keepResults(node, now, step, output, origin?.call)
            else this.#storeChoice(node, p, now, step, output, origin)
            this.#bought.delete(node)
            const used = paid.all().filter((r) => r.status === 'made' && r.node === node && r.of?.kind === 'step' && r.of.step === step.id)
            edits.onDisk(() => paid.release(...used.map((r) => r.id)))
            // The settings may have gone back to others while it ran.
            this.bringBack(node)
            const next = stepInput(results[0]) ?? input
            at++
            read = next.asset
            return next
          },
          failed: charge,
        },
      )
      const { id, blocker, cause, detail, retry } = checks[stop] ?? {}
      if (id !== undefined && blocker !== undefined && !free && stands(id))
        throw cause === 'starting' ? new Starting(blocker) : new RunFailure(blocker, { detail, retry })
      for (const s of steps.slice(runnable.length)) leftOut.add(s.id)
    } catch (error) {
      costs.ends(node, signal)
      const failed = steps[at]
      if (!failed) throw error
      const waiting = paid.all().find((r) => r.status === 'sent' && r.node === node && r.of?.kind === 'step' && r.of.step === failed.id)
      const ends = waiting && !signal.aborted ? paid.unfollowed(waiting.id, error) : error
      const { message: why, detail } = worded(ends, edits.accountNeeded)
      const account = origin?.account ?? OWNER
      // Asked for before its plugin was up, a job lost earlier is waited for once that is (`pluginsChanged`). So is one of
      // a step refused for its price, as where the platform came after the page asked: what that orders was paid already.
      const refused = error instanceof RunFailure && error.retry !== undefined && !collects
      if ((error instanceof Starting || refused) && !signal.aborted) {
        for (const r of paid.all())
          if (r.status === 'lost' && r.state !== undefined && r.node === node && ownerOf(r) === account)
            if (r.of?.kind === 'step' && r.of.step === failed.id && (!refused || this.asksStill(r))) paid.keep({ ...r, gone: true })
        // Those it waits for may be there by now, and tell nothing more.
        if (refused || this.#pluginNews !== news) this.#unheard.add(node)
      }
      const kept = (r: PaidRequest) => r.status === 'made' && r.node === node && ownerOf(r) === account && this.asksStill(r)
      // What was paid for is not lost with the plugin: the step takes it as it runs again (`#payStep`).
      const bought = ends instanceof PluginGone && paid.all().some(kept)
      const message = bought ? `${why.replace(/。$/, '')}。已生成的结果已保留，再次运行时直接使用` : why
      const failure = ends instanceof RunFailure ? ends : undefined
      const where = { id: failed.id, input: read, call: callOf(failed) }
      throw new RunFailure(message, {
        fixes: failure?.fixes,
        step: where,
        code: failure?.code,
        detail,
        request: failure?.request,
        retry: failure?.retry,
        instead: failure?.instead,
      })
    }
    // Steps left out that the card still has to make are not left without a word; the first of them says it.
    const now = free ? null : readImage(edits.bus.document.nodes[node])
    const left = now && stepsToRun(stepChain(now)).find((l) => leftOut.has(l.step.id))
    if (left?.input) {
      const step = { id: left.step.id, input: left.input, call: callOf(left.step) }
      throw new RunFailure('其余步骤未运行：图片或步骤已更改', { step, interrupted: true })
    }
  }

  /** The files belong to the project. Only the choice between two delivered results goes into the agent's history. */
  #storeChoice(node: string, start: ImageParams, now: ImageParams, step: ContributedStep, output: Output, origin: RunOrigin): void {
    const store = (next: Output) => this.#keepResults(node, now, step, next, origin.call)
    const remember = this.#o.stepTurn(origin)
    if (!remember || !output.variants) return store(output)
    const link = stepChain(now).find((l) => l.step.id === step.id)
    const previous = link?.used
    if (!link || !previous || !link.step.on || previous.made.step.kind !== step.kind || !this.#o.project.peekAsset(previous.asset))
      return store(output)
    const variants = resultsOf(output)
    const prior = (r: StepResult) => isSame(r, previous) && r.made.input === link.input
    const index = variants.findIndex(prior)
    if (index < 1 || variants.findLastIndex(prior) !== index) return store(output)
    // An upstream step may have changed the input during this very run. Compare choices on the input actually read.
    const started = usedOf(start.outputs[step.id], output.made.input, output.made.step)
    const held = link.input !== output.made.input || !isSame(previous, started) || !equal(callOf(link.step), output.made.step)
    // Only the two choices are retained across slider changes. Other instantaneous previews still expire normally.
    const keep = (result: StepResult): StepResult => ({ ...result, made: { ...result.made, kept: true } })
    const old = keep(variants[index]!)
    const made = keep(variants[0]!)
    variants[index] = old
    variants[0] = made
    store({ ...(held ? old : made), variants })
    if (held) return
    const after = this.#o.edits.bus.document.nodes[node]
    const outputs = (after?.params as ImageParams | undefined)?.outputs
    const kept = outputs?.[step.id]
    if (!after || !kept?.variants || !isSame(made, kept)) return
    const before = { ...outputs, [step.id]: { ...old, variants: kept.variants } }
    const key = ({ asset, made }: StepResult) => ({ asset, ...(made.at !== undefined && { at: made.at }) })
    remember(
      { ...after, params: { ...after.params, outputs: before } },
      { step: step.id, input: made.made.input, before: key(old), after: key(made) },
    )
  }

  /** Has `step` of picture `node`, which is `p` now, keep the results `output` has: of a step that works at once, the newest. */
  #keepResults(node: string, p: ImageParams, step: Pick<Step, 'id' | 'kind'>, output: Output, call?: string): void {
    const c = this.#o.backends.steps.contribution(step.kind)
    const next = c && worksAtOnce(c) ? newestOnly(output, this.#goneBefore(node, p, step.id)) : { output, left: [] }
    const key = `${node} ${step.id}`
    if (next.left.length) this.#left.set(key, [...next.left, ...(this.#left.get(key) ?? [])])
    this.#o.edits.system(node, { outputs: { ...p.outputs, [step.id]: next.output } }, call)
  }

  /** The pictures the steps before `step` of picture `node`, which is `p` now, made and let go of. */
  #goneBefore(node: string, p: ImageParams, step: string): Set<string> {
    const steps = stepsOf(p)
    const before = steps.slice(
      0,
      steps.findIndex((s) => s.id === step),
    )
    const gone = new Set(before.flatMap(({ id }) => (this.#left.get(`${node} ${id}`) ?? []).map((r) => r.asset)))
    for (const { id } of before) for (const { asset } of resultsOf(p.outputs[id])) gone.delete(asset)
    return gone
  }

  /** Gives each step of picture `node` back the result its settings made, where the document let it go (`#left`). */
  bringBack(node: string): void {
    for (const id of stepsOf(readImage(this.#o.edits.bus.document.nodes[node]) ?? { steps: [] }).map((s) => s.id)) {
      const key = `${node} ${id}`
      const left = this.#left.get(key)
      // Read again for each: what one gets back is what the next reads.
      const p = readImage(this.#o.edits.bus.document.nodes[node])
      const link = p && stepChain(p).find((l) => l.step.id === id)
      const result = left && link ? madeAsNow(link, left) : undefined
      if (!p || !link || !result) continue
      this.#left.set(
        key,
        left!.filter((r) => r !== result),
      )
      // Cleaned out as unused meanwhile, its file comes back from the trash; from an emptied one it cannot.
      const file = this.#o.project.assetPath(result.asset)
      if (file && existsSync(file)) this.#keepResults(node, p, link.step, withResults(link.output, [result]))
    }
  }

  /**
   * Puts the files a step made into the project, each as a result made from what `about` says. A video lasts as long as
   * its file does, as one a generation makes. Their AI label is that of the files the step read, which an edit does
   * not take away; else a new one, when `producer` made something new in them.
   */
  async #storeResults(
    made: NotedMade,
    about: Omit<StepResult['made'], 'seed' | 'producer' | 'note'>,
    producer: string | undefined,
  ): Promise<[StepResult, ...StepResult[]]> {
    const read = await this.#o.labelOf([about.input, ...referencedAssets([about.step.settings])])
    const label = read ?? (producer === undefined ? undefined : (id: string) => aiLabel(producer, id))
    const [first, ...rest] = await Promise.all(
      made.outputs.map(async (o) => {
        const media = await storeMedia(this.#o.project, o, label)
        return {
          ...media,
          made: {
            ...about,
            ...(o.seed === undefined ? {} : { seed: o.seed }),
            ...(producer === undefined ? {} : { producer }),
            ...(o.note === undefined ? {} : { note: o.note }),
          },
        }
      }),
    )
    if (!first) throw new Error('插件没有给出结果')
    return [first, ...rest]
  }
}
