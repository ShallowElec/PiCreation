/**
 * The tools that spend: a plan put to the person before paid or many-step work, runs started through the budget
 * gate, and a wait for what they made. A run handle stands for one run of a picture, not for the picture, so a wait
 * never takes a later run of the same picture for the one it waits on.
 */
import type { Cost, JobStatus } from '@picreation/plugin-api'
import { z } from 'zod'
import { OWNER } from '../auth'
import { chooseModel, selectedOffering } from '../computeTarget'
import { assetUri } from '../mcp/resources'
import type { RunPlace, RunQueue } from '../runs'
import { SETTLED, type OpenRequest, type RunKind } from '../shared/api'
import type { Session } from '../session'
import { withoutSecrets } from '../said'
import { readFilm } from '../shared/film'
import { filmUnderWay } from '../shared/filmExport'
import { money, readImage, runSockets, stepChain, type GenerationRecord, type ImageParams } from '../shared/image'
import { kindOf, stillOf, type MediaAsset } from '../shared/media'
import { assetType } from '../shared/mediaId'
import { KernelError } from '../shared/rpc'
import { costSchema, resultsOf, staleSteps } from '../shared/steps'
import { type SpendGate } from '../spend'
import { installs } from './acts'
import { asked } from './asked'
import { checkFilmExport, exportVersion } from './filmRender'
import { handle } from './handles'
import { jobOf, runHandle, startedIn } from './longWork'
import { downscale } from './picture'
import { costText, excerpt, PAUSED, plural, studioEvidence } from './read'
import { MAX_IMAGES, type ToolContext, type ToolRegistry, type ToolResult } from './registry'

export interface RunToolsOptions {
  spend: Pick<SpendGate, 'estimate'>
}

/** The longest a wait may last: a model call held open longer than this times out at many providers. */
const MAX_WAIT_S = 60

/** A result or edit-step output a run made. */
interface Made extends MediaAsset {
  /** The picture to show of it; none for sound. */
  still?: string
  /** Zero-based take for edit_timeline, distinct from inspect_item's one-based selection. */
  result?: number
  seed?: number
  cost?: Cost
  studio?: string
  made?: GenerationRecord
}

/** Whether a run will end without anyone doing anything: a held one waits for the person, however long a wait lasts. */
const going = (place: RunPlace) => (place.state === 'queued' && !place.paused) || place.state === 'running'

/** What `kind` of run of `p` made at or after `since`: its new results, or those of its edit steps, each run's cost with its first. */
function madeSince(p: ImageParams, kind: RunKind, since: number): Made[] {
  if (kind === 'generate')
    return p.results.flatMap((r, index) => {
      if (r.made?.at === undefined || r.made.at < since) return []
      // OCR can return the source itself. Only an explicit inspection should send its pixels or text to an agent.
      const studio = r.made.recipe.creation?.studio
      const still = studio ? undefined : stillOf(r)
      return [
        {
          asset: r.asset,
          kind: r.kind,
          duration: r.duration,
          result: index,
          ...(still === undefined ? {} : { still }),
          width: r.width,
          height: r.height,
          seed: r.made.seed,
          made: r.made,
          ...(studio && {
            studio: [
              `inspect_item with result:${index + 1}`,
              ...(r.mesh
                ? [
                    `GLB available for scene3d or export_studio glb; ${kindOf(r)} preview${r.duration ? ` ${r.duration}s` : ''}${r.fps ? ` ${r.fps} fps` : ''}`,
                  ]
                : []),
              ...(r.layers ? [`${plural(r.layers.length, 'layer')}; edit_layers or export_layers`] : []),
              ...(r.tracking ? ['mask and trajectory; reuse with edit_studio or motion'] : []),
              ...(r.extras ? [plural(r.extras.length, 'extra')] : []),
              ...studioEvidence(r.studioData),
              ...(r.made.note ? [`note: ${JSON.stringify(excerpt(withoutSecrets(r.made.note), 500))}`] : []),
            ].join(' · '),
          }),
          ...(r.made.cost ? { cost: r.made.cost } : {}),
        },
      ]
    })
  return stepChain(p).flatMap(({ output }) =>
    resultsOf(output).flatMap((r, i, all) => {
      const { at, seed, cost } = r.made
      if (at === undefined || at < since) return []
      const still = stillOf(r)
      return [
        {
          asset: r.asset,
          kind: r.kind,
          duration: r.duration,
          ...(still === undefined ? {} : { still }),
          width: r.width,
          height: r.height,
          ...(seed === undefined ? {} : { seed }),
          ...(cost && all[i - 1]?.made.at !== at ? { cost } : {}),
        },
      ]
    }),
  )
}

/** Where a run is, in a few words for the model. */
function placeText(place: RunPlace, made: number, runs: RunQueue, node: string): string {
  if (place.state === 'running') {
    const state = runs.states().find((r) => r.node === node)
    return state?.state === 'running' ? `running ${Math.round(state.progress * 100)}%` : 'running'
  }
  if (place.state === 'failed') return `failed: ${excerpt(place.message, 200)}`
  if (place.state === 'queued') return place.paused ? PAUSED : 'queued'
  return made ? `done, ${plural(made, 'new result')}` : 'stopped without a result: it was cancelled, or its picture was deleted'
}

/** Waits until `done` holds after a change, `ms` have passed, or `signal` aborts, whichever comes first. */
function until(runs: { listen(check: () => void): () => void }, done: () => boolean, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (done() || signal.aborted) {
      resolve()
      return
    }
    const end = () => {
      clearTimeout(timer)
      stop()
      signal.removeEventListener('abort', end)
      resolve()
    }
    const timer = setTimeout(end, ms)
    const check = () => {
      if (done()) end()
    }
    const stop = runs.listen(check)
    signal.addEventListener('abort', end, { once: true })
  })
}

/** How long a run that was called off has to end, as its platform is told: past that it is told of as under way. */
const STOPS_MS = 15_000
/** Waits for the runs of `nodes` just called off: none is one under way to be told of, and what it leaves open is known once it ends. */
const stopped = ({ session: { runs }, signal }: ToolContext, nodes: string[]) =>
  until(runs, () => !nodes.some((node) => runs.stopping(node)), STOPS_MS, signal)

/** Who asks what a run would cost, for whom, and until when. */
const asking = ({ actor, account, signal }: ToolContext) => ({ actor, signal, ...(account === undefined ? {} : { account }) })

/** How a job stands at platform `at`, for the model. */
const STANDS: Record<JobStatus, (at: string) => string> = {
  running: (at) => `${at} is still working on it. Call recover_run again later.`,
  completed: (at) => `${at} did it, and it is paid for. What it made is on its way to the picture.`,
  failed: (at) => `${at} made nothing of it, so the picture can be run again.`,
  unknown: (at) => `${at} does not say how it stands. Call recover_run again later, or ask the person to look there.`,
}

/** Motion transfer decodes a video even when the scene renders only one frame. */
export async function missingFor({ session, missing }: ToolContext, nodes: string[], document = session.bus.document) {
  const video = nodes.some((node) => {
    const p = readImage(document.nodes[node])
    const spec = p?.recipe?.creation?.studio?.spec
    return (
      p?.recipe?.output === 'video' ||
      (spec?.kind === 'scene3d' && spec.objects.some((o) => o.rig?.motion !== undefined)) ||
      p?.results.some((r) => kindOf(r) === 'video')
    )
  })
  return video ? missing('ffmpeg') : null
}

/** A lookup or a wait for an existing paid job makes no new request, even on a platform now outside the target. */
export function checkGeneration(ctx: ToolContext, nodes: string[], anew = false, document = ctx.session.bus.document): void {
  const { compute, session, account } = ctx
  const group = ctx.comparison?.candidates
  const variant = ctx.comparison?.pendingVariant
  if (variant && nodes.includes(variant) && nodes.some((id) => id !== variant))
    throw new KernelError('invalid', 'Submit only the revision. Do not order the original pictures again.')
  if (group && group.size > 1 && nodes.some((id) => group.has(id))) {
    let complete = nodes.every((id) => group.has(id))
    for (const [id, before] of group) {
      if ((readImage(document.nodes[id])?.results.length ?? 0) > before) {
        if (nodes.includes(id))
          throw new KernelError('refused', 'This batch has already returned results. Inspect them instead of resubmitting.')
      } else if (!nodes.includes(id)) complete = false
    }
    if (!complete) throw new KernelError('invalid', 'Submit the outstanding candidate cards together, without unrelated cards.')
  }
  if (!compute) return
  let offering: ReturnType<typeof selectedOffering> | undefined
  for (const node of nodes) {
    if (session.runs.has(node) || (!anew && session.lostJob(node, account) !== undefined)) continue
    const recipe = readImage(document.nodes[node])?.recipe
    if (!recipe) continue
    offering ??= selectedOffering(ctx.offering?.(), compute)
    chooseModel(
      offering,
      compute,
      recipe,
      undefined,
      runSockets(document, node, recipe, offering).filter((role) => role !== 'prompt'),
    )
  }
}

/** Runs already under way are returned too. Only a sequence already over before the call can be a stale result. */
export function beforeRuns({ session: { runs } }: ToolContext, nodes: readonly string[]): Map<string, number | undefined> {
  return new Map(nodes.map((node) => [node, runs.has(node) ? undefined : runs.latest(node)]))
}

/** A call through the catalogue starts the same numbered runs as generate, including held runs resumed in place. */
export function runHandles(
  ctx: ToolContext,
  kind: RunKind | 'held',
  nodes: string[],
  since: number,
  before: ReadonlyMap<string, number | undefined>,
): string[] {
  const { runs } = ctx.session
  const held = kind === 'held' ? new Map(runs.states().map((r) => [r.node, r.kind])) : undefined
  return [...new Set(nodes)].flatMap((node) => {
    const seq = runs.latest(node)
    if (seq === undefined || seq === before.get(node)) return []
    return [runHandle(ctx, node, kind === 'held' ? (held?.get(node) ?? 'generate') : kind, since)]
  })
}

/** The paid requests of the caller's person for picture `node` whose end is not known, the oldest first. */
const openOf = ({ session, account }: ToolContext, node: string): OpenRequest[] =>
  session.openRequests(account ?? OWNER).filter((r) => r.node === node && !SETTLED.has(r.status))

/**
 * Why no `what` run of `nodes` is to start for an agent, in words for the model; undefined when they may. A picture with
 * a paid request whose end is not known may be paid for twice, unless the run waits for that request's job itself, or
 * is of edit steps and the request was for something else.
 */
function openBlocker(ctx: ToolContext, nodes: string[], what: RunKind): string | undefined {
  const open = nodes.flatMap((node) => {
    if (ctx.session.runs.has(node)) return []
    const all = openOf(ctx, node)
    const waits = all.some((r) => r.kind === 'generate' && r.reconnects)
    const p = readImage(ctx.session.bus.document.nodes[node])
    const runs = new Set(p ? staleSteps(stepChain(p)).map(({ step }) => step.id) : [])
    const left = what === 'generate' ? (waits ? [] : all) : all.filter((r) => !r.reconnects && r.step !== undefined && runs.has(r.step))
    return left.slice(-1).map((r) => ({ picture: ctx.handles.of('p', node), at: r.platform ?? 'its platform' }))
  })
  if (!open.length) return undefined
  return (
    `Not started. ${open.map(({ picture, at }) => `${picture} has a paid request at ${at} whose end is not known`).join('; ')}, ` +
    'so running it now may pay for it twice. Call recover_run for what became of it. ' +
    'Another is ordered only once the person has taken that request off the run queue (移出列表): ask them.'
  )
}

/**
 * Starts `what` runs of `nodes` through the budget gate as the caller, and says in a line for each picture the handle
 * of the run it started and where that run is, or that there was nothing to run. Refuses when the gate does, and while a
 * paid request of one of them is open that its run would not wait for (`openBlocker`).
 */
export async function startRuns(ctx: ToolContext, nodes: string[], what: RunKind): Promise<string[]> {
  const { session, handles } = ctx
  await stopped(ctx, nodes)
  const blocked = openBlocker(ctx, nodes, what)
  if (blocked !== undefined) throw new KernelError('refused', blocked)
  const before = beforeRuns(ctx, nodes)
  const under = new Set(session.runs.states().flatMap((r) => (r.state === 'failed' ? [] : [r.node])))
  const since = Date.now()
  const lost = new Set(what === 'generate' ? nodes.filter((node) => session.lostJob(node, ctx.account) !== undefined) : [])
  // Nothing starts where all of it is under way already, so nothing is asked.
  if (!nodes.every((node) => under.has(node))) await ctx.spend({ kind: what, nodes })
  const lines: string[] = []
  for (const node of nodes) {
    const seq = session.runs.latest(node)
    const picture = handles.of('p', node)
    // Edit steps that are all up to date queue no run, so the newest run is still the one from before.
    if (seq === undefined || seq === before.get(node)) {
      lines.push(`${picture}: nothing to run, its edit steps are up to date.`)
      continue
    }
    const place = session.runs.where(node, seq)
    lines.push(
      `${runHandle(ctx, node, what, since)} for ${picture}: ${placeText(place, 0, session.runs, node)}` +
        `${under.has(node) && !(place.state === 'queued' && place.paused) ? ', already under way, so not started again' : ''}` +
        `${lost.has(node) ? '. It waits for a job of it that was lost, at no cost; only the person can order a new one' : ''}.`,
    )
  }
  return lines
}

export function registerRunTools(registry: ToolRegistry, options: RunToolsOptions): void {
  registry.register({
    name: 'generate',
    title: '生成',
    description:
      'Starts runs: making images, audio or video from recipes including edit_studio, then running enabled edit steps (what: generate), or ' +
      'running only their edit steps that are out of date (what: steps). Returns a run handle for each picture at once, with the estimate; the person sees the runs ' +
      'on the canvas. A paid run may have to wait for the person to say yes. Call wait_for_run ' +
      'only when your reply depends on the results.',
    effect: 'run',
    input: z.object({
      items: asked('', z.array(handle('p')).min(1)),
      what: asked('运行', z.enum(['generate', 'steps']).default('generate'), { words: { generate: '生成', steps: '编辑步骤' } }),
    }),
    source: 'builtin',
    does: ['run', 'runSteps'],
    targets: ({ items }) => items,
    async acts({ items, what }, ctx) {
      if (what === 'generate') checkGeneration(ctx, items)
      return [
        {
          does: what === 'generate' ? 'run' : 'runSteps',
          spends: { kind: what, nodes: items },
          known: [installs(await missingFor(ctx, items))],
        },
      ]
    },
    async run({ items, what }, ctx) {
      const { session, handles } = ctx
      const nodes = [...new Set(items)]
      const gone = nodes.find((node) => !readImage(session.bus.document.nodes[node]))
      if (gone !== undefined)
        throw new KernelError('not-found', `${handles.of('p', gone)} is no longer on the canvas. Find it again with find_items.`)
      await stopped(ctx, nodes)
      const estimate = await options.spend.estimate({ ...asking(ctx), kind: what, nodes })
      // Existing cards can have older takes. Snapshot before submission, but bind the batch only if it starts.
      const { comparison } = ctx
      let batch: Map<string, number> | undefined
      if (
        ctx.mode === 'auto' &&
        comparison &&
        !comparison.candidates &&
        !ctx.filmGoal &&
        what === 'generate' &&
        nodes.length <= MAX_IMAGES
      ) {
        batch = new Map()
        for (const id of nodes) {
          const p = readImage(session.bus.document.nodes[id])
          if (p?.recipe?.output !== 'image' || p.recipe.creation?.studio || p.recipe.count !== 1 || p.shotId || p.steps.length) {
            batch = undefined
            break
          }
          batch.set(id, p.results.length)
        }
      }
      const lines = await startRuns(ctx, nodes, what)
      if (batch && comparison) comparison.candidates = batch
      return { text: [`Estimate: ${costText(estimate.cost, estimate.unpriced)}.`, ...lines].join('\n') }
    },
  })

  registry.register({
    name: 'recover_run',
    title: '找回任务',
    description:
      'Finds out what became of the paid requests of a picture whose end is not known, at no cost: waits again for a job ' +
      'its platform still has, which gives a run handle, or asks the platform how it stands and fetches what it made. ' +
      'It never orders anything.',
    effect: 'run',
    input: z.object({ picture: asked('', handle('p')) }),
    source: 'builtin',
    does: ['reconnect', 'checkRequest'],
    targets: ({ picture }) => [picture],
    async acts({ picture }, ctx) {
      const known = [installs(await missingFor(ctx, [picture]))]
      return [
        { does: 'reconnect', known },
        { does: 'checkRequest', known },
      ]
    },
    async run({ picture: node }, ctx) {
      const { session, account = OWNER } = ctx
      const picture = ctx.handles.of('p', node)
      const lines: string[] = []
      // The newest first, as a picture has one run at a time.
      for (const r of openOf(ctx, node).reverse()) {
        const at = r.platform ?? 'its platform'
        if (r.reconnects && !session.runs.has(node)) {
          const since = Date.now()
          session.reconnect(account, r.id)
          lines.push(`${runHandle(ctx, node, r.kind ?? 'generate', since)} for ${picture}: waiting for its job at ${at} again.`)
        } else if (r.checkable) {
          const stands = await session.checkRequest(account, r.id)
          const kept = `${at} did it, and it is paid for, but its edit step was deleted: it is fetched once an undo brings that back.`
          lines.push(`${picture}: ${r.homeless && stands === 'completed' ? kept : STANDS[stands](at)}`)
        } else {
          const page = r.page ? ` (${r.page})` : ''
          lines.push(
            `${picture}: whether ${at} got the request is not known, and it cannot be asked about. Ask the person to look there${page}, ` +
              'and to take the request off the run queue (移出列表) if another is to be ordered.',
          )
        }
      }
      return { text: lines.join('\n') || `${picture} has no paid request whose end is not known.` }
    },
  })

  registry.register({
    name: 'wait_for_run',
    title: '等待结果',
    description:
      `Waits up to ${MAX_WAIT_S} s for pictures, downloads, installs, exports and checks (r…) and film jobs (j…), and reports each. ` +
      `Use inspect_item for studio results. Other new pictures include previews (the first ${MAX_IMAGES}) unless images is false. ` +
      'Those pictures and exported films have picreation://asset links. Check visible details against the brief before choosing or refining.',
    effect: 'read',
    maxImages: MAX_IMAGES,
    input: z.object({
      runs: z.array(z.union([handle('r'), handle('j')])).min(1),
      images: z.boolean().default(true).describe('Include previews for visual inspection.'),
      timeout_s: z.int().min(1).max(MAX_WAIT_S).default(MAX_WAIT_S).describe('How long to wait at most, in seconds'),
    }),
    source: 'builtin',
    does: [],
    async run({ runs, timeout_s, images }, ctx) {
      const { session, handles } = ctx
      const known = startedIn(session)
      // The dispatcher has resolved the r and j handles. Only a film can outlive both in-memory run tables.
      const list = runs.map((id) => ({ id, run: known.get(id), work: jobOf(ctx, id) }))
      const films = list.some(({ run, work }) => !run && !work)
      const done = () =>
        list.every(({ id, run, work }) => {
          if (work) return work.over
          if (run) return !going(session.runs.where(run.node, run.seq))
          return !filmUnderWay(session.films.get(id))
        })
      const listen = (check: () => void) => {
        const stopRuns = list.some(({ run }) => run) ? session.runs.listen(check) : undefined
        const stopFilms = films ? session.films.watch(check) : undefined
        for (const { work } of list) if (work && !work.over) work.listeners.add(check)
        return () => {
          stopRuns?.()
          stopFilms?.()
          for (const { work } of list) work?.listeners.delete(check)
        }
      }
      await until({ listen }, done, timeout_s * 1000, ctx.signal)
      const lines: string[] = []
      const shown: Made[] = []
      let more = 0
      const still: string[] = []
      const links: NonNullable<ToolResult['links']> = []
      const records = films
        ? new Map(
            readFilm(session.bus.document.nodes).film.episodes.flatMap((e) =>
              e.exports.map((item) => [item.id, { episodeId: e.id, record: item }] as const),
            ),
          )
        : undefined
      for (const { id, run, work } of list) {
        const handle = handles.of(run || work ? 'r' : 'j', id)
        if (work) {
          if (!work.over) still.push(handle)
          lines.push(`${handle} ${work.action}: ${work.status()}`)
          continue
        }
        if (!run) {
          const job = session.films.get(id)
          const found = records?.get(id)
          const version = exportVersion(ctx, job, found)
          if (job && (job.state === 'running' || job.state === 'queued')) {
            still.push(handle)
            lines.push(`${handle}: ${job.state} ${job.progress}%.${version}`)
          } else if (job && job.state !== 'done') {
            // The bus may already hold the record when saving it to disk failed.
            lines.push(
              `${handle}: ${job.state}${job.error ? `: ${excerpt(job.error, 200)}` : ''}.${version} Check read_film before retrying.`,
            )
          } else if (found) {
            const { episodeId, record } = found
            const { available, note } = await checkFilmExport(ctx, episodeId, record)
            if (!available) {
              lines.push(`${handle}: ${note}${version}`)
              continue
            }
            const { asset } = record.video
            const name = `${handle}.${asset.split('.').at(-1)}`
            links.push({ asset, name, mime: assetType(asset) })
            lines.push(`${handle}: done, ${record.frames} frames at ${record.fps} fps. ${assetUri(asset)}${version} ${note}`)
            for (const warning of record.warnings ?? []) lines.push(`  ${excerpt(warning.message, 200)}`)
            if (record.subtitles) lines.push(`  SRT: ${JSON.stringify(record.subtitles)}`)
          } else if (job?.kind === 'transcribe') lines.push(`${handle}: transcription done.`)
          else if (job?.kind === 'export')
            lines.push(`${handle}: no saved file.${version} Use read_film to review the cut and export_film again.`)
          else throw new KernelError('not-found', `${handle} has no file in this project. Use read_film for current exports.`)
          continue
        }
        const p = readImage(session.bus.document.nodes[run.node])
        const made = p ? madeSince(p, run.kind, run.since) : []
        const place = session.runs.where(run.node, run.seq)
        if (going(place)) still.push(handle)
        lines.push(`${handle} for ${handles.of('p', run.node)}: ${placeText(place, made.length, session.runs, run.node)}.`)
        let sampling: string | undefined
        for (const m of made) {
          const parts = [`  ${m.studio ?? assetUri(m.asset)}`, `${m.width}×${m.height}`]
          if (m.result !== undefined) parts.push(`edit_timeline result: ${m.result}`)
          parts.push(`${kindOf(m)}${m.duration === undefined ? '' : ` ${m.duration} s`}`)
          if (m.seed !== undefined) parts.push(`seed ${m.seed}`)
          if (m.cost) parts.push(`cost ${money(m.cost)}`)
          if (images && m.still !== undefined) {
            if (shown.length === MAX_IMAGES) more++
            else {
              shown.push(m)
              if (ctx.comparison?.candidates?.has(run.node)) parts.push(`preview ${shown.length}`)
              // A later edit may have changed the card. Report the saved request, once per distinct setting in this batch.
              if (m.made?.recipe.output === 'image') {
                const { steps, cfg, sampler, scheduler } = m.made.recipe
                const requested = JSON.stringify({ steps, cfg, sampler, scheduler })
                if (requested !== sampling) parts.push(`Requested sampling: ${requested}`)
                sampling = requested
              }
            }
          }
          lines.push(parts.join(' · '))
        }
      }
      if (still.length) lines.push(`Still under way after ${timeout_s} s: ${still.join(' ')}. Call wait_for_run again to keep waiting.`)
      if (more) lines.push(`Images of the first ${MAX_IMAGES} new results are attached; ${more} more are only linked.`)
      const group = ctx.comparison?.candidates
      if (
        ctx.comparison?.vision &&
        group &&
        shown.length &&
        !still.length &&
        list.some(({ run }) => run && group.has(run.node)) &&
        [...group].every(([id, before]) => (readImage(session.bus.document.nodes[id])?.results.length ?? 0) > before)
      ) {
        const ids = Array.from(group.keys(), (node) => handles.of('p', node))
        const limit = ctx.limits?.pictures
        lines.push(`Compare ${ids.join(', ')} with the brief. Review any missing previews with inspect_item, images:true.`)
        if (ctx.mode === 'auto' && group.size < MAX_IMAGES && !limit?.fixedSeed && limit?.remaining !== 0)
          lines.push(
            'If none qualifies and budget permits, inspect_item on the closest, then create_pictures with one variantOf it and a revised prompt addressing the gap. Generate only the new card and compare again. Stop if no improvement.',
          )
        if (group.size > 1)
          lines.push(
            'Use show with items:[one winning picture handle], recommend:true. Explain why it works and any gaps. The receipt already names the winner and count.',
          )
      }
      if (shown.length && ctx.limits?.pictures?.remaining === 0)
        lines.push(
          'No new picture is authorized. A revision can be suggested in the reply without changing the card or starting another run.',
        )
      return { text: lines.join('\n'), ...(images && { images: await imagesOf(session, shown) }), ...(links.length && { links }) }
    },
  })

  registry.register({
    name: 'propose_plan',
    title: '提出计划',
    description:
      'For where every change is asked about, or the person is to choose: puts the calls you mean to make to them as one question, whose ' +
      'lines they can each say no to, with what the app finds of each, such as its price. Each yes lets that one call through as ' +
      'the plan has it. Give each line the tool and its whole arguments, as in the call itself. Where a card does not exist yet, ' +
      'write $1 for the first card that line 1 makes, and give the runs of it an estimate. Leave out calls that only look.',
    effect: 'read',
    input: z.object({
      summary: z.string().min(1).describe('What the plan does, in a sentence for the person, in their language'),
      lines: z
        .array(
          z.object({
            tool: z.string().describe('The name of the tool'),
            args: z.record(z.string(), z.json()).describe('Its arguments, as the call will have them'),
            why: z.string().optional().describe('What it is for, in words for the person, in their language'),
            estimate: costSchema
              .extend({ currency: z.string().regex(/^[A-Z]{3}$/) })
              .optional()
              .describe('For a run that cannot be priced yet: what you expect it to cost, which a yes covers up to'),
          }),
        )
        .min(1),
    }),
    source: 'builtin',
    does: [],
    run: async ({ summary, lines }, ctx) => ctx.plan(summary, lines),
  })
}

/** `made` as images a model is shown, from the files of the project the call began in. */
async function imagesOf(session: Session, made: Made[]): Promise<NonNullable<ToolResult['images']>> {
  const images = await Promise.all(
    made.map(async ({ still }) => {
      const path = still === undefined ? null : session.project.assetPath(still)
      return still === undefined || path === null ? [] : [{ asset: still, ...(await downscale(path)) }]
    }),
  )
  return images.flat()
}
