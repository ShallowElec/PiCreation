import { randomUUID } from 'node:crypto'
import { equal, type ProjectDocument } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { Unsubmitted, type GenerateHooks, type Job, type Runner } from './backend'
import { dearer, stoppedWords } from './estimate'
import type { GenerationResults } from './generationResults'
import type { KeptRun, KeptRuns, PaidRequest } from './keptRuns'
import type { About, Followed } from './paid'
import { drawingOf, forAccount, videoKey, type PictureJobs } from './pictureJobs'
import type { ProjectEdits } from './projectEdits'
import type { RunCosts } from './runCosts'
import { spentOn, type RunEstimates } from './runEstimates'
import { machineState, sentOf } from './runRecovery'
import {
  LOCAL_LANE,
  orEnded,
  originAccount,
  RunFailure,
  Unwatched,
  type Aside,
  type ExecutionPlan,
  type Lane,
  type Run,
  type RunOrigin,
  type RunQueue,
} from './runs'
import type { SessionBackends } from './session'
import { inputEdges, isSettingNode, madeFrom, madeNow, readImage, sendable, shownAsset, sumCosts, type Recipe } from './shared/image'
import { dearerWords, offerOfAll, priceOf, type JobCheck, type RunPlaces, type ShownPlaces, type ShownPrice } from './shared/places'
import { because, worded } from './shared/reason'
import { shotAt } from './shared/shotPlaces'
import { hasPicture, shotShows } from './shared/shots'
import type { Step } from './shared/steps'
import { agreedCost, beyond, NOTHING, together, unpaid, type Estimate, type GenerationTerms, type WeighMore } from './spend'
import { NOWHERE, type StepRuns } from './stepRuns'

/** A held run reads the terms of the owner's confirmation only when it gets its turn. */
type RecoveredStart =
  | { kind: 'continue'; terms: () => { weighed?: Estimate; more?: WeighMore | undefined } | undefined }
  | { kind: 'collect'; hold: (kept: KeptRun, after: Run) => void }

type GenerationStart = { kind: 'fresh'; weighed: Estimate; quoted?: Promise<RunPlaces>; more?: WeighMore } | RecoveredStart

const unitOf = ({ recipe }: Job): string => (recipe.output === 'image' ? '张' : '段')

/** `kept`'s job as it runs: for the account that started it, which is kept once with the run, as its origin's. */
const forRun = ({ job, origin }: KeptRun): Job => forAccount(job, origin?.account)

/** The sources the job will read at execution, not those connected after its price was checked. */
function sourcesOf(job: Job): string[] {
  const reads: string[] = []
  for (const { node } of job.inputs) if (!isSettingNode(node)) reads.push(node)
  return reads
}

/** Keep the order asked except for dependencies. An unpriced job is built only once the queue admits it. */
export function upstreamFirst(doc: ProjectDocument, nodes: string[], jobs?: ReadonlyMap<string, Job | string>): string[] {
  if (nodes.length < 2) return nodes
  const left = new Set(nodes)
  const order: string[] = []
  const visit = (node: string): void => {
    // Remove on entry so even a cycle in a damaged document terminates.
    if (!left.delete(node)) return
    const job = jobs?.get(node)
    if (typeof job === 'object') {
      for (const input of job.inputs) if (!isSettingNode(input.node)) visit(input.node)
    } else {
      for (const { edge } of inputEdges(doc, node)) visit(edge.from.node)
    }
    order.push(node)
  }
  nodes.forEach(visit)
  return order
}

/** A deleted source keeps its queued picture. A source still there must still show a picture. */
function atStart(doc: ProjectDocument, kept: KeptRun, record: (from: ReturnType<typeof madeFrom>) => void): KeptRun {
  const { job } = kept
  const inputs = job.inputs.map((i) => (doc.nodes[i.node] && !isSettingNode(i.node) ? { ...i, asset: shownAsset(doc, i.node) } : i))
  // Even a failure belongs to the inputs as read, not the ones the job was queued with.
  record(madeFrom(job.recipe, inputs, job.cast))
  const sent = sendable(doc, inputs)
  if (typeof sent === 'string') throw new Error(sent)
  const { drawing, ...rest } = job
  return { ...kept, job: { ...rest, inputs: [...sent], ...drawingOf(doc, job.recipe, sent, drawing) } }
}

/** A production cap has no price leeway. Check the engine's last quote and the plugin's actual sending notice. */
function withinQuote(limit: Cost | undefined, cost: Cost | undefined, count = 1): void {
  if (!limit || !cost || cost.currency !== limit.currency || !(cost.amount >= 0 && cost.amount * count <= limit.amount))
    throw new RunFailure('生成价格未知或超过本次确认的额度，未提交')
}

/** Both automatic recovery and explicit reconnection may fetch only the one request already submitted. */
function executeGeneration(
  runner: Runner,
  job: Job,
  mode: GenerationStart['kind'],
  hooks: GenerateHooks & { from: NonNullable<GenerateHooks['from']> },
): Promise<void> {
  if (mode !== 'collect') return runner.generate(job, hooks)
  const { index, state } = hooks.from
  if (state === undefined) throw new Error('已中断：找不到原来的生成请求')
  return runner.generate({ ...job, recipe: { ...job.recipe, count: index + 1 } }, hooks)
}

interface GenerationRunsOptions {
  edits: Pick<ProjectEdits, 'bus' | 'closed' | 'accountNeeded' | 'startedBy' | 'renameModels'>
  backends: Pick<SessionBackends, 'priceable' | 'listed' | 'blocked' | 'keepPlace' | 'laneOf' | 'platforms' | 'newRecipe' | 'offering'>
  runner: Runner
  kept: Pick<KeptRuns, 'list' | 'set'>
  runs: Pick<RunQueue, 'madeFrom' | 'spent' | 'where' | 'latest' | 'cancel' | 'states'>
  costs: Pick<RunCosts, 'paid' | 'charge' | 'charged' | 'restore' | 'weigh' | 'ends'>
  steps: Pick<StepRuns, 'keepPlaces' | 'lane' | 'namedFor' | 'chainToRun' | 'runChain' | 'runFree' | 'buy'>
  jobs: Pick<PictureJobs, 'job' | 'prepare'>
  estimates: Pick<RunEstimates, 'price' | 'pricing' | 'makingCost'>
  results: Pick<GenerationResults, 'storePaid' | 'finishGeneration' | 'finish' | 'placeFor'>
  alongside: (work: Promise<unknown>) => void
  error: (error: unknown) => void
}

/** Builds one queue entry per admitted picture and owns the lifetime of its backend calls. */
export class GenerationRuns {
  readonly #use: GenerationRunsOptions
  /** The pictures whose run under way may have sent a request, as the first it was to send costs no more than was shown (`#agree`). */
  readonly #agreed = new Set<string>()
  /** By press, the last stop of one of its pictures for its price, which the next waits for (`#stopTogether`). */
  readonly #stops = new Map<string, Promise<unknown>>()
  constructor(options: GenerationRunsOptions) {
    this.#use = options
  }

  /**
   * The lane a generation of `node` with `model` waits in: where `model` runs, and its edit steps that are on, which the
   * generation goes on to (`#generate`), run there too (`StepRuns.lane`); a run that would use two places waits for the
   * kernel's machine's GPU.
   */
  lane(node: string, model: string, origin: RunOrigin | undefined, shown?: ShownPlaces): Lane {
    const lane = this.#use.backends.laneOf(model, origin?.account)
    const steps = this.#stepsOn(node)
    return steps.length === 0 || this.#use.steps.lane(steps, origin?.account, shown).id === lane.id ? lane : LOCAL_LANE
  }

  #stepsOn(node: string): Step[] {
    return readImage(this.#use.edits.bus.document.nodes[node])?.steps.filter((s) => s.on) ?? []
  }

  plan(node: string, origin: RunOrigin | undefined, terms: Partial<GenerationTerms>, press: string | undefined): ExecutionPlan | string {
    const job = terms.jobs?.get(node) ?? this.#use.jobs.job(node, origin?.account)
    if (typeof job === 'string') return job
    const blocked = this.#use.backends.blocked(job.recipe, origin?.account)
    if (blocked) return blocked
    this.#use.backends.keepPlace(job.recipe.model, origin?.account)
    this.#use.steps.keepPlaces(this.#stepsOn(node), origin?.account)
    const { more } = terms
    const weighed = terms.weighed?.get(node) ?? NOTHING
    const shown = terms.shown?.[node]
    let told = terms.prices?.[node]
    // The agent's anonymous speech estimate is a ceiling, even if the app closes before the script is sent.
    if (job.recipe.speech && told === undefined) {
      const cost = weighed.generation?.making.cost[0]
      told = cost ? { cost } : null
    }
    const places = this.#use.steps.namedFor(node, origin, shown)
    const kept: KeptRun = {
      job,
      results: [],
      index: job.skip ?? 0,
      ...(origin ? { origin } : {}),
      ...(places ? { named: places.named } : {}),
      ...(told === undefined ? {} : { told, ...(press === undefined ? {} : { press }) }),
      ...(terms.missing && { missing: true as const }),
    }
    this.#keep(kept)
    this.#use.costs.weigh(node, weighed)
    const run = this.#generate(kept, { kind: 'fresh', weighed, quoted: places?.quoted, more })
    this.#use.estimates.price(kept, run)
    this.#use.edits.startedBy(node, origin)
    const lane = this.lane(node, job.recipe.model, origin, shown)
    return { run, lane, reads: sourcesOf(job), agreed: agreedCost(weighed, more) }
  }

  /** Ends the run of `kept`, whose turn has come, when its shot needs it no more. One whose request is out is paid for already. */
  #leaveOut({ missing, sent, job: { node } }: KeptRun, signal: AbortSignal): void {
    if (!missing || sent) return
    const running = this.#use.runs.states().flatMap((run) => (run.state === 'running' ? [run.node] : []))
    if (!hasPicture(this.#use.edits.bus.document, node, new Set(running))) return
    this.#use.runs.cancel(node)
    signal.throwIfAborted()
  }

  /** What it made before the restart was charged as it was stored. */
  restore(kept: KeptRun, mode: RecoveredStart): Run {
    this.#use.costs.restore(kept)
    return this.#generate(kept, mode)
  }

  /**
   * Makes a job's pictures from where `kept` got to, keeping each step on disk, and adds them to its node at the end;
   * then runs the node's edit steps that are on (`generate`), with their part of `weighed` and what the pictures left.
   * A `fresh` run, one just queued, reads again as it starts the pictures its inputs show and tells the queue so
   * (`RunQueue.madeFrom`), failing when one whose source is still there is no longer a picture; one picked up after a
   * restart keeps its job. One picked up with a request to fetch, which a restart cut off, makes nothing after that but
   * the steps that are free, and leaves the rest held (`RunRecovery`). What the places of its edit steps ask comes as `quoted`.
   * `more` weighs it once more then: all of it, or what it costs past `weighed` once its place or the prices listed there
   * have changed (`WeighMore.whole`). One that was held is weighed as it is let go (`continueRuns`).
   */
  #generate(start: KeptRun, mode: GenerationStart): Run {
    let kept = start
    const fresh = mode.kind === 'fresh' ? mode : undefined
    const known = fresh?.quoted?.then((named) => {
      // One cancelled meanwhile is kept no more.
      const still = this.#use.kept.list().includes(kept)
      kept = { ...kept, named }
      if (still) this.#keep(kept)
    })
    const run: Run = async (signal, progress, preview, aside) => {
      const held = mode.kind === 'continue' ? mode.terms() : undefined
      const { weighed: at = NOTHING, more } = fresh ?? held ?? {}
      this.#leaveOut(kept, signal)
      // Kept again as the person let it go, with what they were shown then.
      if (held) kept = this.#use.kept.list().find((k) => k.job.node === kept.job.node) ?? kept
      const { making, steps }: NonNullable<Estimate['generation']> = at.generation ?? { making: NOTHING, steps: at }
      if (fresh && !kept.job.bound) {
        kept = atStart(this.#use.edits.bus.document, kept, (from) => this.#use.runs.madeFrom(run, from))
        this.#keep(kept)
      }
      const account = originAccount(kept.origin)
      // Before the run counts as sent, so the app closing meanwhile leaves the whole of it for the next start. What it
      // keeps names the photo, as its results do, which the picture's lines are compared with.
      const asked = forRun(kept)
      const preparing = mode.kind === 'collect' && asked.drawing ? undefined : this.#use.jobs.prepare(asked, account, signal, progress)
      const job = !preparing
        ? asked
        : await preparing.catch((error: unknown) => {
            // One picked up after a restart may have a job at its platform, which is then left there.
            const sent = sentOf(kept, this.#use.costs.paid.all())
            throw sent ? this.#use.costs.paid.unfollowed(sent.id, error) : error
          })
      // Until nothing it is sent at has changed since it was weighed: an answer, and the place in the queue after it, may
      // take as long as the wait before.
      for (let agreed = more?.whole ? undefined : making; more;) {
        // While it waited its platform may have gone away and come back with another price, or its model may run elsewhere.
        await this.#use.backends.priceable(job, signal)
        // Cancelled while it was weighed, it is not sent.
        signal.throwIfAborted()
        // What was agreed to is the place with the prices it lists. What a run is expected to cost there moves by itself, as
        // a server's does with every picture it ends, and a check can fail; neither is a reason to ask again.
        // A platform may price only some capabilities, such as references, without listing a price for its default.
        if (agreed && (agreed.at?.prices.length || !agreed.cost.length) && equal(this.#use.backends.listed(job), agreed.at)) break
        const now = await this.#use.estimates.makingCost(job)
        if (agreed) {
          const { past } = beyond(agreed, now)
          if (past.cost.length || past.unpriced.length) await more.weigh(job.node, together([agreed, steps]), past, signal, aside)
          else if (equal(this.#use.backends.listed(job), now.at)) break
          agreed = now
        } else {
          agreed = now.unpriced.length && equal(now.at, making.at) ? making : now
          await more.weigh(job.node, undefined, together([agreed, steps]), signal, aside)
        }
      }
      // Getting it ready, and an answer to what it costs, can take long.
      this.#leaveOut(kept, signal)
      // The queue calls a run when it starts it, so each request's time counts from then or from the last one stored.
      // A monotonic clock, because the wall clock can step back mid-request and give a negative time.
      let since = performance.now()
      kept = { ...kept, sent: true }
      this.#keep(kept)
      const { index: first, state, origin, told, press } = kept
      const sent = sentOf(kept, this.#use.costs.paid.all())
      const machine =
        !sent && told?.video && machineState(state) ? { id: state.machine, on: told.video.on, collect: mode.kind === 'collect' } : undefined
      // A platform order is fetched as sent, even if the person has since picked another version.
      const clip = !sent && mode.kind !== 'collect' ? told?.video : undefined
      const video = state === undefined ? clip : undefined
      // A saved machine key need not have reached its worker. Verify it only if it still needs a new order.
      const verifyVideo = clip && ((job: Job, backend: string) => this.#verifyVideo(run, clip, job, backend))
      if (video) this.#verifyVideo(run, video, job)
      let call: Followed | undefined
      const capped = job.bound || job.recipe.speech
      let quoted: Cost | undefined
      let ordered = -1
      /** How many of its results came after it was called off. */
      let unseen = 0
      try {
        await executeGeneration(this.#use.runner, job, mode.kind, {
          signal,
          ...(verifyVideo && { verifyVideo }),
          ...(told?.video && { serverRate: told.hourly?.rate ?? null }),
          progress,
          preview,
          from: {
            index: first,
            state: state === undefined ? sent?.state : state,
            ...(sent?.to ? { sent: { to: sent.to, ...(sent.request ? { request: sent.request } : {}) } } : {}),
            ...(machine && { machine }),
          },
          ...(account ? { account } : {}),
          ...(capped
            ? {
                agreed: async (_, check) => {
                  if (job.recipe.speech && !told?.cost) throw new RunFailure('尚未确认配音的固定价格，未提交')
                  const price = await orEnded(() => check(job.recipe), signal)
                  if (!price.ok || price.rate) throw new RunFailure('当前模型不能按确认的条件生成')
                  if (job.bound && !job.bound.cost && (!price.cost || price.cost.amount === 0)) return
                  const count = job.recipe.count - (job.skip ?? 0)
                  withinQuote(job.bound ? job.bound.cost : told?.cost, price.cost, count)
                  // A discount seen by the spend gate may be all that fits in the remaining project budget.
                  if (at.generation && price.cost?.amount !== 0) withinQuote(making.cost[0], price.cost, count)
                  quoted = price.cost
                },
              }
            : told === undefined
              ? {}
              : { agreed: (_, check) => this.#agree(kept, told, check, signal) }),
          submitted: (index, state) => {
            kept = { ...kept, index, state }
            // Waited for by what goes on with the job (`JobContext.submitted`): a job not written down would be made again.
            return this.#use.kept.set(kept).catch(this.#use.error)
          },
          paid: (index, to, request, price) => {
            const about = this.#sending(kept.job, index, origin)
            // An app from before paid requests were kept left a platform's job with its run.
            const known = index !== first ? undefined : (sent ?? this.#adopted(kept, to))
            const followed = this.#use.costs.paid.follow(about, to, request, signal, known, price)
            call = followed
            // A generation ends on a request that fails, which counts as open from the same moment (`openCosts`).
            return {
              ...followed,
              ...((capped || video) &&
                !known && {
                  sending: async (cost) => {
                    // Let the journal mark the first unanswered order as uncertain, even if a plugin retries.
                    if (index <= ordered) throw new Error('本次只批准了一次生成，不能重复提交')
                    ordered = index
                    verifyVideo?.(job, to.backend)
                    if (capped || cost?.amount) withinQuote(capped ? quoted : told?.cost, cost)
                    await followed.sending(cost)
                  },
                  ...(video && {
                    ended: () => {
                      // Only a refusal before acceptance (e.g. 429) allows another attempt. A lost reply never ends it.
                      if (ordered === index && this.#use.costs.paid.find(followed.id)?.status === 'sending') ordered = -1
                      followed.ended()
                    },
                  }),
                }),
              failed: (shown, error) => (this.#use.costs.ends(kept.job.node, signal), followed.failed(shown, error)),
            }
          },
          made: async (index, made) => {
            const { job, named } = kept
            // Before it is stored, which may fail, and before the run goes on, which a restart may cut off.
            const owed = call?.owed(made) ?? { cost: made.cost ? [made.cost] : [], entry: undefined }
            this.#use.costs.charge(origin, '生成', job.node, owed.cost, false, owed.entry)
            const asked = call && this.#use.costs.paid.find(call.id)
            if (asked && !this.#use.results.placeFor(asked)) {
              // Its card was deleted meanwhile. An undo brings that back, so a job stays at its platform to be fetched
              // then, and what came with the answer to its request is lost.
              if (asked.state === undefined) this.#use.costs.paid.expire(asked)
              return
            }
            // The worker may have accepted the order before the model moved to another machine.
            const sentTo = machineState(kept.state) ? told?.video?.on : undefined
            const results = await this.#use.results.storePaid(call, forRun(kept), made, since, sentTo)
            since = performance.now()
            if (signal.aborted) unseen += results.length
            // Without `missing`: its shot has a picture now, for which 重试 would leave out the rest of its own.
            kept = {
              job,
              results: [...kept.results, ...results],
              index: index + 1,
              ...(origin ? { origin } : {}),
              ...(named ? { named } : {}),
              ...(told === undefined ? {} : { told }),
              ...(press === undefined ? {} : { press }),
              sent: true,
            }
            this.#keep(kept, call?.stored())
            call = undefined
            const spent = spentOn(kept.results)
            if (spent) this.#use.runs.spent(run, spent)
          },
        })
      } catch (error) {
        if (mode.kind === 'collect' && machine && error instanceof Unsubmitted) {
          signal.throwIfAborted()
          // Keep the same key in case a late receipt arrives, but a second restart must still wait for the person.
          const { sent: _sent, ...waiting } = kept
          mode.hold(waiting, run)
          return
        }
        this.#use.costs.ends(kept.job.node, signal)
        // What the requests before it made was paid for, so it stays when a later one fails or is cancelled.
        if (kept.results.length && !this.#use.results.finishGeneration(kept, kept.results.length - unseen)) throw error
        const { job, index: made } = kept
        if (!made || signal.aborted) throw error
        const { fixes = [], code, request, retry, stopped } = error as Partial<RunFailure>
        const partial = { made, of: job.recipe.count }
        if (stopped) throw new RunFailure((error as Error).message, { retry, stopped, partial })
        const unit = unitOf(job)
        // One still open at its platform did not fail, nor did one that was not sent for its price.
        const words = `已生成 ${made} ${unit}，第 ${made + 1} ${unit}${request ? '' : retry ? '未生成' : '失败'}`
        const { message, detail } = worded(because(words, error), this.#use.edits.accountNeeded)
        throw new RunFailure(message, { fixes, code, detail, request, retry, partial })
      } finally {
        this.#agreed.delete(kept.job.node)
        const left = sent?.id ?? call?.id
        if (left !== undefined) this.#use.costs.paid.unfollowed(left)
        // Cancelled while its plugin was still starting, nothing has told its platform.
        else if (state !== undefined && signal.aborted && !(signal.reason instanceof Unwatched)) this.#callOffOld(kept)
      }
      if (!this.#use.results.finishGeneration(kept, kept.results.length - unseen) || signal.aborted) return
      if (kept.job.bound) return
      await known
      const { node, recipe } = kept.job
      // The picture it made was the run's first pass, which its progress through the steps counts.
      const counted: typeof progress = (p) => progress(p.step ? { ...p, step: { ...p.step, base: true } } : p)
      if (mode.kind === 'collect') {
        if (kept.index >= recipe.count) await this.#use.steps.runFree(node, kept.origin, signal, counted, aside)
        if (!signal.aborted) mode.hold(kept, run)
        return
      }
      this.#use.edits.renameModels()
      const chain = this.#use.steps.chainToRun(node)
      // Sound has no edit steps, and a picture with none on has nothing more to run.
      if (typeof chain === 'string' || !chain.steps.length) return
      const paid = kept.results.flatMap((r) => r.made?.cost ?? [])
      const left = { ...steps, cost: sumCosts([...steps.cost, ...unpaid(making.cost, paid)]) }
      // With what its pictures were charged, whatever they were weighed at, as that is taken off again (`RunEstimates`).
      this.#use.costs.weigh(node, { ...left, cost: [...left.cost, ...this.#use.costs.charged(node)] })
      await this.#use.steps.runChain(node, kept.origin, chain, { weighed: left, named: kept.named ?? NOWHERE }, signal, counted, aside)
    }
    return run
  }

  /**
   * Stops run `kept` before its next picture where that costs something other than the person was `told` as `check` says
   * now: it orders nothing more, and its 重试 names what those left cost.
   */
  async #agree(kept: KeptRun, told: ShownPrice | null, check: (recipe: Recipe) => Promise<JobCheck>, signal: AbortSignal): Promise<void> {
    const { job, index, press } = kept
    const now = await orEnded(() => dearer(job, told, check), signal)
    if (!now) return void this.#agreed.add(job.node)
    const price = priceOf(job.recipe, job.recipe.count - index, now.one)
    if (told?.video) price.video = told.video
    if (press !== undefined) {
      // The one that stops first takes the others along, one after another, so that no two take the same.
      const before = this.#stops.get(press)
      const stop = orEnded(async () => {
        await before
        signal.throwIfAborted()
        return this.#stopTogether(kept, press, told, price, now.why, signal)
      }, signal)
      const over = stop.catch(() => undefined)
      this.#stops.set(press, over)
      void over.then(() => this.#stops.get(press) === over && this.#stops.delete(press))
      const together = await stop
      if (together) throw together
    }
    throw new RunFailure(dearerWords(now, price.cost ? [price.cost] : []), { retry: offerOfAll({ [job.node]: price }, kept.missing) })
  }

  /**
   * Stops with run `first`, whose pictures cost `price` and not what the person was `told`, those the same `press`
   * started that would stop as it does and have ordered nothing yet, so that it is said once: they leave the queue, and
   * the 重试 of `first` runs them all, at what they cost together. Undefined where there are none: a run whose price
   * holds goes on, one held after a restart waits for the person (`continueRuns`), and one that made some of its
   * pictures before, costs money of another currency or differs in whether its price was shown says so itself.
   */
  async #stopTogether(
    first: KeptRun,
    press: string,
    told: ShownPrice | null,
    price: ShownPrice,
    why: string,
    signal: AbortSignal,
  ): Promise<RunFailure | undefined> {
    const waiting = () =>
      this.#use.kept.list().filter((kept) => {
        const { node } = kept.job
        if (
          kept.press !== press ||
          // One retry has one `missing` flag. A partly made card must finish even though it now has a picture.
          kept.missing !== first.missing ||
          node === first.job.node ||
          kept.index ||
          kept.state !== undefined ||
          sentOf(kept, this.#use.costs.paid.all())
        )
          return false
        const place = this.#use.runs.where(node, this.#use.runs.latest(node) ?? 0)
        return place.state === 'queued' ? !place.paused : place.state === 'running' && !this.#agreed.has(node)
      })
    const stopping = await Promise.all(
      waiting().map(async (kept) => {
        const job = forRun(kept)
        if (kept.told === undefined || !this.#use.estimates.pricing.priced(job)) return []
        const now = await dearer(job, kept.told, (r) => this.#use.estimates.pricing.check({ ...job, recipe: r })).catch(() => null)
        const its = now && priceOf(job.recipe, job.recipe.count, now.one)
        const alike = its?.cost?.currency === price.cost?.currency && !kept.told?.cost === !told?.cost
        return its && alike ? [{ job, left: job.recipe.count, price: its, told: kept.told }] : []
      }),
    )
    signal.throwIfAborted()
    const still = new Set(waiting().map((kept) => kept.job.node))
    const others = stopping.flat().filter(({ job }) => still.has(job.node))
    if (!others.length) return undefined
    for (const { job } of others) this.#use.runs.cancel(job.node)
    const all = [{ job: first.job, left: first.job.recipe.count - first.index, price, told }, ...others]
    const of = all.map((o) => ({ node: o.job.node, left: o.left, unit: unitOf(o.job), price: o.price, told: o.told?.cost }))
    const stopped = { why, of, ...(first.missing && { missing: first.missing }) }
    const { message, retry } = stoppedWords(stopped, first.index)
    return new RunFailure(message, { retry, stopped })
  }

  /** Keeps a run as it is now, and lets go of the paid request `done`, whose results it has. */
  #keep(kept: KeptRun, done?: string): void {
    this.#use.kept.set(kept, done).catch(this.#use.error)
    if (done !== undefined) this.#use.costs.paid.told()
  }

  /**
   * Waits for the job of `request`, of generation `of`, and shows what it made on its picture, then runs its free edit
   * steps. It ends saying what of the run that `ended` on the job was not ordered, which the next one makes.
   */
  async collect(
    request: PaidRequest,
    of: PaidRequest['of'] & { kind: 'generate' },
    ended: boolean,
    signal: AbortSignal,
    progress: Parameters<Run>[1],
    preview: Parameters<Run>[2],
    aside: Aside,
  ): Promise<void> {
    const { node } = of.job
    try {
      await this.#fetched(request, signal, progress, preview)
    } catch (error) {
      // It may have ended before the platform was asked, as with no room for the files it brings.
      throw this.#use.costs.paid.unfollowed(request.id, error)
    } finally {
      this.#use.costs.paid.unfollowed(request.id)
    }
    if (signal.aborted || of.job.bound) return
    await this.#use.steps.runFree(node, request.origin, signal, progress, aside)
    const { count } = of.job.recipe
    const made = of.index + 1
    // Going on by itself would spend what nobody weighed.
    if (!ended || made >= count) return
    const rest = made + 1 === count ? count : `${made + 1} 到 ${count}`
    const unit = unitOf(of.job)
    throw new RunFailure(`已生成 ${made} ${unit}，第 ${rest} ${unit}未生成`, { partial: { made, of: count }, interrupted: true })
  }

  /** As `#fetched`, beside the queue. */
  fetch(asked: PaidRequest, signal: AbortSignal): void {
    const request = { ...asked, late: true as const }
    this.#use.costs.paid.keep(request)
    this.#use.alongside(
      this.#fetched(request, signal)
        .catch(() => undefined)
        .then(() => this.#use.costs.paid.unfollowed(request.id)),
    )
  }

  /**
   * Waits for the job of `request` and puts what it made where it belongs: a generation's on its picture, which shows it
   * unless it is `late`, made after the person had called it off; an edit step's aside, for the step to use as it runs
   * again. Cancelled, the job is called off at its platform.
   */
  async #fetched(
    request: PaidRequest,
    signal: AbortSignal,
    progress: Parameters<Run>[1] = () => undefined,
    preview: Parameters<Run>[2] = () => undefined,
  ): Promise<void> {
    const { node = '', of, to, origin, title, late = false } = request
    if (!to) return
    const account = originAccount(origin)
    const since = performance.now()
    let call: Followed | undefined
    // The platform is asked for the job alone, so of what an edit step sent only its account matters.
    const job = of?.kind === 'generate' ? of.job : { node, recipe: { ...this.#use.backends.newRecipe(), count: 1 }, inputs: [] }
    const index = of?.kind === 'generate' ? of.index : 0
    const { request: sent } = request
    await executeGeneration(this.#use.runner, forAccount(job, origin?.account), 'collect', {
      signal,
      progress,
      preview,
      from: { index, state: request.state, sent: { to, ...(sent ? { request: sent } : {}) } },
      ...(account ? { account } : {}),
      submitted: () => undefined,
      paid: (_index, at) => (call = this.#use.costs.paid.follow(request, at, undefined, signal, request)),
      made: async (_index, made) => {
        const followed = call
        // The project closed meanwhile takes nothing more: the job is fetched again once it is open. Nor does a card or a
        // step deleted meanwhile, until an undo brings it back.
        if (!followed || this.#use.edits.closed) return
        const owed = followed.owed(made)
        this.#use.costs.charge(origin, title, job.node, owed.cost, late, owed.entry)
        if (!this.#use.results.placeFor(request)) return
        if (of?.kind === 'step') {
          await this.#use.steps.buy(followed, made, request, late || signal.aborted)
          return
        }
        const results = await this.#use.results.storePaid(followed, forAccount(job, origin?.account), made, since)
        if (this.#use.edits.closed || !this.#use.results.placeFor(request)) return
        const unseen = late || signal.aborted
        this.#use.results.finish({ node: job.node, results, shown: unseen ? 0 : results.length }, origin, { paid: followed.stored(unseen) })
      },
    })
  }

  /**
   * Calls off the job a run of `node` taken out of the queue was to collect, which runs at its platform all the while.
   * What the run's earlier requests made was paid for, so its picture gets it.
   */
  callOff(node: string): void {
    const kept = this.#use.kept.list().find((entry) => entry.job.node === node)
    if (kept?.results.length) this.#use.results.finishGeneration(kept)
    // A held clip loses `sent` after an empty lookup, not its key. The worker could have accepted it since.
    if (kept?.told?.video && machineState(kept.state)) {
      const cancel = this.#use.runner.cancelMachine?.(kept.told.video.on, kept.state)
      if (cancel) this.#use.alongside(cancel.catch(this.#use.error))
      return
    }
    const cancelled = AbortSignal.abort(new Error('cancelled'))
    const sent = this.#use.costs.paid.all().filter((r) => r.node === node && r.status === 'sent')
    for (const request of sent) this.fetch({ ...request, status: 'cancelling', at: Date.now() }, cancelled)
    if (!sent.length && kept) this.#callOffOld(kept)
  }

  /** Calls off the job an app that kept it only as the `state` of its run left at a platform, if `kept` has one. */
  #callOffOld(kept: KeptRun): void {
    const before = this.#adopted(kept)
    if (before?.to) this.fetch(before, AbortSignal.abort(new Error('cancelled')))
    else if (before) this.#use.costs.paid.keep(before)
  }

  /**
   * What an app that kept a platform's job only as the `state` of its run (`KeptRun.state`) would have kept of it now,
   * called off; none for a job on a machine. Until its plugin has started, where it went is not known.
   */
  #adopted(
    { job, index, state, origin }: KeptRun,
    to = this.#use.backends.platforms.platformOf(job.recipe.model, origin?.account),
  ): PaidRequest | undefined {
    if (state === undefined || machineState(state)) return undefined
    // The form the app's own platforms keep a job in; a machine's and an engine's are others.
    const platform = typeof state === 'object' && state !== null && 'operation' in state
    if (to === null || (!to && !platform)) return undefined
    return {
      ...this.#sending(job, index, origin),
      id: randomUUID(),
      at: Date.now(),
      status: to ? 'cancelling' : 'stopped',
      state,
      ...(to ? { to } : {}),
    }
  }

  /** Unlike an ordinary canvas connection, the first frame was selected and priced before this clip was queued. */
  #verifyVideo(run: Run, video: NonNullable<ShownPrice['video']>, job: Job, backend = video.on): void {
    const { shot, first, key, on } = video
    const { recipe, node } = job
    const doc = this.#use.edits.bus.document
    const refuse = (why: string) => {
      // No order left. This refusal belongs to the edit that invalidated the quote, not the old recipe it replaced.
      this.#use.runs.madeFrom(run, madeNow(doc, node))
      throw new RunFailure(why)
    }
    const shown = shotShows(doc, shot)
    const input = job.inputs.find((i) => i.role === 'first')
    if (on !== backend || on !== this.#use.backends.listed(job)?.on) refuse('运行位置已更改，请重新确认视频')
    if (
      shotAt(doc.nodes, shot)?.card !== node ||
      shown?.card !== first.node ||
      shown.source.asset !== first.asset ||
      input?.node !== first.node ||
      input.asset !== first.asset
    )
      refuse('镜头画面已更改，请重新选择首帧')
    // A spend question may have captured an older job; neither that job nor a newer edit can replace the one shown.
    const current = this.#use.jobs.job(node, job.account)
    const offering = this.#use.backends.offering(job.account)
    if (
      recipe.output !== 'video' ||
      recipe.count !== 1 ||
      job.skip ||
      videoKey(job, offering) !== key ||
      typeof current === 'string' ||
      current.recipe.count !== 1 ||
      this.#stepsOn(node).length ||
      videoKey(current, offering) !== key
    )
      refuse('视频参数已更改，请重新确认')
  }

  /** What request `index` of generation `job` is kept as being for. */
  #sending(job: Job, index: number, origin: RunOrigin | undefined): About {
    return { title: '生成', node: job.node, of: { kind: 'generate', job, index }, ...(origin ? { origin } : {}) }
  }
}
