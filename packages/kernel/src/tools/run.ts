/**
 * The tools that spend: a plan the person approves before paid or many-step work, runs started through the budget
 * gate, and a wait for what they made. A run handle stands for one run of a picture, not for the picture, so a wait
 * never takes a later run of the same picture for the one it waits on.
 */
import type { Actor } from '@picreation/core'
import type { Cost, JobStatus } from '@picreation/plugin-api'
import { z } from 'zod'
import { OWNER } from '../auth'
import type { RunPlace, RunQueue } from '../runs'
import { SETTLED, type OpenRequest, type RunKind } from '../shared/api'
import type { Session } from '../session'
import type { AskAnswer, AskRequest } from '../shared/ask'
import { kindOf, money, readImage, stepChain, stillOf, sumCosts, type ImageParams } from '../shared/image'
import { KernelError } from '../shared/rpc'
import { costSchema, resultsOf, staleSteps } from '../shared/steps'
import { NOTHING, type SpendGate } from '../spend'
import type { Plans } from './dispatcher'
import { installs } from './acts'
import { handle } from './handles'
import { downscale } from './picture'
import { costText, excerpt, PAUSED, plural } from './read'
import type { ToolContext, ToolRegistry, ToolResult } from './registry'

export interface RunToolsOptions {
  spend: Pick<SpendGate, 'estimate'>
  /** Where `propose_plan` puts what the person approved, which the dispatcher holds the turn's calls to. */
  plans: Plans
  ask(request: AskRequest, signal?: AbortSignal): Promise<AskAnswer>
  /** The budget of the person `account`. */
  budget(account: string): Cost | null
  /** What a turn may spend when its plan's estimate comes to less. */
  turnCap(): Cost
}

/** The longest a wait may last: a model call held open longer than this times out at many providers. */
const MAX_WAIT_S = 60
/** New results a wait shows as images; the rest it links to. */
const MAX_IMAGES = 4
/** How much above its estimate a plan's cap starts, since an estimate is only about what a run will cost. */
const HEADROOM = 1.2
const MAX_ITEMS = 50
const MAX_STEPS = 20
/** Pictures to be deleted that a plan's question names; the rest it counts. */
const MAX_NAMED = 10

/** One run that `generate` started or found under way, as its handle stands for it. */
interface Started {
  node: string
  /** Its number in the run queue, which tells it from the picture's runs before and after it. */
  seq: number
  kind: RunKind
  /** When it was asked for: what the picture got since then, it made. */
  since: number
}

/** A result or edit-step output a run made. */
interface Made {
  asset: string
  /** The picture to show of it; none for sound. */
  still?: string
  width: number
  height: number
  seed?: number
  cost?: Cost
}

/** Whether a run will end without anyone doing anything: a held one waits for the person, however long a wait lasts. */
const going = (place: RunPlace) => (place.state === 'queued' && !place.paused) || place.state === 'running'

/** What `kind` of run of `p` made at or after `since`: its new results, or those of its edit steps, each run's cost with its first. */
function madeSince(p: ImageParams, kind: RunKind, since: number): Made[] {
  if (kind === 'generate')
    return p.results.flatMap((r) => {
      if (r.made?.at === undefined || r.made.at < since) return []
      const still = stillOf(r)
      return [
        {
          asset: r.asset,
          ...(still === undefined ? {} : { still }),
          width: r.width,
          height: r.height,
          seed: r.made.seed,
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

/** Waits until `done` holds after a change to `runs`, `ms` have passed, or `signal` aborts, whichever comes first. */
function until(runs: RunQueue, done: () => boolean, ms: number, signal: AbortSignal): Promise<void> {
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
    const stop = runs.listen(() => {
      if (done()) end()
    })
    signal.addEventListener('abort', end, { once: true })
  })
}

/** How long a run that was called off has to end, as its platform is told: past that it is told of as under way. */
const STOPS_MS = 15_000
/** Waits for the runs of `nodes` just called off: none is one under way to be told of, and what it leaves open is known once it ends. */
const stopped = ({ session: { runs }, signal }: ToolContext, nodes: string[]) =>
  until(runs, () => !nodes.some((node) => runs.stopping(node)), STOPS_MS, signal)

const labelOf = (actor: Actor) => (actor.startsWith('external:') ? '外部 Agent' : 'Agent')

/** Who asks what a run would cost, for whom, and until when. */
const asking = ({ actor, account, signal }: ToolContext) => ({ actor, signal, ...(account === undefined ? {} : { account }) })

/** Why a plan was not approved, by how its question ended, for the model. */
const NOT_APPROVED = {
  decline: 'Declined: do not proceed with this plan. Ask the person what to change.',
  cancel: 'Not approved: the question was cancelled. Do not proceed with this plan.',
  timeout: 'Not approved: nobody answered in time. Do not proceed with this plan.',
  unavailable: 'Not approved: no page is open to ask the person. Do not proceed with this plan.',
} as const

/** How a job stands at platform `at`, for the model. */
const STANDS: Record<JobStatus, (at: string) => string> = {
  running: (at) => `${at} is still working on it. Call recover_run again later.`,
  completed: (at) => `${at} did it, and it is paid for. What it made is on its way to the picture.`,
  failed: (at) => `${at} made nothing of it, so the picture can be run again.`,
  unknown: (at) => `${at} does not say how it stands. Call recover_run again later, or ask the person to look there.`,
}

/** What a run of `nodes` would install first: FFmpeg, which everything that makes or edits a video on this machine needs. */
export async function missingFor({ session, missing }: ToolContext, nodes: string[]) {
  const video = nodes.some((node) => {
    const p = readImage(session.bus.document.nodes[node])
    return p?.recipe?.output === 'video' || p?.results.some((r) => kindOf(r) === 'video')
  })
  return video ? missing('ffmpeg') : null
}

/** The runs agents started in each project, by the id their handles stand for: the runs `wait_for_run` waits on. */
const started = new WeakMap<Session, Map<string, Started>>()
const startedIn = (session: Session) => {
  const runs = started.get(session) ?? new Map<string, Started>()
  started.set(session, runs)
  return runs
}

/** The handle, for the model, of the newest run of picture `node`, a `kind` asked for at `since`, which `wait_for_run` then knows. */
function runHandle({ session, handles }: ToolContext, node: string, kind: RunKind, since: number): string {
  const seq = session.runs.latest(node) ?? 0
  const id = `${node}#${seq}`
  const runs = startedIn(session)
  if (!runs.has(id)) runs.set(id, { node, seq, kind, since })
  return handles.of('r', id)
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
  const before = new Map(nodes.map((node) => [node, session.runs.latest(node)]))
  const under = new Set(session.runs.states().flatMap((r) => (r.state === 'failed' ? [] : [r.node])))
  const since = Date.now()
  const lost = new Set(what === 'generate' ? nodes.filter((node) => session.lostJob(node, ctx.account) !== undefined) : [])
  await ctx.spend({ kind: what, nodes })
  const lines: string[] = []
  for (const node of nodes) {
    const seq = session.runs.latest(node)
    const picture = handles.of('p', node)
    // Edit steps that are all up to date queue no run, so the newest run is still the one from before.
    if (seq === undefined || (seq === before.get(node) && !under.has(node))) {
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
      'Starts runs: making pictures from their recipes, then running their edit steps that are on (what: generate), or ' +
      'running only their edit steps that are out of date (what: steps). Returns a run handle for each picture at once, with the estimate; the person sees the runs ' +
      'on the canvas. A paid run past what the turn’s approved plan allows asks the person first. Call wait_for_run ' +
      'only when your reply depends on the results.',
    effect: 'run',
    input: z.object({
      items: z.array(handle('p')).min(1).max(MAX_ITEMS),
      what: z.enum(['generate', 'steps']).default('generate'),
    }),
    source: 'builtin',
    does: ['run', 'runSteps'],
    targets: ({ items }) => items,
    acts: async ({ items, what }, ctx) => [
      { does: what === 'generate' ? 'run' : 'runSteps', spends: true, known: [installs(await missingFor(ctx, items))] },
    ],
    async run({ items, what }, ctx) {
      const { session, handles } = ctx
      const nodes = [...new Set(items)]
      const gone = nodes.find((node) => !readImage(session.bus.document.nodes[node]))
      if (gone !== undefined)
        throw new KernelError('not-found', `${handles.of('p', gone)} is no longer on the canvas. Find it again with find_items.`)
      await stopped(ctx, nodes)
      const estimate = await options.spend.estimate({ ...asking(ctx), kind: what, nodes })
      return { text: [`Estimate: ${costText(estimate.cost, estimate.unpriced)}.`, ...(await startRuns(ctx, nodes, what))].join('\n') }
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
    input: z.object({ picture: handle('p') }),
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
      `Waits up to ${MAX_WAIT_S} s for runs to end, then says where each is. New results come as small images (the ` +
      `first ${MAX_IMAGES}) and as picreation://asset links to the full files.`,
    effect: 'read',
    maxImages: MAX_IMAGES,
    input: z.object({
      runs: z.array(handle('r')).min(1).max(MAX_ITEMS),
      timeout_s: z.int().min(1).max(MAX_WAIT_S).default(MAX_WAIT_S).describe('How long to wait at most, in seconds'),
    }),
    source: 'builtin',
    does: [],
    async run({ runs, timeout_s }, ctx) {
      const { session, handles } = ctx
      const known = startedIn(session)
      const list = runs.map((id) => {
        const run = known.get(id)
        if (!run) throw new KernelError('not-found', `${handles.of('r', id)} is no run of this project. Start runs with generate.`)
        return { id, ...run }
      })
      await until(session.runs, () => !list.some((r) => going(session.runs.where(r.node, r.seq))), timeout_s * 1000, ctx.signal)
      const lines: string[] = []
      const shown: Made[] = []
      let more = 0
      const still: string[] = []
      for (const run of list) {
        const p = readImage(session.bus.document.nodes[run.node])
        const made = p ? madeSince(p, run.kind, run.since) : []
        const place = session.runs.where(run.node, run.seq)
        if (going(place)) still.push(handles.of('r', run.id))
        lines.push(`${handles.of('r', run.id)} for ${handles.of('p', run.node)}: ${placeText(place, made.length, session.runs, run.node)}.`)
        for (const m of made) {
          lines.push(
            [
              `  picreation://asset/${m.asset}`,
              `${m.width}×${m.height}`,
              ...(m.seed === undefined ? [] : [`seed ${m.seed}`]),
              ...(m.cost ? [`cost ${money(m.cost)}`] : []),
            ].join(' · '),
          )
          if (m.still === undefined) continue
          if (shown.length < MAX_IMAGES) shown.push(m)
          else more++
        }
      }
      if (still.length) lines.push(`Still under way after ${timeout_s} s: ${still.join(' ')}. Call wait_for_run again to keep waiting.`)
      if (more) lines.push(`Images of the first ${MAX_IMAGES} new results are attached; ${more} more are only linked.`)
      return { text: lines.join('\n'), images: await imagesOf(session, shown) }
    },
  })

  registry.register({
    name: 'propose_plan',
    title: '提出计划',
    description:
      'Before paid or many-step work, shows the person the steps, the pictures they act on and what the runs will cost, ' +
      'and waits for their answer. Accepted, the turn may spend up to the cap they set and delete the pictures of its ' +
      'destructive steps without asking again. Declined: do not do it.',
    effect: 'read',
    input: z.object({
      summary: z.string().min(1).max(300).describe('What the plan does, in a sentence for the person, in their language'),
      steps: z
        .array(
          z.object({
            text: z.string().min(1).max(200).describe('The step, in words for the person, in their language'),
            effect: z.enum(['read', 'edit', 'run', 'destructive']),
            items: z
              .array(handle('p'))
              .max(MAX_ITEMS)
              .optional()
              .describe('The pictures it acts on: for run, those it runs, which are priced; for destructive, those it deletes'),
            what: z.enum(['generate', 'steps']).default('generate').describe('For run: make the pictures, or run their edit steps'),
          }),
        )
        .min(1)
        .max(MAX_STEPS),
      estimate: costSchema
        .extend({ currency: z.string().regex(/^[A-Z]{3}$/) })
        .optional()
        .describe('What you expect runs of pictures not made yet to cost, which cannot be priced before they exist'),
    }),
    source: 'builtin',
    does: [],
    async run({ summary, steps, estimate }, ctx) {
      const { session, turn, actor } = ctx
      if (turn === undefined)
        throw new KernelError('invalid', 'A plan is approved for a turn, and this call is part of none. Call start_task first.')
      const costs = await Promise.all(
        steps.map((s) =>
          s.effect === 'run' && s.items?.length
            ? options.spend.estimate({ ...asking(ctx), kind: s.what, nodes: s.items })
            : Promise.resolve(NOTHING),
        ),
      )
      const priced = sumCosts(costs.flatMap((c) => c.cost))
      const unknown = [...new Set(costs.flatMap((c) => c.unpriced.map((call) => call.platform)))].join('、')
      const total = sumCosts([...priced, ...(estimate ? [estimate] : [])])
      const turnCap = options.turnCap()
      // The cap is in the budget's currency, which what the turn spends is weighed against; with no budget, in that of
      // the kernel's estimates, never the model's, so the model does not pick the currency the person approves. What is
      // estimated in another currency is not covered, so those runs ask again when they start.
      const currency = options.budget(ctx.account ?? OWNER)?.currency ?? priced[0]?.currency ?? turnCap.currency
      const expected = total.find((c) => c.currency === currency)?.amount ?? 0
      const cap = Math.max(upToCent(expected * HEADROOM), turnCap.currency === currency ? turnCap.amount : 0)
      const uncovered = total.filter((c) => c.currency !== currency)
      const destructive = [...new Set(steps.flatMap((s) => (s.effect === 'destructive' ? (s.items ?? []) : [])))]
      const label = labelOf(actor)
      const rows = [
        ...steps.flatMap((s, i) => {
          const { cost, unpriced } = costs[i] ?? NOTHING
          if (!cost.length && !unpriced.length) return []
          return [{ label: s.text, cost: sumCosts(cost), ...(unpriced.length ? { unpriced: true } : {}) }]
        }),
        ...(estimate ? [{ label: `${label}估计的其余花费`, cost: [estimate] }] : []),
      ]
      const answer = await options.ask(
        {
          title: `${label}的计划`,
          message: summary,
          details: [
            {
              type: 'steps',
              steps: steps.map((s, i) => {
                const { cost } = costs[i] ?? NOTHING
                return { text: s.text, effect: s.effect, ...(cost.length ? { cost: sumCosts(cost) } : {}) }
              }),
            },
            ...(rows.length ? [{ type: 'costs' as const, rows, total }] : []),
            ...(uncovered.length
              ? [{ type: 'text' as const, text: `${uncovered.map(money).join(' + ')} 不在上限的币种里，开始这些运行时还会再问。` }]
              : []),
            ...(unknown ? [{ type: 'text' as const, text: `${unknown} 的价格未知，开始这些运行时可能还会再问。` }] : []),
            ...(destructive.length ? [{ type: 'text' as const, text: `同意后不再询问就会删除：${namesOf(session, destructive)}` }] : []),
          ],
          fields: { cap: { type: 'number', title: `这一轮最多花费（${currency}）`, min: 0, default: cap } },
          accept: '执行',
          decline: '取消',
          // Approving lets the turn spend money and delete without asking again, so no key press says yes.
          danger: true,
          origin: { kind: 'plan', label, ...nodeOf(steps) },
          ...(ctx.client === undefined ? {} : { client: ctx.client }),
        },
        ctx.signal,
      )
      if (answer.action !== 'accept') {
        // A plan declined leaves the turn with none, so an earlier yes does not outlast this no.
        options.plans.withdraw(session, actor, turn)
        return { text: NOT_APPROVED[answer.action] }
      }
      const amount = answer.values.cap
      if (typeof amount !== 'number') throw new Error('the answer to a plan has no cap')
      const approved = { amount, currency }
      options.plans.approve(session, actor, { turn, cap: approved, destructive })
      return {
        text:
          `Approved, cap ${money(approved)}: this turn may spend up to it without asking; runs past it ask the person.` +
          `${destructive.length ? ` It may delete ${destructive.map((id) => ctx.handles.of('p', id)).join(' ')} without asking again.` : ''}` +
          ' Go ahead with the plan.',
      }
    },
  })
}

/**
 * `amount` rounded up to a cent, so a cap is never below the estimate it is offered for, however small. The product is
 * cut to 12 digits first, so the noise of binary fractions (1.85 × 1.2 × 100 = 222.00000000000003) does not add a cent.
 */
function upToCent(amount: number): number {
  return Math.ceil(Number((amount * 100).toPrecision(12))) / 100
}

/** The picture the plan's question is about: the first one any step names. */
function nodeOf(steps: { items?: string[] | undefined }[]): { node?: string } {
  const node = steps.find((s) => s.items?.length)?.items?.[0]
  return node === undefined ? {} : { node }
}

/** The names of pictures `ids`, for the person, the first few of them. */
function namesOf(session: Session, ids: string[]): string {
  const names = ids.slice(0, MAX_NAMED).map((id) => {
    const name = readImage(session.bus.document.nodes[id])?.name
    return name ? `「${name}」` : '未命名图片'
  })
  return `${names.join('')}${ids.length > MAX_NAMED ? ` 等 ${ids.length} 张` : ''}`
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
