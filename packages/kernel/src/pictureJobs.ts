import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CommandBus, ProjectDocument } from '@picreation/core'
import type { Made } from '@picreation/plugin-api'
import { requestFor, type CallCheck, type Job, type TaskCall } from './backend'
import { grayMask, pictureSize } from './codec'
import type { DepthMaps } from './depthMaps'
import { untilStopped } from './film/jobs'
import type { PaidRequests } from './paid'
import type { Project } from './project'
import { renderDrawing } from './renderDrawing'
import { RunFailure, type Run, type RunOrigin, type RunQueue } from './runs'
import type { SessionBackends } from './session'
import type { PipelineInfo } from './shared/api'
import type { Dearer, ObjectPoint } from './shared/calls/document'
import type { Account } from './shared/calls/worker'
import { creativePlan } from './shared/creativePlan'
import {
  blockerButWords,
  castAmong,
  castOf,
  creativeSource,
  currentInputs,
  madeNow,
  offersFor,
  promptOf,
  promptSource,
  readImage,
  readsDepth,
  runBlocker,
  runRecipe,
  settingNode,
  shownAsset,
  shownResult,
  type CastMember,
  type ImageParams,
  type Input,
  type Offering,
  type Recipe,
} from './shared/image'
import { isPictureAsset } from './shared/mediaId'
import type { JobCheck } from './shared/places'
import { KernelError } from './shared/rpc'
import { cardSettings, type SettingRef } from './shared/shotPlaces'
import type { Listed } from './shared/steps'
import { replacesOwn } from './shared/text'
import type { Spend } from './spend'

/** The pictures a run of `node` uses now: its inputs that have one. */
const usedInputs = (doc: ProjectDocument, node: string): Input[] => currentInputs(doc, node).filter((i): i is Input => i.asset !== null)

/**
 * What picture `node`, of recipe `recipe`, runs as now: the recipe as it runs (`runRecipe`), with its own prompt beside
 * it, which a text that feeds the picture, now or once it is connected later, joins again (`ownRecipe`), and the inputs
 * it uses. While a text's words take the place of the picture's own (`replacesOwn`), its own prompt has no part in the
 * run and none is kept, so taking the result's settings back later leaves the picture's own prompt as it is then. One
 * that follows its shot has the shot's words kept instead (`promptOf`). A card of a shot, or with settings of its own, is
 * made with those as `offering` has room for their pictures (`castOf`).
 */
function jobOf(doc: ProjectDocument, node: string, recipe: Recipe, offering: Offering): Job {
  const source = promptSource(doc, node)
  const { text, follows } = promptOf(doc, node, recipe)
  const own = source && replacesOwn(source.text.text, source.mode) ? {} : follows ? { followed: text } : { ownPrompt: recipe.prompt }
  const run = runRecipe(doc, node, recipe)
  const negative = run.negative === recipe.negative ? {} : { ownNegative: recipe.negative }
  return { node, recipe: run, ...own, ...negative, ...inputsOf(doc, node, recipe, offering) }
}

/**
 * Compare what would actually be sent, including active workflow values but not the file the kernel attaches on paste.
 * Use asset ids in place of paths and bind the source cards and setting revisions even when two show the same file.
 */
export function videoKey(job: Job, offering: Offering, settings: readonly SettingRef[] = job.cast ?? []): string {
  const request = requestFor(job, 0, { controls: [], offering }, (asset) => asset, '')
  const inputs = job.inputs.map(({ role, node, asset }) => [role, node, asset])
  const cast = settings.map(({ entityId, revisionId }) => [entityId, revisionId])
  return createHash('sha256')
    .update(JSON.stringify([request, inputs, cast]))
    .digest('hex')
}

/** The pictures that `cast` adds, as inputs. */
const castInputs = (cast: readonly CastMember[]): Input[] =>
  cast.flatMap(({ entityId, adds }) => adds.map((asset): Input => ({ role: 'reference', node: settingNode(entityId), asset })))

/** An input may change in the queue. A deleted card keeps its queued pixels and source; a new result gets neither. */
export function drawingOf(doc: ProjectDocument, recipe: Recipe, inputs: readonly Input[], kept?: Job['drawing']): Pick<Job, 'drawing'> {
  const map = inputs.find((i) => i.role === 'control')
  if (!map) return {}
  const node = doc.nodes[map.node]
  if (!node) return kept ? { drawing: kept } : {}
  const card = readImage(node)
  const result = card && shownResult(card)
  if (!result || map.asset !== result.asset || (result.width === recipe.width && result.height === recipe.height)) return {}
  return 'drawing' in result && result.drawing?.kind === recipe.control.kind ? { drawing: result.drawing } : {}
}

/** The pictures `node` is made from with `recipe`, which its model decides with: those of its lines, then its settings'. */
function inputsOf(doc: ProjectDocument, node: string, recipe: Recipe, offering: Offering): Pick<Job, 'inputs' | 'cast' | 'drawing'> {
  const { shotId, cast: own } = readImage(doc.nodes[node]) ?? {}
  const cast = castOf(doc, node, recipe, offering)
  const inputs = [...usedInputs(doc, node), ...castInputs(cast)]
  return {
    inputs,
    ...drawingOf(doc, recipe, inputs),
    ...((shotId !== undefined || own) &&
      recipe.output !== 'audio' && {
        cast: cast.map(({ entityId, revisionId, pictures }) => ({ entityId, revisionId, pictures: [...pictures] })),
      }),
  }
}

/** The picture whose depth `job` follows (`readsDepth`), when it has one. */
const depthInput = (job: Job): Input | undefined => (readsDepth(job.recipe) ? job.inputs.find((i) => i.role === 'control') : undefined)

/** `job` for `account`, whose keys it signs in with, when one is named. */
export const forAccount = (job: Job, account: string | undefined): Job => (account === undefined ? job : { ...job, account })

interface PictureJobsOptions {
  bus: Pick<CommandBus, 'document'>
  project: Pick<Project, 'assetPath' | 'putAsset'>
  backends: Pick<SessionBackends, 'offering' | 'listed' | 'check' | 'checkTask' | 'task' | 'newRecipe' | 'priceable' | 'pipeline'>
  runs: Pick<RunQueue, 'partial'>
  depth: Pick<DepthMaps, 'known' | 'of'>
  paid: Pick<PaidRequests, 'follow' | 'release'>
  ending: AbortController
  alongside: (work: Promise<unknown>) => void
}

/** Builds the request for a picture, including the auxiliary calls that supply its inputs. */
export class PictureJobs {
  readonly #use: PictureJobsOptions

  constructor(options: PictureJobsOptions) {
    this.#use = options
  }

  /** The last look at a picture of each account (`#lookAt`). */
  readonly #looking = new Map<string | undefined, AbortController>()

  /**
   * What a generation of `node` would be sent as now, or why it would not run (`blockerOf`), as the backends are for
   * `account`. After one that made some of its pictures it makes the others, unless the card asks for more or fewer by now.
   */
  job(node: string, account: string | undefined, blockerOf = runBlocker, doc = this.#use.bus.document): Job | string {
    return this.#job(node, doc, this.#use.backends.offering(account), blockerOf)
  }

  #job(node: string, doc: ProjectDocument, offering: Offering, blockerOf = runBlocker): Job | string {
    const blocker = blockerOf(doc, node, offering)
    const p = readImage(doc.nodes[node])
    if (blocker || !p?.recipe) return blocker ?? '这不是图片'
    const partial = this.#use.runs.partial(node, doc === this.#use.bus.document ? undefined : () => madeNow(doc, node))
    return { ...jobOf(doc, node, p.recipe, offering), ...(partial?.of === p.recipe.count ? { skip: partial.made } : {}) }
  }

  /**
   * Whether `node` would run for `account` as it is now, or with `recipe` instead of its own, by the backend's own
   * check, with their keys, and by whether an engine can read the depth of its layout input when that is still to do.
   * Words it has none of yet refuse nothing here: they decide neither, so what it costs is told before they are typed,
   * and its run asks for them.
   */
  async check(node: string, account: string | undefined, recipe?: Recipe): Promise<JobCheck> {
    if (recipe) {
      // Price this alternative even if it is the change that fixes a blocked design on the card.
      const doc = this.#use.bus.document
      const info = this.#use.backends.offering(account)
      const reason = blockerButWords(doc, node, info, recipe)
      if (reason) return { ok: false, reason }
      return this.#checkJob(forAccount({ node, recipe, ...inputsOf(doc, node, recipe, info) }, account))
    }
    const own = this.job(node, account, blockerButWords)
    return typeof own === 'string' ? { ok: false, reason: own } : this.#checkJob(forAccount(own, account))
  }

  async #checkJob(job: Job): Promise<JobCheck> {
    const checked = await this.#use.backends.check(job, (asset) => this.#use.project.assetPath(asset))
    const photo = depthInput(job)
    if (!checked.ok || !photo || (await this.#use.depth.known(photo.asset))) return checked
    const { width, height } = job.recipe
    const { account } = job
    const depth = await this.#use.backends.checkTask({ ...this.#depthCall(), width, height, ...(account === undefined ? {} : { account }) })
    return depth.ok ? checked : depth
  }

  /**
   * As `check`, of a picture not added yet: `recipe` with the pictures its `inputs` show, those that have one, and those of
   * the settings it is to go by as one `of` a shot (`cardSettings`).
   */
  checkNew(
    recipe: Recipe,
    inputs: readonly Omit<Input, 'asset'>[],
    account: string | undefined,
    of: Pick<ImageParams, 'shotId' | 'cast' | 'castOut'> = {},
  ): Promise<JobCheck> {
    const doc = this.#use.bus.document
    const shown = inputs.map((input) => ({ ...input, asset: shownAsset(doc, input.node) }))
    const settings = recipe.output === 'audio' ? [] : cardSettings(doc.nodes, of)
    const info = this.#use.backends.offering(account)
    const cast = castAmong(settings, shown, recipe, info)
    const used = [...shown.filter((i): i is Input => i.asset !== null), ...castInputs(cast)]
    if (recipe.creation || used.some((i) => i.role === 'control')) {
      const reason = creativePlan(
        info,
        recipe,
        used.map((i) => creativeSource(doc, recipe, i)),
      ).problem
      if (reason) return Promise.resolve({ ok: false, reason })
    }
    const job = { node: '', recipe, inputs: used, ...drawingOf(doc, recipe, used) }
    const checked = this.#checkJob(forAccount(job, account))
    if (recipe.output !== 'video' || !of.shotId || shown.length !== 1 || shown[0]?.role !== 'first' || !shown[0].asset) return checked
    return checked.then((answer) => (answer.ok ? { ...answer, videoKey: videoKey(job, info, cast) } : answer))
  }

  /**
   * What picture `node` would run as now, with the inputs that have a picture and its edit steps that are on, and why
   * it would not run, when it would not: a draft is shown as far as it goes. As it would run for `account`. With
   * `result`, what made that result instead: its recipe and the pictures it was made from, which ran, so nothing blocks.
   */
  async pipeline(node: string, account: string | undefined, result?: number): Promise<PipelineInfo> {
    const doc = this.#use.bus.document
    const p = readImage(doc.nodes[node])
    let job: Job
    if (result === undefined) job = this.runJob(node, account)
    else {
      const made = p?.results[result]?.made
      if (!made) throw new KernelError('not-found', `this picture has no result ${result} made here`)
      job = forAccount({ node, recipe: made.recipe, inputs: made.inputs }, account)
    }
    const blocker = result === undefined ? runBlocker(doc, node, this.#use.backends.offering(account)) : null
    const asked = await this.#withDepth(job, (photo) => this.#use.depth.known(photo))
    const sent = await this.#use.backends.pipeline(asked, (asset) => this.#use.project.assetPath(asset))
    return { ...sent, ...(blocker ? { blocker } : {}), inputs: job.inputs, steps: p?.steps.filter((s) => s.on) ?? [] }
  }

  /** Use the same blockers and partial results as pricing: a yes to a blocked, free draft cannot lift a paid refusal. */
  jobsForQuestion(document: ProjectDocument, account: string | undefined) {
    const offering = this.#use.backends.offering(account)
    return (node: string) => {
      const asked = this.#job(node, document, offering)
      if (typeof asked === 'string') return null
      const job = forAccount(asked, account)
      const on = this.#use.backends.listed(job)?.on
      const backend = 'backends' in offering && offering.backends.find((b) => b.id === on)
      const engine = backend && !backend.cloud ? (backend.name ?? backend.id) : undefined
      return { job, on, engine, offering, controls: offersFor(offering, job.recipe.model).controls }
    }
  }

  /** What picture `node` would run as now for `account`, with the inputs that have a picture, as `pipeline` shows it. */
  runJob(node: string, account: string | undefined): Job {
    const doc = this.#use.bus.document
    const p = readImage(doc.nodes[node])
    if (!p?.recipe) throw new Error(p ? '导入的图片没有生成流程' : '这不是图片')
    return forAccount(jobOf(doc, node, p.recipe, this.#use.backends.offering(account)), account)
  }

  /**
   * A mask of the object at `points` in picture `asset`, as the engine task `segment` selects it, stored as a new asset:
   * white on black, gray, at the picture's size. Nothing is kept between calls: each click of a selection sends all its
   * points again, and a backend whose model encodes the picture once keeps that itself. The model may be a cloud one
   * that charges for each click, so the task is handed to `pay`, which puts it through the budget gate. It runs for
   * `account` (`Call.account`), the one who clicked, with their keys. With no points the engine only looks at the
   * picture (`#lookAt`), and there is no mask. `place` is what the person chose for it at the prices it listed then;
   * once it asks more, it is not sent, and the answer says what it asks now. Else the app picks what is free.
   */
  async selectObject(
    asset: string,
    points: readonly ObjectPoint[],
    pay: (spend: Spend) => Promise<unknown>,
    account: Account | undefined,
    place?: Listed,
    origin?: RunOrigin,
  ): Promise<string | null | Dearer> {
    const path = this.#use.project.assetPath(asset)
    if (!path) throw new KernelError('not-found', `no asset ${asset}`)
    const { width, height } = await pictureSize(path)
    // No picture's recipe: the model that selects is the one the app picks for the task.
    const recipe = this.#use.backends.newRecipe()
    const call: TaskCall = {
      task: 'segment',
      recipe,
      named: {},
      ...place,
      media: [path],
      // The page points in shares of what it shows; the task takes the picture's pixels.
      params: { points: points.map((p) => ({ x: p.x * width, y: p.y * height, include: p.include })) },
      width,
      height,
      ...(account === undefined ? {} : { account: account.id, accountName: account.name }),
    }
    const dir = await mkdtemp(join(tmpdir(), 'picreation-segment-'))
    const title = '选择物体'
    const by = origin ?? (account && { actor: 'user' as const, account: account.id, accountName: account.name })
    const about = { title, ...(by && { origin: by }) }
    const { signal } = this.#use.ending
    try {
      if (!points.length) {
        await this.#lookAt(call, dir)
        return null
      }
      let made: Made | undefined
      let checked: CallCheck | undefined
      await pay({
        kind: 'spend',
        title,
        // Only a place the person chose may cost anything.
        ...(place ? { priceable: (signal) => this.#use.backends.priceable(call, signal) } : {}),
        estimate: async () => {
          const told = await this.#use.backends.checkTask(call)
          // One that asks more than the person agreed to is refused as it is sent, which spends nothing.
          checked = told.dearer ? undefined : told
          return checked?.ok && checked.cost ? [checked.cost] : []
        },
        unpriced: () => checked?.unpriced ?? [],
        spend: async () => {
          const work = this.#use.backends.task(call, dir, signal, async (to, request, price) => {
            const followed = this.#use.paid.follow(about, to, request, signal, undefined, price)
            return {
              ...followed,
              // A mask is of no use to anything later, so nothing is kept but what it cost, which the gate writes down.
              finished: async (mask) => {
                this.#use.paid.release(followed.id)
                return mask
              },
            }
          })
          this.#use.alongside(work)
          made = await work
          // A priced model that does not say what it charged is put down at its estimate. One not weighed is not checked
          // for a price here either, as a check can take seconds and a click must not wait for it.
          return made.cost ? [made.cost] : checked?.ok && checked.cost ? undefined : []
        },
      })
      const mask = made?.outputs.find((o) => o.kind === 'image')
      if (!mask) throw new Error('引擎没有返回物体蒙版')
      return await this.#use.project.putAsset(await grayMask(mask.file, width, height))
    } catch (error) {
      if (!place || !(error instanceof RunFailure) || !error.retry) throw error
      const { cost } = error.retry
      return { why: error.message, ...(cost && { cost }) }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  /**
   * Has the engine `call` selects with look at its picture before the first click, which then waits for the mask alone.
   * Nobody clicked, so only an engine of this machine that charges nothing is asked. A new look ends the person's one
   * before it: the picture they looked at last is the one about to be clicked.
   */
  async #lookAt(call: TaskCall, dir: string): Promise<void> {
    this.#looking.get(call.account)?.abort()
    const look = new AbortController()
    this.#looking.set(call.account, look)
    const { signal } = look
    const { ok, cost, here } = await this.#use.backends.checkTask(call)
    if (!ok || cost?.amount || here === undefined || signal.aborted) return
    // An engine may refuse to look, and whatever else is wrong with it the click will say.
    await this.#use.backends.task({ ...call, ...here }, dir, signal).catch(() => undefined)
  }

  /**
   * The depth map of the project's picture `asset`, gray, the nearest white, as an asset of its own: what a layout input
   * that is a photo is followed by. An engine reads it the first time it is asked for, and it is kept (`DepthMaps`). It
   * runs for `account`, the one who asked.
   */
  async depthMap(asset: string, account: Account | undefined): Promise<string> {
    const path = this.#use.project.assetPath(asset)
    if (!path || !isPictureAsset(asset)) throw new KernelError('not-found', `no picture ${asset}`)
    return this.#use.depth.of(asset, async (signal) => {
      const { width, height } = await pictureSize(path)
      const by = account === undefined ? {} : { account: account.id, accountName: account.name }
      const dir = await mkdtemp(join(tmpdir(), 'picreation-depth-'))
      try {
        const made = await this.#use.backends.task({ ...this.#depthCall(), media: [path], width, height, ...by }, dir, signal)
        const map = made.outputs.find((o) => o.kind === 'image')
        if (!map) throw new Error('引擎没有返回深度图')
        return await this.#use.project.putAsset(await grayMask(map.file, width, height))
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  }

  /** The call that reads a picture's depth: no picture's recipe, and free, as nobody is asked what it may cost. */
  #depthCall(): Pick<TaskCall, 'task' | 'recipe' | 'free'> {
    return { task: 'depth', recipe: this.#use.backends.newRecipe(), free: true }
  }

  /** `job` as it is sent: following the depth of its layout input, where it reads that, by the map `map` finds of it. */
  async #withDepth(job: Job, map: (photo: string) => Promise<string | undefined>): Promise<Job> {
    const photo = depthInput(job)
    const asset = photo && (await map(photo.asset))
    return asset ? { ...job, inputs: job.inputs.map((i) => (i === photo ? { ...i, asset } : i)) } : job
  }

  /** Retain the original map in history and recovery. Only the job sent to the backend uses these pixels. */
  async #redraw(job: Job, signal: AbortSignal): Promise<Job> {
    signal.throwIfAborted()
    const { drawing: source, ...rest } = job
    const drawing = source!
    const base = drawing.kind !== 'pose' && drawing.base ? this.#use.project.assetPath(drawing.base) : undefined
    const png = await renderDrawing(drawing, job.recipe.width, job.recipe.height, base ?? undefined)
    signal.throwIfAborted()
    const asset = await this.#use.project.putAsset(png)
    signal.throwIfAborted()
    return { ...rest, inputs: job.inputs.map((i) => (i.role === 'control' ? { ...i, asset } : i)) }
  }

  /** Resolve a control photo or drawing before submission. Other jobs must not yield before the price check. */
  prepare(job: Job, account: Account | undefined, signal: AbortSignal, progress: Parameters<Run>[1]): Promise<Job> | undefined {
    if (job.drawing) return this.#redraw(job, signal)
    if (!depthInput(job)) return undefined
    return this.#withDepth(job, async (photo) => {
      const known = await this.#use.depth.known(photo)
      if (known) return known
      progress({ fraction: 0, phase: '生成深度图' })
      const map = await untilStopped(() => this.depthMap(photo, account), signal)
      progress({ fraction: 0 })
      return map
    })
  }
}
