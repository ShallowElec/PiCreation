import { trajectorySchema, type ExportMeta, type Made } from '@picreation/plugin-api'
import { sameGeneration } from './shared/delivery'
import { studioMedia, type Layer } from './shared/studio'
import { explainIssues } from '@picreation/plugin-api/issues'
import type { Job } from './backend'
import { lacks, type Finished, type KeptRun, type KeptRuns, type PaidRequest } from './keptRuns'
import { fileSays } from './label/file'
import { madeIn } from './label/made'
import { storeMedia } from './mediaFiles'
import type { Followed, PaidRequests } from './paid'
import type { Project } from './project'
import type { ProjectEdits } from './projectEdits'
import { runEntry, type RunOrigin } from './runs'
import type { SessionBackends } from './session'
import { aiLabel, APP } from './shared/aiLabel'
import { exportedMade } from './shared/exported'
import { imageParamsSchema, readImage, type GenerationRecord, type Provenance, type Result } from './shared/image'
import { renamedRecipe } from './shared/models'

interface GenerationResultsOptions {
  edits: Pick<ProjectEdits, 'bus' | 'closed' | 'onDisk' | 'system'>
  project: Pick<Project, 'putFile' | 'assetPath'>
  backends: Pick<SessionBackends, 'current' | 'provenance' | 'used' | 'offering' | 'embed'>
  kept: Pick<KeptRuns, 'finish' | 'written'>
  paid: Pick<PaidRequests, 'find' | 'told'>
  error: (error: unknown) => void
}

/** Files outlive a run. A result leaves its recovery record only after the document containing it was saved. */
export class GenerationResults {
  readonly #use: GenerationResultsOptions

  constructor(options: GenerationResultsOptions) {
    this.#use = options
  }

  /** A free run puts nothing in the ledger. */
  readonly #generated = new Map<string, number>()
  readonly #observers = new Map<string, (made: Finished) => void>()

  /** Observe whole batches while their turn is active, including files not selected for display. */
  watch(turn: string, receive: (made: Finished) => void): () => void {
    this.#observers.set(turn, receive)
    return () => this.#observers.delete(turn)
  }

  /** Results added by turn or actor `by`, or with `node`, by call `by` to that picture. */
  generated(by: string, node?: string): number {
    return this.#generated.get(node === undefined ? by : runEntry(by, node)) ?? 0
  }

  /** Whether what `request` makes still has a place: its picture, and for one of an edit step the step. */
  placeFor({ of, node }: PaidRequest, document = this.#use.edits.bus.document): boolean {
    const p = node === undefined ? null : readImage(document.nodes[node])
    return !!p && !!of && (of.kind === 'generate' || p.steps.some((s) => s.id === of.step))
  }

  /** Has the card of `made`, kept from before, show it if the project was not written with it. */
  putBack(made: Finished): void {
    if (lacks(this.#use.edits.bus.document, made)) this.#addResults(made.node, made.results, undefined, made.shown)
    this.#use.edits.onDisk(() => void this.#use.kept.written(made).catch(this.#use.error))
  }

  /**
   * Stores what a request of a generation for `job` made since `since`, as `#store` does. What `call` paid for and cannot
   * be stored, as on a full disk, is fetched again later when its platform keeps the job.
   */
  async storePaid(call: Followed | undefined, job: Job, made: Made, since: number): Promise<Result[]> {
    try {
      const sentTo = call && this.#use.paid.find(call.id)?.to?.backend
      const results = await this.#store(job, made, Date.now(), Math.round(performance.now() - since), sentTo)
      // The journal replaces the paid request with these results before the card receives them.
      if (call) {
        const checked = imageParamsSchema.shape.results.safeParse(results)
        if (!checked.success) throw new Error(`引擎给出的结果不对：${explainIssues(checked.error)}`)
      }
      return results
    } catch (error) {
      throw call ? call.unstored(error) : error
    }
  }

  /**
   * Stores the files one request made as results, with what they were made from, when, in how many ms and by what; a
   * cost is shared among them. A picture gets its recipe written into its file first, so a copy dragged out of the app
   * carries it, and its asset is the file with the recipe. That copy goes to others, so its recipe names no path
   * (`exportedMade`); the result keeps the project's ids. A video or sound lasts as long as its file does, as the engine
   * may tell what it was asked for (`mediaTiming`). Every file, a video's poster too, gets its AI label.
   */
  async #store(asked: Job, made: Made, at: number, ms: number, sentTo: string | undefined): Promise<Result[]> {
    // The picture's recipe follows its models' ids while the run is under way (`renameModels`), so what it made does too.
    const job = { ...asked, recipe: renamedRecipe(asked.recipe, (kind, id) => this.#use.backends.current(kind, id)) }
    const spec = job.recipe.creation?.studio?.spec
    const stack = spec?.kind === 'layerd' || spec?.kind === 'layered'
    const grouped = stack || spec?.kind === 'track'
    const share = grouped ? made.cost : made.cost && { ...made.cost, amount: made.cost.amount / made.outputs.length }
    const provenance = this.#use.backends.provenance(job, sentTo)
    const modelName = provenance?.models.find((m) => m.kind === 'model')?.name
    const meta: ExportMeta = {
      name: readImage(this.#use.edits.bus.document.nodes[job.node])?.name ?? '',
      ...exportedMade(job.recipe, provenance),
      ...(made.seed === undefined ? {} : { seed: made.seed }),
      ...(modelName ? { modelName } : {}),
      edits: [],
    }
    const producer = this.#producer(provenance?.backend)
    const label = (id: string) => aiLabel(producer, id)
    const record: GenerationRecord = {
      recipe: job.recipe,
      ...(job.ownPrompt === undefined ? {} : { ownPrompt: job.ownPrompt }),
      ...(job.followed === undefined ? {} : { followed: job.followed }),
      ...(job.ownNegative === undefined ? {} : { ownNegative: job.ownNegative }),
      inputs: job.inputs,
      ...(job.cast ? { cast: job.cast } : {}),
      // A document holds JSON, which has no undefined: a platform that told no seed leaves the key out.
      ...(made.seed === undefined ? {} : { seed: made.seed }),
      ...(share ? { cost: share } : {}),
      ...(made.note ? { note: made.note } : {}),
      at,
      ms,
      ...(provenance ? { provenance } : {}),
    }
    const results: Result[] = []
    if (grouped) {
      const [main, ...parts] = made.outputs
      if (!main || main.kind === 'audio' || parts.some((p) => p.kind === 'audio' || p.width !== main.width || p.height !== main.height))
        throw new Error('缺少合成结果或附属素材尺寸不一致')
      if (stack) {
        if (!parts.length || parts.length > spec.layers || made.outputs.some((p) => p.kind !== 'image' || p.mime !== 'image/png'))
          throw new Error('拆层需要合成图和同尺寸的 PNG 图层')
        const layers: Layer[] = []
        for (const part of parts) {
          const { asset } = await storeMedia(this.#use.project, part, label)
          layers.push({ asset, name: '图层 ' + (layers.length + 1), x: 0, y: 0, scale: 1, opacity: 1, visible: true })
        }
        results.push({ ...(await storeMedia(this.#use.project, main, label)), made: record, layers })
      } else {
        const path = trajectorySchema.safeParse(made.trajectory)
        const [mask] = parts
        if (!path.success || main.kind !== 'video' || parts.length !== 1 || mask?.kind !== 'video')
          throw new Error('追踪需要效果视频、蒙版视频和完整运动轨迹')
        const tracking = { mask: studioMedia(await storeMedia(this.#use.project, mask, label)), points: path.data }
        results.push({ ...(await storeMedia(this.#use.project, main, label)), made: record, tracking })
      }
    } else
      for (const output of made.outputs) {
        if (output.kind === 'image' && !spec) await this.#use.backends.embed(output.file, output.mime, meta)
        const media = await storeMedia(this.#use.project, output, label)
        results.push({ ...media, made: record })
      }
    this.#use.backends.used(job)
    return results
  }

  /** Whom the AI label of a file `backend` made names: its plugin when that is a cloud platform's, else the app. */
  #producer(backend: Provenance['backend'] | undefined): string {
    const offering = this.#use.backends.offering(undefined)
    const cloud = 'backends' in offering && offering.backends.some((b) => b.id === backend?.id && b.cloud)
    return (cloud && backend?.plugin) || APP
  }

  /**
   * The AI label of the first of `assets` a model made; undefined when none was, as with pictures brought in that do not
   * say so. The file carries it itself, or gets a new one here of who made it by the document (`madeIn`). For a `film`,
   * which the app makes whoever made its parts, a model's part counts as well when only the file's own credentials tell of
   * it, as those of a video whose card is gone from the canvas. Elsewhere the new label would name the app as their maker.
   */
  async labelOf(assets: Iterable<string>, { film = false } = {}): Promise<string | undefined> {
    for (const asset of assets) {
      const path = this.#use.project.assetPath(asset)
      const said =
        path &&
        (await fileSays(path).catch((error: NodeJS.ErrnoException) => {
          // Deleted by hand, say: what was made with it is there all the same, and is kept.
          if (error.code === 'ENOENT') return null
          throw error
        }))
      if (said && said.label !== undefined) return said.label
      const made = madeIn(this.#use.edits.bus.document, asset) ?? (film && said && said.generated ? {} : undefined)
      if (made) return aiLabel(made.producer ?? this.#producer(made.backend), asset.slice(0, 32))
    }
    return undefined
  }

  /** Adds what a run made to its node, whether it did, and forgets the run. Of the results, it shows the first of the `shown` ones. */
  finishGeneration({ job, results, origin }: Pick<KeptRun, 'job' | 'results' | 'origin'>, shown = results.length): boolean {
    return this.finish({ node: job.node, results, shown }, origin, { run: true })
  }

  /**
   * Adds `made` to its node, whether it did, and lets go of what it came from, the node's `run` or request `paid`: a
   * restart must not add it again. What it made stays kept until the project's file has it.
   */
  finish(made: Finished, origin: RunOrigin | undefined, from: { run?: boolean; paid?: string | undefined }): boolean {
    if (!this.#addResults(made.node, made.results, origin, made.shown)) return false
    if (origin?.turn !== undefined) this.#observers.get(origin.turn)?.(made)
    this.#use.kept.finish(made, from).catch(this.#use.error)
    this.#use.edits.onDisk(() => void this.#use.kept.written(made).catch(this.#use.error))
    // One the person had called off names no request, and is news all the same: what became of it.
    if ('paid' in from) this.#use.paid.told()
    return true
  }

  /**
   * Adds `results` to `node`, which shows the first of the `shown` ones, and counts them for the turn that started their
   * run; whether it did. When the node was deleted meanwhile the files stay in assets/ unused, and the turn made nothing.
   */
  #addResults(node: string, results: Result[], origin: RunOrigin | undefined, shown: number): boolean {
    const p = readImage(this.#use.edits.bus.document.nodes[node])
    if (this.#use.edits.closed || !p) return false
    // A picture the same as one the node has, as a fixed seed makes again, is that one: shown, but not listed twice.
    const listed = [...p.results]
    let current: number | undefined
    for (const [i, result] of results.entries()) {
      let at = listed.findIndex((r) => sameGeneration(r, result))
      if (at < 0) at = listed.push(result) - 1
      if (i < shown) current ??= at
    }
    this.#use.edits.system(node, { results: listed, current: current ?? p.current }, origin?.call)
    const call = origin?.call === undefined ? undefined : runEntry(origin.call, node)
    for (const by of [origin?.turn, origin?.actor, call]) if (by !== undefined) this.#generated.set(by, this.generated(by) + results.length)
    return true
  }
}
