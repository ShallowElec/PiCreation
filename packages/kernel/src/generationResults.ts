import type { NodeRecord } from '@picreation/core'
import { studioDataSchema, trajectorySchema, type ExportMeta, type Made, type Output, type StudioData } from '@picreation/plugin-api'
import { sameGeneration } from './shared/delivery'
import { studioMedia, studioOutput, type Studio, type StudioMedia, type Layer } from './shared/studio'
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
import { imageParamsSchema, readImage, titleAt, type GenerationRecord, type Provenance, type Result } from './shared/image'
import { renamedRecipe } from './shared/models'

interface GenerationResultsOptions {
  edits: Pick<ProjectEdits, 'bus' | 'closed' | 'onDisk' | 'system'>
  project: Pick<Project, 'putFile' | 'putMesh' | 'assetPath'>
  backends: Pick<SessionBackends, 'current' | 'provenance' | 'used' | 'offering' | 'embed'>
  kept: Pick<KeptRuns, 'finish' | 'written'>
  paid: Pick<PaidRequests, 'find' | 'told'>
  error: (error: unknown) => void
  /** Hears that what the run of `origin` made shows in the place of another result of the card, as `before` shows it. */
  redrawn: (origin: RunOrigin, before: NodeRecord) => void
}

/** Validate the entire result before any of its files leave the request directory. */
function studioParts({ spec, media }: Studio, { outputs, studioData, trajectory, mesh }: Made) {
  const [main, ...rest] = outputs
  if (!main || main.kind !== studioOutput({ spec, media })) throw new Error('创作工具返回的成品类型不正确')
  const checked = studioDataSchema.safeParse(studioData ?? {})
  if (!checked.success) throw new Error('创作工具返回的文字框、选区或相机参数不正确')
  const data = checked.data
  const { instances, lines, passes, cameras, art, lut, pinFrames, pages, words } = data
  const png = (file: Output) => file.kind === 'image' && file.mime === 'image/png'
  const matches = (file: Output) =>
    file.kind !== 'audio' && main.kind !== 'audio' && file.width === main.width && file.height === main.height
  const original = media[0]
  const aligned = (file: Output) =>
    file.kind === 'video' &&
    original?.kind === 'video' &&
    file.width === original.width &&
    file.height === original.height &&
    !!original.fps &&
    Math.abs(file.fps - original.fps) < 0.01 &&
    Math.abs(file.duration - original.duration!) <= 0.5 / original.fps + 0.001
  const sourceImage = (file: Output, i = 0) =>
    png(file) && file.kind === 'image' && file.width === media[i]?.width && file.height === media[i]?.height
  let layerCount = 0
  let points: Made['trajectory']
  let evidence: StudioData | undefined
  switch (spec.kind) {
    case 'model3d':
    case 'scene3d': {
      const width = spec.kind === 'model3d' ? 768 : spec.width
      const height = spec.kind === 'model3d' ? 768 : spec.height
      if (
        !mesh?.endsWith('.glb') ||
        rest.length ||
        main.kind === 'audio' ||
        main.width !== width ||
        main.height !== height ||
        (main.kind === 'image'
          ? !png(main)
          : spec.kind !== 'scene3d' || main.fps !== spec.fps || Math.abs(main.duration - spec.seconds) > 0.5 / spec.fps)
      )
        throw new Error('三维工具必须返回完整的 GLB 模型和与设置相符的渲染结果')
      break
    }
    case 'ink':
      if (outputs.length !== media.length || !outputs.every(sourceImage)) throw new Error('提线结果的数量和尺寸应与原图一致')
      break
    case 'pins':
      if (
        rest.length ||
        main.kind !== 'video' ||
        !aligned(main) ||
        !pinFrames ||
        pinFrames.length !== Math.round(main.duration * main.fps) ||
        pinFrames[0]?.length !== spec.points.length
      )
        throw new Error('追踪点与视频帧未对齐')
      evidence = { pinFrames }
      break
    case 'vector':
      if (rest.length || !sourceImage(main) || !art || art.width !== original?.width || art.height !== original.height)
        throw new Error('矢量路径和预览必须与原图同尺寸')
      evidence = { art }
      break
    case 'align':
      if (
        rest.length ||
        main.kind !== 'audio' ||
        !words ||
        words.at(-1)!.end > main.duration + 0.001 ||
        Math.abs(main.duration - original!.duration!) > 0.1
      )
        throw new Error('识别的字词时间范围与录音不符')
      evidence = { words }
      break
    case 'voice':
      if (rest.length || main.kind !== 'audio' || !(main.duration > 0)) throw new Error('声音设计需要返回一段有效的录音')
      break
    case 'grade':
      if (rest.length || !lut || !(original?.kind === 'video' ? aligned(main) : sourceImage(main)))
        throw new Error('调色需要原尺寸成品和有效的调色表')
      evidence = { lut }
      break
    case 'tryon':
      if (rest.length || main.kind !== 'image' || !png(main) || main.width !== 576 || main.height !== 864)
        throw new Error('试衣成品需要一张 576 × 864 的图片')
      break
    case 'matte':
    case 'keyer':
      if (rest.length !== 2 || !outputs.every(aligned)) throw new Error('抠像需要与原片同步的成片、透明度和前景视频')
      break
    case 'clean':
      if (rest.length || !aligned(main)) throw new Error('视频消除不得改变原片尺寸和时长')
      break
    case 'manga':
      if (!pages || pages.length !== media.length - spec.names.length || outputs.length !== pages.length || !outputs.every(sourceImage))
        throw new Error('分镜与漫画原页数量或尺寸不符')
      evidence = { pages }
      break
    case 'tween':
      if (
        main.kind !== 'video' ||
        main.width !== original?.width ||
        main.height !== original.height ||
        main.fps !== spec.fps ||
        Math.round(main.fps * main.duration) !== spec.count + 2 ||
        rest.length !== spec.count ||
        !rest.every((f) => sourceImage(f))
      )
        throw new Error('补间结果缺少中间帧，或预览片段与线稿不符')
      break
    case 'ocr':
    case 'retype':
      if (spec.kind === 'ocr' || spec.verify) {
        if (!lines || (spec.kind === 'retype' && (!passes || passes > spec.repairs + 1))) throw new Error('缺少文字识别或改字复检结果')
        evidence = spec.kind === 'ocr' ? { lines } : { lines, passes }
      }
      if (rest.length) throw new Error('文字工具只能返回一张结果图')
      break
    case 'concept':
      if (
        !instances ||
        instances.length > spec.limit ||
        rest.length !== 2 * instances.length ||
        !outputs.every((f) => png(f) && matches(f))
      )
        throw new Error('语义选区需要合成图、每个主体及其对应的同尺寸黑白蒙版')
      evidence = { instances }
      layerCount = instances.length
      break
    case 'spatial':
      if (!cameras || cameras.length !== media.length || rest.length !== media.length || !rest.every(png))
        throw new Error('多视角运镜需要为每个视角返回一张深度图和一组相机参数')
      evidence = { cameras }
      break
    case 'colorize':
      if (outputs.length !== media.length - 2 || !outputs.every(png)) throw new Error('上色结果与目标线稿数量或格式不符')
      break
    case 'separate':
      if (main.kind !== 'audio' || rest.length !== 1 || rest[0]?.kind !== 'audio' || Math.abs(rest[0].duration - main.duration) > 0.001)
        throw new Error('声音选区应返回时长一致的目标音轨与剩余音轨')
      break
    case 'layerd':
    case 'layered':
      if (!rest.length || rest.length > spec.layers || !outputs.every((f) => png(f) && matches(f)))
        throw new Error('拆层需要合成图和同尺寸的 PNG 图层')
      layerCount = rest.length
      break
    case 'track': {
      const path = trajectorySchema.safeParse(trajectory)
      if (!path.success || rest.length !== 1 || rest[0]?.kind !== 'video' || !matches(rest[0]))
        throw new Error('追踪需要效果视频、蒙版视频和完整运动轨迹')
      points = path.data
      break
    }
    case 'videoEdit':
    case 'remake':
    case 'lip':
    case 'retarget':
    case 'fusion':
    case 'annotate':
    case 'direct':
    case 'reference':
    case 'move':
    case 'portrait':
    case 'relight':
      if (rest.length) throw new Error('创作工具一次只能返回一个成品')
  }
  return { main, rest, layerCount, points, evidence }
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
  async storePaid(call: Followed | undefined, job: Job, made: Made, since: number, machineBackend?: string): Promise<Result[]> {
    try {
      const sentTo = call ? this.#use.paid.find(call.id)?.to?.backend : machineBackend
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
    const studio = job.recipe.creation?.studio
    const share = studio ? made.cost : made.cost && { ...made.cost, amount: made.cost.amount / made.outputs.length }
    const provenance = this.#use.backends.provenance(job, sentTo)
    const modelName = provenance?.models.find((m) => m.kind === 'model')?.name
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
    if (made.mesh !== undefined && studio?.spec.kind !== 'scene3d' && studio?.spec.kind !== 'model3d')
      throw new Error('此工具不接收模型附件')
    if (studio) {
      const { main, rest, layerCount, points, evidence } = studioParts(studio, made)
      const mesh = made.mesh && (await this.#use.project.putMesh(made.mesh))
      const store = (file: Output) => storeMedia(this.#use.project, file, label)
      const result: Result = { ...(await store(main)), made: record }
      if (mesh) result.mesh = mesh
      if (evidence) result.studioData = evidence
      if (points) result.tracking = { mask: studioMedia(await store(rest[0]!)), points }
      else {
        const layers: Layer[] = []
        const extras: StudioMedia[] = []
        for (const [i, file] of rest.entries()) {
          const part = await store(file)
          if (i < layerCount)
            layers.push({
              asset: part.asset,
              name: (studio.spec.kind === 'concept' ? '主体 ' : '图层 ') + (i + 1),
              x: 0,
              y: 0,
              scale: 1,
              opacity: 1,
              visible: true,
            })
          else extras.push(studioMedia(part))
        }
        if (layers.length) result.layers = layers
        if (extras.length) result.extras = extras
      }
      results.push(result)
    } else {
      const meta: ExportMeta = {
        name: titleAt(this.#use.edits.bus.document, job.node) ?? '',
        ...exportedMade(job.recipe, provenance),
        ...(made.seed === undefined ? {} : { seed: made.seed }),
        ...(modelName ? { modelName } : {}),
        edits: [],
      }
      for (const output of made.outputs) {
        if (output.kind === 'image') await this.#use.backends.embed(output.file, output.mime, meta)
        const media = await storeMedia(this.#use.project, output, label)
        results.push({ ...media, made: record })
      }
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
    const { bus } = this.#use.edits
    const p = readImage(bus.document.nodes[node])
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
    const now = bus.document.nodes[node]
    if (origin && now && p.results.length && now.params['current'] !== p.current)
      this.#use.redrawn(origin, { ...now, params: { ...now.params, current: p.current } })
    const call = origin?.call === undefined ? undefined : runEntry(origin.call, node)
    for (const by of [origin?.turn, origin?.actor, call]) if (by !== undefined) this.#generated.set(by, this.generated(by) + results.length)
    return true
  }
}
