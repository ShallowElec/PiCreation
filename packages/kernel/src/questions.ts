/**
 * What agents asked the person in one project, and what they answered, in a file of the kernel's data folder: a call
 * that needs a yes ends at once, its question waits here as long as it takes, and the agent makes the call again once it
 * has the yes. Not in the project, which may come from someone else and would bring along yeses nobody here gave.
 *
 * A yes is for one line, of one agent, for the call as its arguments were (`digest`) and the cards as they were
 * (`cards`): of anything else the person is asked anew. It is used once, written so before the call does anything, so a
 * crash can lose a yes and never use one twice. What is said here to anyone is in the file first.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { Actor, Change as DocumentChange, CommandBus, ProjectDocument } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { z } from 'zod'
import type { Activity } from './activity'
import { changesOf } from './activityChanges'
import { agentKey } from './agentModes'
import { OWNER } from './auth'
import { requestFor, type Job } from './backend'
import type { Session } from './session'
import { builtinAgent } from './shared/agent'
import { writeAtomic } from './project'
import { nameIn, plain } from './plain'
import { holderOf } from './personal'
import type { ActivityValue } from './shared/activity'
import { AGENT_MODES, type AgentMode } from './shared/agentMode'
import { creativePlan } from './shared/creativePlan'
import { studioSummary } from './shared/studio'
import {
  QUESTION,
  questionLineSchema,
  type AgentQuestion,
  type QuestionLine,
  type QuestionOver,
  type QuestionReply,
  type Withdrawn,
} from './shared/question'
import {
  currentInputs,
  currentResult,
  isSettingNode,
  madeNow,
  money,
  readImage,
  readsDepth,
  runRecipe,
  stepChain,
  type Input,
  type Recipe,
} from './shared/image'
import { KernelError, type CallContext } from './shared/rpc'
import { callOf, costSchema, listedSchema, stepsOf, stepsToRun, type Listed, type StepsRun } from './shared/steps'
import { beyond, ratesCover, type SpendRequest } from './spend'

/** How long a yes may wait for its call, after which what was agreed to may be long past what the person has in mind. */
const YES_MS = 24 * 60 * 60_000
/** The most that one agent may have wait for the person: no work needs as many, so only one that runs away meets it. */
const MOST_QUESTIONS = 20
const MOST_LINES = 500
/** The longest that a question shows of what an agent gives as its reason, and of a fact. */
const LONGEST = 300

const lineSchema = questionLineSchema.extend({
  /** The tool and its arguments, hashed: they can hold a whole prompt. */
  digest: z.string(),
  /**
   * It is of a plan, whose runs before it may change what its cards show: `loose`, that does not matter to it, `asIs` it
   * does, as to a deletion (`cardState`).
   */
  planned: z.enum(['loose', 'asIs']).optional(),
  /** The runs it starts, each with how its card stands (`runsOf`), its cards named as a plan's lines name them. */
  runs: z.record(z.string(), z.string()).optional(),
  /** What it is about, by its tool and cards or what the tool says (`ToolDef.about`): a no to another call about it is told of. */
  about: z.array(z.string()).optional(),
  /** The call that asked, by its entry in 活动. */
  call: z.string(),
  /** What each card it is about was, by id (`cardState`), and of a run its recipe, to say what changed since a no. */
  cards: z.record(
    z.string(),
    z.object({
      name: z.string(),
      was: z.string(),
      recipe: z.unknown().optional(),
      engine: z.string().optional(),
      design: z.string().optional(),
    }),
  ),
  /** What it was told to risk and cost here: a call that risks more is not what was agreed to. */
  terms: z.array(z.string()),
  /** The modes in which it is to be asked about. */
  modes: z.array(z.enum(AGENT_MODES)),
  /** What it was weighed at, which its yes covers. */
  price: z
    .object({
      cost: z.array(costSchema),
      unpriced: z.array(z.object({ task: z.string(), on: z.string(), model: z.string(), platform: z.string() })),
      hourly: z.array(listedSchema.extend({ requests: z.number(), each: costSchema })),
      rates: z.array(listedSchema).optional(),
    })
    .optional(),
  /** The call goes on once it is answered, so it is of no use when that is over. */
  held: z.literal(true).optional(),
  /** The kernel ended while that call went on, so nobody knows how far it came. */
  cut: z.literal(true).optional(),
  /** What the agent does after a yes, in place of the same call again, where that would do over what the call had done. */
  again: z.string().optional(),
  /** `word` is what the person said with a no that the agent is to do otherwise, or beside a yes to all. */
  answer: z.object({ yes: z.boolean(), at: z.number(), word: z.string().optional() }).optional(),
  /** A no the person has said more since, so it holds no longer. */
  lifted: z.literal(true).optional(),
  /** The agent was told the answer. */
  told: z.boolean().optional(),
  used: z.boolean().optional(),
  /** The call that used its yes, by its entry in 活动, whose changes the agent's other yeses hold past (`went`). */
  ran: z.string().optional(),
  /** The task that used its yes, which its `cap` and its platforms hold for. */
  by: z.string().optional(),
})
type Line = z.infer<typeof lineSchema>

/** A location choice can have no immediate price. A run's quote can have hourly and per-use charges together. */
const timeBilling = ({ timeBilled, price }: Line) => (timeBilled || price?.hourly.length ? { timeBilled: true as const } : {})

const keptSchema = z.object({
  id: z.string(),
  /** What the agent calls it by, `q3`: its number in this project. */
  no: z.number(),
  at: z.number(),
  /** Who asks (`askerOf`), in which turn or task. */
  who: z.string(),
  turn: z.string().optional(),
  agent: z.string(),
  task: z.string().optional(),
  account: z.string(),
  scope: z.literal('admin').optional(),
  node: z.string().optional(),
  /** Of a plan: what the agent says it does, and the cards its calls made so far, by id, as its lines name them (`$1`). */
  plan: z.object({ summary: z.string(), made: z.record(z.string(), z.string()) }).optional(),
  /** Takes further lines while it waits. */
  open: z.boolean().optional(),
  /** Only other lines of this same call may join it. */
  batch: z.string().optional(),
  lines: z.array(lineSchema),
})
export type Question = z.infer<typeof keptSchema>
/** An agent read words of `source`, which its questions tell the person. */
const outsideSchema = z.object({ who: z.string(), turn: z.string().optional(), source: z.string(), at: z.number() })
type Outside = z.infer<typeof outsideSchema>
const fileSchema = z.object({ next: z.number(), questions: z.array(keptSchema), outside: z.array(outsideSchema).default([]) })

/** A call that needs a yes: who asks, and the line it puts to the person. */
export interface Wanted extends Pick<Question, 'who' | 'turn' | 'agent' | 'task' | 'account' | 'scope' | 'node'> {
  batch?: string
  /** It may stand with others in one question. */
  joins: boolean
  line: Omit<Line, 'id' | 'answer' | 'lifted' | 'refused' | 'told' | 'used' | 'by' | 'ran' | 'planned' | 'why' | 'needs'>
  /** Its digest with the cards of `made` named as a plan's lines name them. */
  as(made: Readonly<Record<string, string>>): string
  /** What each card is to a line of a plan, by id (`Line.planned`). */
  planned?: Readonly<Record<string, string>>
  /** Nothing but what a plan says of it holds it back. */
  free?: boolean
}

/** All that is needed to compare a call with a yes, without asking or using it. */
type Comparison = Pick<Wanted, 'who' | 'batch' | 'as' | 'planned'> & {
  line: Pick<Line, 'digest' | 'nth' | 'cards' | 'terms' | 'price'>
}

/** What a yes covers of what a call does, as it finds out only once under way. */
export type Covered = Pick<Wanted['line'], 'price' | 'terms'> & { platforms: readonly string[] }

/** What a call may do: go ahead on the yes it had, wait for the answer to `no`, or leave it as the person said no. */
export type Ruling =
  /** `line` is the one agreed to. */
  | { is: 'yes'; no: number; line: string; waited: number }
  | { is: 'free' }
  /** `word`: what they said to do otherwise. */
  | { is: 'no'; no: number; word?: string }
  /**
   * `known`: it was asked already. `changed`: why the yes it had is not for this, by the names of the cards that changed.
   * `covers`: the questions it took the place of.
   */
  | { is: 'wait'; no: number; known: boolean; changed?: string[]; covers?: number[] }

/** The person's last word on runs an agent is about to start is a no: line `id`, `same` where they are as they were then. */
export interface RunRefusal extends Extract<Ruling, { is: 'no' }> {
  id: string
  title: string
  same: boolean
}

/** What an answer is told to its agent as. */
export interface News {
  no: number
  /** Its place in a plan. */
  nth?: number | undefined
  title: string
  yes: boolean
  word?: string | undefined
  again?: string | undefined
  /** The call that asked goes on by itself, so another would do it twice. */
  held?: true | undefined
  /** It may not have come to its end (`Line.cut`). */
  cut?: true | undefined
}

/** What the pages, 活动 and the agent itself hear of a change. */
export interface Change {
  /** How calls that waited stand now, by their entries in 活动. */
  over: { call: string; how: 'yes' | 'no' | 'withdrawn' }[]
  /** The question the person has just answered the last of, which no call that is held hears itself, or said words to. */
  answered?: Question
  /** The page it was answered on. */
  by?: CallContext
  /** Those a page may have open that nobody needs to answer any more. */
  ended?: QuestionOver[]
}

/** How a line of a plan names a card that the line of that place makes. */
export const PLACE = /^\$([1-9]\d*)$/

/**
 * Who asks: an external agent by its token, the built-in one by the person's device it works for. That has one
 * conversation in a project, from whichever page.
 */
export function askerOf(caller: { actor: Actor; account?: string | undefined; callContext?: CallContext }): string {
  if (!caller.actor.startsWith('agent:')) return caller.actor
  return `${agentKey(caller)}\n${holderOf(caller.callContext?.principal)}`
}

/**
 * The task `caller` is in, which what the person says holds for: what an outside agent calls in none is asked about each
 * time, as nobody can tell where one thing it was told to do ends and the next begins.
 */
export const taskOf = ({ turn, loose }: { turn?: string | undefined; loose?: true | undefined }): { turn?: string } =>
  turn === undefined || loose ? {} : { turn }

/**
 * What `caller` says its task is, beside what it asks: an outside agent the title it gave it. The built-in one has none
 * but the person's own words, which are not its to say, so what it last said itself stands there.
 */
export function saidOf(
  caller: { actor: Actor; said?(): string | undefined },
  { task: { task } }: { task: { task?: string | undefined } },
): { task?: string } {
  const said = caller.actor.startsWith('agent:') ? caller.said?.() : task
  return said ? { task: said } : {}
}

/** Whether `who` is the agent that goes by the mode of `key` (`agentKey`). */
export const isAgent = (who: string, key: string): boolean => who.split('\n')[0] === key

/** Whether the person said no to `line`, which holds for its task whatever becomes of its question. */
export const isNo = ({ answer }: Pick<Line, 'answer'>): boolean => answer?.yes === false

const waits = (question: Question) => question.lines.some(({ answer }) => !answer)
/** Whether a yes `line` had is still there to be used. */
const usable = ({ answer, used }: Line, now: number) => answer?.yes === true && !used && now - answer.at < YES_MS

/** What the person said to `lines` that still counts, the newest last. */
const lately = (lines: readonly Had[]): Had[] => {
  const now = Date.now()
  return lines
    .filter(({ line: { answer, lifted } }) => answer && !lifted && now - answer.at < YES_MS)
    .toSorted((a, b) => a.line.answer!.at - b.line.answer!.at)
}
/** The no among what the person said to `lines` that they have said no yes after. */
const refusalOf = (lines: readonly Had[]): Had | undefined => {
  const last = lately(lines).at(-1)
  return last?.line.answer?.yes === false ? last : undefined
}

const hash = (value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(sorted(value)))
    .digest('hex')
/** `value` with the keys of every object in order, so two that say the same read the same. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, v]) => [key, sorted(v)]),
  )
}

/** Call `tool` with `args`, its handles replaced by the ids they stand for. */
export const digestOf = (tool: string, args: unknown): string => hash([tool, args])

type RunOptions = StepsRun & Pick<SpendRequest, 'anew' | 'shown' | 'prices'>
type Prepared = ReturnType<ReturnType<Session['jobsForQuestion']>>

/** A decision sees what runs, not hidden text, the names of files or coordinates from a private sketch. */
function designFact({ job, offering, on }: NonNullable<Prepared>): string {
  if (job.recipe.speech) return '文字配音（朗读提示词）'
  if (!job.recipe.creation && !job.drawing) return ''
  const { creation, tools, inactive } = creativePlan(offering, job.recipe, job.inputs, on)
  const parts: string[] = []
  if (creation?.studio && job.recipe.creation?.studio) parts.push(studioSummary(job.recipe.creation.studio))
  if (creation?.regions?.length) parts.push(`布局 ${creation.regions.length} 个区域`)
  if (creation?.style || creation?.regions?.some((r) => r.palette?.length)) parts.push('风格与配色')
  if (creation?.transparent) parts.push('透明背景')
  if (creation?.snapback) parts.push(creation.snapback === 'on' ? '保留首张参考图背景' : '整图重绘')
  if (tools.motion && job.recipe.creation?.motion) parts.push(`运动提示（${job.recipe.duration} 秒，文字引导）`)
  if (job.drawing) parts.push(`按 ${job.recipe.width}×${job.recipe.height} 重绘控制图`)
  if (inactive.length) parts.push(`未生效：${inactive.join('、')}`)
  return parts.join('；')
}

/** Only the options of this picture: a decision on a run holds whichever tool and other pictures it came with. */
function choiceOf({ until, again, free, anew, shown, prices }: RunOptions, node: string): string | undefined {
  const steps = shown?.[node]
  const price = prices?.[node]
  return until === undefined && !again && !free && !anew && !steps && !price ? undefined : hash({ until, again, free, anew, steps, price })
}

/**
 * A run of `kind` of each of `nodes`, or of no card at all, with how that card stands: what the person says is kept of
 * each by itself, whatever call starts it, in whatever order or company. `given` is what a tool's own spend is told besides
 * its cards, as another size is another spend. Keep local engine names on a new question's cards, not among its send permissions.
 */
export function runsOf(
  document: ProjectDocument,
  kind: string,
  nodes: readonly string[],
  given?: string | RunOptions,
  where?: { session: Session; account?: string | undefined; cards?: Line['cards'] | undefined },
): Record<string, string> {
  const how = typeof given === 'string' ? undefined : given
  const jobs = kind === 'generate' && where ? where.session.jobsForQuestion(document, where.account) : undefined
  return Object.fromEntries(
    (nodes.length ? nodes : ['']).map((node) => {
      const key = `${kind}\n${node}`
      // What a line of a plan makes is no card yet.
      if (PLACE.test(node)) return [key, '']
      const prepared = jobs?.(node)
      const card = where?.cards?.[node]
      if (card && prepared?.engine) card.engine = nameIn(prepared.engine)
      if (card && prepared) {
        const design = designFact(prepared)
        if (design) card.design = design
      }
      const state = stoodState(document, node, kind, how, prepared)
      const choice = typeof given === 'string' || given === undefined ? given : choiceOf(given, node)
      return [key, choice === undefined ? state : `${state}\n${choice}`]
    }),
  )
}

/** Run `kind` of `nodes`, the same whichever tool starts it and in whatever order it names them. */
export function runDigest(
  request: { kind: string; nodes: readonly string[] } & RunOptions,
  made: Readonly<Record<string, string>> = {},
): string {
  const { kind, nodes } = request
  const names = new Set<string>()
  let choices: Map<string, string> | undefined
  for (const node of nodes) {
    const name = made[node] ?? node
    names.add(name)
    const choice = choiceOf(request, node)
    if (choice !== undefined) (choices ??= new Map()).set(name, choice)
  }
  return digestOf('run', { kind, nodes: [...names].toSorted(), ...(choices && { choices: Object.fromEntries(choices) }) })
}

/** Has `renamed` leave `nodes` out. */
export const without = (nodes: readonly string[]): Record<string, string> => Object.fromEntries(nodes.map((id) => [id, '']))

/** `value` with the cards of `made` in it named so, wherever one stands by itself; one named '' is left out of a list. */
export function renamed(value: unknown, made: Readonly<Record<string, string>>): unknown {
  if (typeof value === 'string') return Object.hasOwn(made, value) ? made[value] : value
  if (Array.isArray(value)) return value.map((v) => renamed(v, made)).filter((v, i) => v !== '' || value[i] === '')
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, renamed(v, made)]))
}

/**
 * What card `id` is and what leads into it, which decides what a run of it makes and what its deletion takes; for a line
 * of a plan, `loose`, without what runs made there, as those the plan has before it are to.
 */
export function cardState({ nodes, edges }: ProjectDocument, id: string, loose = false): string {
  const params = (of: string) => (loose ? unmade(nodes[of]?.params) : nodes[of]?.params)
  const into = Object.values(edges)
    .filter(({ to }) => to.node === id)
    .map(({ from, to }) => JSON.stringify(sorted([from, to, params(from.node)])))
  return hash([params(id), into.toSorted()])
}

/**
 * Compare what would be sent, with asset ids in place of temporary paths. One request fixes the others' seeds; depth
 * is read before the request. Neither the stored recipe nor the card state a page must agree to is shortened here.
 */
function generation(document: ProjectDocument, id: string, recipe: Recipe, prepared?: Prepared) {
  if (prepared === null) return { blocked: madeNow(document, id), count: recipe.count }
  const job: Job = prepared?.job ?? {
    node: id,
    recipe: runRecipe(document, id, recipe),
    inputs: currentInputs(document, id).filter((input): input is Input => input.asset !== null),
  }
  const controls = prepared?.controls ?? []
  const layout = job.inputs.some((input) => input.role === 'control')
  // A draft can still lack its adapter. There is no request to compare until the model can run.
  if (layout && !recipe.control.adapter && !controls.length) return [prepared?.on, job]
  const skip = job.skip ?? 0
  if (!prepared && (recipe.creation?.studio || recipe.speech)) return [job, recipe.count - skip]
  const request = requestFor(job, skip, prepared ?? { controls }, (asset) => asset, '')
  if (recipe.speech) return [prepared?.on, recipe.speech, request, recipe.count - skip]
  // Queued inputs are read again by source, after upstream runs may have replaced the picture they show.
  const sources = job.inputs.flatMap(({ role, node }) => (isSettingNode(node) ? [] : [[role, node] as const]))
  // Each role has its own request field. Keep the order within one field, notably the list of references.
  if (sources.length > 1) sources.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  // A resized drawing is rendered after consent. Its source, not an old preview of that drawing, determines those pixels.
  if (job.drawing) return [prepared?.on, request, recipe.count - skip, job.drawing, ...sources]
  return [prepared?.on, request, recipe.count - skip, layout && readsDepth(recipe), ...sources]
}

/** What this run reads, independent of the tool, other cards in the call and presentation changes. */
function stoodState(document: ProjectDocument, id: string, kind: string, how?: StepsRun, prepared?: Prepared): string {
  const node = document.nodes[id]
  const p = readImage(node)
  if (!p) {
    const { name: _name, size: _size, ...reads } = node?.params ?? {}
    return hash(reads)
  }
  if (kind === 'steps') {
    const steps = stepsToRun(stepChain(p), how)
    return hash([steps[0]?.input ?? currentResult(p)?.asset ?? null, steps.map(({ step }) => callOf(step))])
  }
  const from = !p.recipe
    ? currentResult(p)?.asset
    : kind === 'generate'
      ? generation(document, id, p.recipe, prepared)
      : [madeNow(document, id), p.recipe.count]
  const steps = stepsOf(p).flatMap((step) => (step.on ? [callOf(step)] : []))
  return hash([from ?? null, steps])
}

/** `params` of a card without what runs made of it, which leaves those of a picture brought in from elsewhere. */
function unmade(params: Record<string, unknown> | undefined): unknown {
  if (!Array.isArray(params?.['results'])) return params
  const { results, current: _current, outputs: _outputs, startedBy: _startedBy, ...rest } = params
  return { ...rest, results: (results as unknown[]).filter((r) => typeof r !== 'object' || r === null || !('made' in r)) }
}

export class Questions {
  readonly #file: string
  #next: number
  #questions: Question[]
  #outside: Outside[]
  #turn: Promise<unknown> = Promise.resolve()
  readonly #listeners = new Set<(change: Change) => void>()
  #document: (() => ProjectDocument) | undefined
  #cut: (text: string) => string = (text) => text
  readonly #heard = new Map<string, number>()
  readonly #continued = new Map<string, Set<string>>()
  readonly #loose = new Map<string, number>()
  /** The turns that still waited for an answer when the project was closed, whose questions ended with it. */
  readonly lapsed: ReadonlySet<string>
  /** The answered lines that `news` is telling their agent of now. */
  readonly #telling = new Set<string>()
  /** What the pages were last told that changed of the cards that wait. */
  #moved = ''

  readonly #warn: (message: string) => void

  private constructor(
    file: string,
    warn: (message: string) => void,
    { next, questions, outside }: z.infer<typeof fileSchema>,
    lapsed: ReadonlySet<string> = new Set(),
  ) {
    this.#file = file
    this.#warn = warn
    this.#next = next
    this.#questions = questions
    this.#outside = outside
    this.lapsed = lapsed
  }

  /**
   * Opens those kept in `file` that are still `wanted`; `warn` hears of a file that cannot be read, whose agents then
   * have to ask again.
   */
  static async open(
    file: string,
    warn: (message: string) => void,
    wanted: (question: Question) => boolean = () => true,
    activity?: Pick<Activity, 'get' | 'amend'>,
  ): Promise<Questions> {
    const none = { next: 1, questions: [], outside: [] }
    const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (text === undefined) return new Questions(file, warn, none)
    try {
      const kept = fileSchema.parse(JSON.parse(text))
      const lapsed = new Set<string>()
      const questions = kept.questions.flatMap((q) => {
        const keep = wanted(q)
        const lines = q.lines.filter(({ call, held, answer }) => {
          if (keep && (!held || answer)) return true
          if (!answer && q.turn !== undefined) lapsed.add(q.turn)
          // The project may outlive the conversation. Never leave a buttonless request waiting in its history.
          if (!answer && call && activity?.get(call)?.reason === '等待决定') activity.amend(call, ANSWERED.withdrawn)
          return false
        })
        const cut = (line: Line): Line => (line.held && line.answer?.yes && !line.told ? { ...line, cut: true } : line)
        return lines.length ? [{ ...q, lines: lines.map(cut) }] : []
      })
      return new Questions(file, warn, { ...kept, questions }, lapsed)
    } catch (error) {
      warn(`what agents asked in this project is damaged, ${file}: ${error instanceof Error ? error.message : String(error)}`)
      return new Questions(file, warn, none)
    }
  }

  listen(listener: (change: Change) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /**
   * Has the pages told once a card somebody is asked about is not as it was, by the project `bus` is of; `cut` takes out
   * of texts what nobody is to read.
   */
  follow(bus: Pick<CommandBus, 'document' | 'subscribe'>, cut = this.#cut): void {
    this.#cut = cut
    this.#document = () => bus.document
    this.#moved = this.#movedNow()
    bus.subscribe(() => {
      const moved = this.#movedNow()
      if (moved === this.#moved) return
      this.#moved = moved
      this.#tell({ over: [] })
    })
  }

  /** The cards that somebody changed since their line was asked, and how they are now. */
  #movedNow(): string {
    const waiting = this.#questions.flatMap((q) => q.lines.flatMap((line) => (line.answer ? [] : [{ q, line }])))
    return JSON.stringify(
      waiting.flatMap(({ q, line }) => this.#cardsNow(q, line).flatMap(({ card, was, is }) => (was === is ? [] : [[line.id, card, is]]))),
    )
  }

  /** The cards of `line` as they were asked about and are now, but for those of a plan that nothing made yet. */
  #cardsNow({ plan }: Pick<Question, 'plan'>, { cards, planned }: Line): { card: string; name: string; was: string; is: string }[] {
    const byName = new Map(Object.entries(plan?.made ?? {}).map(([node, name]) => [name, node]))
    const document = this.#document?.()
    return Object.entries(cards).map(([card, { name, was }]) => {
      const is = document && was ? cardState(document, byName.get(card) ?? card, planned === 'loose') : was
      return { card, name, was, is }
    })
  }

  /** `line` of `q` as pages have it. */
  #shown(q: Question, line: Line): QuestionLine {
    const byName = new Map(Object.entries(q.plan?.made ?? {}).map(([node, name]) => [name, node]))
    const {
      id,
      title,
      effect,
      nth,
      why,
      needs,
      changes,
      gives,
      facts,
      irreversible,
      cost,
      cap,
      platforms,
      refused,
      price,
      planned,
      cards,
    } = line
    const now = this.#cardsNow(q, line)
    const changed = now.filter(({ was, is }) => was !== is).map(({ name }) => name)
    const read = {
      ...{ id, title, effect, gives, irreversible },
      facts: [...facts, ...Object.values(cards).flatMap(({ name, design }) => (design ? [`${name}：${design}`] : []))],
      objects: Object.entries(cards).map(([card, { name }]) => {
        const node = byName.get(card) ?? (PLACE.test(card) ? undefined : card)
        return { name, ...(node === undefined ? {} : { id: node }) }
      }),
      ...(nth === undefined ? {} : { nth }),
      ...(why === undefined ? {} : { why }),
      ...(needs?.length ? { needs } : {}),
      ...(changes?.length ? { changes } : {}),
      ...(cost ? { cost } : {}),
      ...timeBilling(line),
      ...(cap ? { cap } : {}),
      ...(platforms?.length ? { platforms } : {}),
      ...(refused ? { refused } : {}),
      ...((price ? price.unpriced.length : planned) ? { unpriced: true as const } : {}),
      ...(changed.length ? { changed } : {}),
    }
    return { ...read, as: hash([read, now.map(({ is }) => is), price?.rates ?? price?.hourly]) }
  }

  /** The questions waiting, oldest first, as pages have them. */
  pending(): AgentQuestion[] {
    return this.#questions.filter(waits).map((q) => {
      const { id, at, agent, task, account, scope, node, plan, lines } = q
      return {
        ...{ id, at, agent, account },
        // A built-in asker's suffix names a conversation, not part of its identity in activity.
        actor: q.who.startsWith('agent:') ? builtinAgent(account === OWNER ? undefined : account) : q.who,
        ...(task === undefined ? {} : { task }),
        ...(plan ? { summary: plan.summary } : {}),
        ...(scope === undefined ? {} : { scope }),
        ...(node === undefined ? {} : { node }),
        lines: lines.filter(({ answer }) => !answer).map((line) => this.#shown(q, line)),
      }
    })
  }

  /**
   * What yeses that task `turn` of `who` used let it do more of: spend up to `cap` in all, in place of the caps before, and
   * send to `platforms`. Nothing of one taken back (`withdraw`), or older than a yes may be.
   */
  given(who: string, turn: string): { cap?: Cost; platforms: string[]; rates?: Listed[] } {
    const now = Date.now()
    const lines = this.#questions
      .filter((q) => q.who === who)
      .flatMap((q) => q.lines.filter(({ by, answer, used }) => by === turn && used && answer?.yes && now - answer.at < YES_MS))
    const cap = lines.toSorted((a, b) => a.answer!.at - b.answer!.at).findLast((line) => line.cap)?.cap
    const rates = lines.flatMap(({ price }) => price?.rates ?? price?.hourly ?? [])
    return { ...(cap ? { cap } : {}), platforms: lines.flatMap(({ platforms = [] }) => platforms), ...(rates.length && { rates }) }
  }

  /** Where the words came from that `who` read in `turn` and that are neither the person's nor the app's, each once. */
  outside(who: string, turn: string | undefined): string[] {
    return [...new Set(this.#read(who, turn).map(({ source }) => source))]
  }

  /**
   * `who` is about to read words of `source`, in `turn`; without one, whatever it does counts as done with them in mind,
   * for as long as a yes lasts, or the conversation of the built-in agent does (`forget`).
   */
  reads(who: string, turn: string | undefined, source: string): Promise<void> {
    return this.#inTurn(async () => {
      if (this.#read(who, turn).some((read) => read.source === source)) return
      const outside = [...this.#outside, { who, ...(turn === undefined ? {} : { turn }), source, at: Date.now() }]
      await this.#write(this.#questions, this.#next, outside)
      this.#outside = outside
    })
  }

  #read(who: string, turn: string | undefined): Outside[] {
    const now = Date.now()
    return this.#outside.filter(
      (o) => o.who === who && (o.turn === undefined || o.turn === turn) && (who.startsWith('agent:') || now - o.at < YES_MS),
    )
  }

  /** The conversation `who` read words from outside in is over, and they with it. */
  forget(who: string): Promise<void> {
    this.#continued.delete(who)
    return this.#inTurn(async () => {
      this.#outside = this.#outside.filter((o) => o.who !== who)
      await this.#write(this.#questions, this.#next)
    })
  }

  /** A new turn started by an answer, not a new request from the person. Only refusals span these turns. */
  continued(who: string, from: string, turn: string): void {
    const turns = this.#continued.get(who)
    if (turns?.has(from)) turns.add(turn)
    else this.#continued.set(who, new Set([from, turn]))
  }

  #sameRefusalTask(q: Question, turn: string | undefined): boolean {
    if (q.turn === turn) return true
    const turns = this.#continued.get(q.who)
    return q.turn !== undefined && turn !== undefined && !!turns?.has(q.turn) && turns.has(turn)
  }

  /**
   * The no that stands to any of `runs` (`runsOf`), which `who` is about to start in `turn`: they are asked about whatever
   * would let them go otherwise.
   */
  refusedRun({ who, turn }: { who: string; turn?: string | undefined }, runs: Readonly<Record<string, string>>): RunRefusal | undefined {
    const no = this.#refusedOf(who, turn, runs)
    if (!no) return undefined
    const { q, line, same } = no
    const { word } = line.answer!
    return { ...{ is: 'no', no: q.no, id: line.id, title: line.title, same }, ...(word === undefined ? {} : { word }) }
  }

  /**
   * The newest no that stands to any of `runs`: of each, to it with its card as it is, which only a yes to that lifts, or
   * else the person's last word on it, as a changed one is asked about too. `same` where each was refused
   * as it is in `turn` by a no to none that is not here.
   */
  #refusedOf(who: string, turn: string | undefined, runs: Readonly<Record<string, string>>): Refused | undefined {
    const nos = Object.entries(runs).map(([run, state]) => {
      const [kind, node = ''] = run.split('\n')
      if (PLACE.test(node)) return undefined
      const of = (which: string) => this.#of(who, ({ runs: had }, q) => `${which}\n${q.plan?.made[node] ?? node}` in (had ?? {}))
      const had = of(kind!)
      const asIs = lately(had.filter(({ line }) => line.runs![run] === state))
      const stand = asIs.slice(asIs.findLastIndex(({ line }) => line.answer!.yes) + 1)
      const here = stand.findLast(({ q, line }) => this.#sameRefusalTask(q, turn) && Object.keys(line.runs!).every((one) => one in runs))
      // A generation runs the edit steps after it, so a no to those is one to it.
      const no = here ?? stand.at(-1) ?? refusalOf(kind === 'generate' ? [...had, ...of('steps')] : had)
      return no && { ...no, same: here !== undefined }
    })
    const last = nos.filter((no) => no !== undefined).toSorted((a, b) => b.line.answer!.at - a.line.answer!.at)[0]
    return last && { ...last, same: nos.every((no) => no?.same) }
  }

  /** The person's last word on the call `wanted` is, where that is a no. */
  #refusedCall(wanted: Wanted): Refused | undefined {
    const no = refusalOf(this.#had(wanted))
    return no && { ...no, same: this.#sameRefusalTask(no.q, wanted.turn) && !changedIn(no, wanted).length }
  }

  /** The lines of `who` that `which` picks. */
  #of(who: string, which: (line: Line, q: Question) => boolean): Had[] {
    return this.#questions
      .filter((q) => q.who === who)
      .flatMap((q) => q.lines.filter((line) => which(line, q)).map((line) => ({ q, line })))
  }

  /** `line` as it is asked, beside what the person said no to of the same before, in its task but for a run. */
  #beside<L extends Omit<Line, 'id'>>(who: string, turn: string | undefined, line: L): L {
    const before = (had: Line, q: Question) =>
      this.#sameRefusalTask(q, turn) && (had.digest === line.digest || !!line.about?.some((about) => had.about?.includes(about)))
    const no = (line.runs && this.#refusedOf(who, turn, line.runs)) ?? refusalOf(this.#of(who, before))
    if (!no) return line
    const { changes, gives, cost, answer, cards, platforms = [] } = no.line
    const document = this.#document?.()
    const since = document
      ? (changesOf(
          Object.entries(cards).flatMap(([id, { recipe }]): DocumentChange[] => {
            const node = document.nodes[id]
            return node && recipe ? [{ table: 'nodes', id, before: { ...node, params: { ...node.params, recipe } }, after: node }] : []
          }),
          document,
          this.#cut,
        ).changes ?? [])
      : []
    for (const [node, { engine }] of Object.entries(cards)) {
      const next = line.cards[node]?.engine
      if (engine && next && engine !== next)
        since.push({ node, field: 'engine', title: '运行于', before: { text: engine }, after: { text: next } })
    }
    const now = line.platforms ?? []
    if (line.runs && no.line.runs && (platforms.length !== now.length || platforms.some((name) => !now.includes(name)))) {
      const place = (names: string[]) => ({ text: plain(names.join('、') || '无', LONGEST) })
      since.push({ field: 'platform', title: '发送到', before: place(platforms), after: place(now) })
    }
    const refused = {
      gives,
      ...(changes ? { changes } : {}),
      ...(cost ? { cost } : {}),
      ...timeBilling(no.line),
      ...(since.length ? { since } : {}),
      ...(answer?.word === undefined ? {} : { word: answer.word }),
    }
    return { ...line, refused }
  }

  /** When the person last took back what they said no to `who`, by writing to it or by 全部放行, since this process began. */
  liftedAt(who: string): number {
    return Math.max(this.#heard.get(who) ?? 0, this.#loose.get(who.split('\n')[0] ?? '') ?? 0)
  }

  /** The person set agent `key` (`agentKey`) to 全部放行. */
  letLoose(key: string): void {
    this.#loose.set(key, Date.now())
  }

  /** The person wrote to `who` again, so what they said no to before no longer holds. */
  heard(who: string): Promise<void> {
    this.#continued.delete(who)
    this.#heard.set(who, Date.now())
    return this.#inTurn(async () => {
      const lifts = (line: Line) => line.answer?.yes === false && !line.lifted
      if (!this.#of(who, lifts).length) return
      await this.#save(
        this.#questions.map((q) => (q.who === who ? { ...q, lines: q.lines.map((l) => (lifts(l) ? { ...l, lifted: true } : l)) } : q)),
      )
    })
  }

  /** The turn's page may have closed since it asked. No question text or answer crosses to another account. */
  waitingForTurn(account: string, turn: string): boolean {
    return this.#questions.some((q) => q.account === account && q.turn === turn && waits(q))
  }

  /** The numbers and titles of what `who` waits for. */
  waiting(who: string): { id: string; no: number; title: string; turn?: string | undefined }[] {
    return this.#questions
      .filter((q) => q.who === who && waits(q))
      .map(({ id, no, turn, lines }) => ({ id, no, turn, title: titleOf(lines.filter(({ answer }) => !answer)) }))
  }

  /**
   * What `wanted` may do now, asking the person where nothing says yet. The same call made again while its question waits
   * gets that question.
   */
  rule(wanted: Wanted): Promise<Ruling> {
    return this.#inTurn(async () => {
      const { who, line } = wanted
      const now = Date.now()
      const asks = { ...shown(line), ...(wanted.free ? { modes: ['review', 'auto'] as AgentMode[] } : {}) }
      // Where the mode does not ask, only a plan says anything of it.
      const had = this.#had(wanted).filter(({ line: l }) => !wanted.free || l.planned || l.answer?.yes === false)
      const open = had.find((l) => !l.line.answer)
      if (open) {
        // A yes to it as it was asked would not be one to this.
        if (!open.line.planned && !same(open, wanted)) {
          const { id, call } = open.line
          const now = {
            ...this.#beside(who, wanted.turn, asks),
            id,
            call,
            facts: [...asks.facts, since(open, wanted, changedIn(open, wanted), '上次询问')],
          }
          await this.#save(
            this.#questions.map((q) => (q === open.q ? { ...q, lines: q.lines.map((l) => (l === open.line ? now : l)) } : q)),
          )
        }
        return { is: 'wait', no: open.q.no, known: true }
      }
      const yeses = had.filter((l) => usable(l.line, now))
      // The very same again in its task is answered already; what changed since may be asked about anew.
      const no = line.runs ? this.#refusedOf(who, wanted.turn, line.runs) : this.#refusedCall(wanted)
      if (no?.same) {
        if (!no.line.told) await this.#save(this.#with(no.line, { told: true }))
        const { word } = no.line.answer!
        return { is: 'no', no: no.q.no, ...(word === undefined ? {} : { word }) }
      }
      const yes = no ? undefined : yeses.find((l) => same(l, wanted))
      if (yes) {
        const { turn } = wanted
        await this.#save(
          this.#with(yes.line, {
            used: true,
            // What they said beside it is told with the result of the call, which goes on by itself.
            ...(yes.line.held && yes.line.answer!.word !== undefined ? {} : { told: true }),
            ran: line.call,
            ...(turn === undefined ? {} : { by: turn }),
          }),
        )
        return { is: 'yes', no: yes.q.no, line: yes.line.id, waited: yes.line.answer!.at - yes.q.at }
      }
      const [stale] = yeses
      if (wanted.free && (no ? !this.#sameRefusalTask(no.q, wanted.turn) : wanted.turn !== undefined)) {
        // It asks about its price as it is about to spend, if at all.
        if (stale) await this.#save(this.#with(stale.line, { used: true }))
        return { is: 'free' }
      }
      const changed = stale && changedIn(stale, wanted)
      const asked: Line = {
        ...this.#beside(who, wanted.turn, asks),
        ...(changed ? { facts: [...asks.facts, since(stale, wanted, changed, '上次同意')] } : {}),
        id: randomUUID(),
      }
      // One that was agreed to as it was is no use any more.
      const rest = stale ? this.#with(stale.line, { used: true }) : this.#questions
      const gone = this.#covered(who, wanted.turn, [line])
      const joined = wanted.joins
        ? rest.find(
            (q) =>
              !gone.includes(q) &&
              q.open &&
              q.batch === wanted.batch &&
              q.who === who &&
              q.turn === wanted.turn &&
              q.scope === wanted.scope &&
              q.lines[0]?.irreversible === asked.irreversible &&
              waits(q),
          )
        : undefined
      this.#holds(who, joined ? 0 : 1, 1, gone)
      const { joins, line: _line, as: _as, planned: _planned, free: _free, ...asker } = wanted
      const question: Question = joined
        ? { ...joined, lines: [...joined.lines, asked] }
        : {
            ...asker,
            ...saidBy(asker),
            id: `${QUESTION}${randomUUID()}`,
            no: this.#next,
            at: now,
            ...(joins ? { open: true } : {}),
            lines: [asked],
          }
      const others = rest.filter((q) => !gone.includes(q))
      await this.#save(
        joined ? others.map((q) => (q === joined ? question : q)) : [...others, question],
        joined ? this.#next : this.#next + 1,
        this.#without(gone),
      )
      return {
        ...{ is: 'wait', no: question.no, known: false },
        ...(changed ? { changed } : {}),
        ...(gone.length ? { covers: gone.map((q) => q.no) } : {}),
      }
    })
  }

  /**
   * Puts `lines` to the person as one question, the plan `asks` is of; the same one proposed again while it waits, or
   * while a yes to it is not used, is that one.
   */
  propose(
    asks: Omit<Question, 'id' | 'no' | 'at' | 'open' | 'lines'>,
    lines: Omit<Line, 'id'>[],
  ): Promise<{ no: number; known: boolean; refused?: boolean }> {
    return this.#inTurn(async () => {
      const now = Date.now()
      const digests = (q: Pick<Question, 'lines'> | { lines: Omit<Line, 'id'>[] }) => q.lines.map(({ digest }) => digest).join()
      const cards = (of: Pick<Line, 'cards' | 'runs'>[]) =>
        hash(of.map(({ cards, runs }) => Object.entries(cards).map(([id, { was }]) => [id, runs?.[`generate\n${id}`] ?? was])))
      /** It said no to all of the very same, in this task. */
      const refused = (q: Question) =>
        this.#sameRefusalTask(q, asks.turn) &&
        lately(q.lines.map((line) => ({ q, line }))).filter(({ line }) => !line.answer!.yes).length === q.lines.length
      const same = this.#questions.find(
        (q) =>
          q.plan &&
          q.who === asks.who &&
          digests(q) === digests({ lines }) &&
          (waits(q) || q.lines.some((l) => usable(l, now)) || (refused(q) && cards(q.lines) === cards(lines))),
      )
      if (same) return { no: same.no, known: true, ...(refused(same) ? { refused: true } : {}) }
      const gone = this.#covered(asks.who, asks.turn, lines)
      this.#holds(asks.who, 1, lines.length, gone)
      const no = this.#next
      const question = {
        ...asks,
        ...saidBy(asks),
        id: `${QUESTION}${randomUUID()}`,
        no,
        at: now,
        lines: lines.map((line) => ({
          ...this.#beside(asks.who, asks.turn, shown(line)),
          id: randomUUID(),
        })),
      }
      await this.#save([...this.#questions.filter((q) => !gone.includes(q)), question], no + 1, this.#without(gone))
      return { no, known: false }
    })
  }

  /**
   * The questions of `who` in `turn` that wait for nothing but what `lines` ask too, as one call or plan for many cards does
   * for which each was asked about by itself: those take their place. A line that says more than its cards stands by itself,
   * as what it gives is told cut short and nothing says that another gives the same.
   */
  #covered(who: string, turn: string | undefined, lines: readonly Pick<Line, 'runs' | 'about' | 'gives'>[]): Question[] {
    const covers = ({ cards, runs, about, changes, gives }: Line) =>
      Object.keys(cards).length > 0 &&
      !changes?.length &&
      !gives.length &&
      lines.some((by) => {
        if (by.gives.length) return false
        if (runs && by.runs) {
          const keys = Object.keys(runs)
          return keys.length > 0 && keys.every((key) => by.runs![key] === runs[key])
        }
        return !!about?.length && about.every((one) => by.about?.includes(one))
      })
    return this.#questions.filter(
      (q) => q.who === who && q.turn === turn && q.lines.every((line) => !line.answer && !line.held && covers(line)),
    )
  }

  /** What there is of `questions` once one that covers `gone` takes their place, and what is told of that. */
  #without(gone: readonly Question[]): Change {
    return {
      over: gone.flatMap(({ lines }) => lines.filter(({ call }) => call).map(({ call }) => ({ call, how: 'withdrawn' as const }))),
      ...(gone.length ? { ended: gone.map((q) => overOf(q, 'covered')) } : {}),
    }
  }

  /** Refuses `who` to ask `questions` and `lines` more than it may have wait, once `gone` do no longer. */
  #holds(who: string, questions: number, lines: number, gone: readonly Question[]): void {
    const waiting = this.#questions.filter((q) => q.who === who && waits(q) && !gone.includes(q))
    const open = waiting.reduce((sum, q) => sum + q.lines.filter(({ answer }) => !answer).length, 0)
    if (waiting.length + questions <= MOST_QUESTIONS && open + lines <= MOST_LINES) return
    throw new KernelError(
      'refused',
      `Not done, and not asked: ${waiting.length} questions of yours with ${open} calls wait for the person already. Ask for the same of many cards in one call, or for several calls in one plan: one that covers what waits takes its place. Or do what needs no yes, then say what waits.`,
    )
  }

  /** A pure run checks a no at spend, with its actual recipe and destination rather than the whole card. */
  planned(wanted: Wanted, atSpend: boolean): boolean {
    const now = Date.now()
    return this.#had(wanted).some(
      ({ q, line }) =>
        (line.planned && (!line.answer || usable(line, now))) ||
        // A refused edit is still refused if somebody else has since chosen the billed machine for this model.
        (!atSpend &&
          (line.planned || (line.timeBilled && this.#sameRefusalTask(q, wanted.turn))) &&
          line.answer?.yes === false &&
          !line.lifted &&
          now - line.answer.at < YES_MS),
    )
  }

  /** Whether the yes to line `id`, which its call has used, says yes to `what` too. */
  covers(id: string, what: Covered): boolean {
    const line = this.#questions.flatMap((q) => q.lines).find((l) => l.id === id)
    const goes = what.platforms.every((platform) => line?.platforms?.includes(platform))
    return !!line?.planned && goes && what.terms.every((term) => line.terms.includes(term)) && !dearer(line, what)
  }

  /** The yes to line `id` was used by a call that did nothing, as it has to ask about its price first: it is there again. */
  unused(id: string): Promise<void> {
    return this.#inTurn(async () => {
      const line = this.#questions.flatMap((q) => q.lines).find((l) => l.id === id)
      if (line) await this.#save(this.#with(line, { used: false }))
    })
  }

  /**
   * What `call` did on a yes changed the project from `before` to `after`, a step of a plan the card `made` first: the
   * agent's lines that are not used go by their cards as they are now, where they had them right before and only the call
   * changed them since, not `others`, the cards that somebody else wrote meanwhile. A plan's lines know what it made as
   * theirs.
   */
  went(
    call: string,
    {
      before,
      after,
      made,
      others,
    }: { before: ProjectDocument; after: ProjectDocument; made?: string | undefined; others: ReadonlySet<string> },
  ): Promise<void> {
    return this.#inTurn(async () => {
      const of = this.#questions.find((q) => q.lines.some((l) => l.ran === call))
      const nth = of?.lines.find((l) => l.ran === call)?.nth
      if (!of || (before === after && made === undefined)) return
      const feeds = Object.values(after.edges)
      const theirs = (node: string) => others.has(node) || feeds.some(({ from, to }) => to.node === node && others.has(from.node))
      const carried = (q: Question): Question => {
        const plan = q.plan && {
          ...q.plan,
          made: { ...q.plan.made, ...(q === of && made !== undefined && nth !== undefined ? { [made]: `$${nth}` } : {}) },
        }
        const byName = new Map(Object.entries(plan?.made ?? {}).map(([node, name]) => [name, node]))
        const now = ({ cards, planned }: Line): Line['cards'] =>
          Object.fromEntries(
            Object.entries(cards).map(([card, { was, ...rest }]) => {
              const loose = planned === 'loose'
              const node = byName.get(card) ?? card
              const stood = !theirs(node) && (was === '' || cardState(before, node, loose) === was)
              return [card, { ...rest, was: stood && node in after.nodes ? cardState(after, node, loose) : was }]
            }),
          )
        return { ...q, ...(plan ? { plan } : {}), lines: q.lines.map((l) => (l.used || isNo(l) ? l : { ...l, cards: now(l) })) }
      }
      await this.#save(this.#questions.map((q) => (q.who === of.who ? carried(q) : q)))
    })
  }

  /** Whether a run that needs a yes has one waiting for it. Looking must not take the yes or change a pending line. */
  approved(wanted: Comparison): boolean {
    const had = this.#had(wanted)
    const now = Date.now()
    return !had.some(({ line }) => !line.answer) && had.some((one) => usable(one.line, now) && same(one, wanted))
  }

  /** The lines there are of the call `wanted` is. */
  #had(wanted: Comparison): Had[] {
    return this.#questions
      .filter((q) => q.who === wanted.who)
      .flatMap((q) => {
        const digest = digestIn(q, wanted)
        const matching = q.lines.filter((line) => line.digest === digest)
        // Identical actions in one batch can be independent (two copies of the same note). One approval buys one copy.
        const distinct = wanted.batch && q.batch && (wanted.batch === q.batch || matching.length > 1)
        return matching.flatMap((line) => (!distinct || line.nth === wanted.line.nth ? [{ q, line }] : []))
      })
  }

  /**
   * The person `account`, whose page may answer for the machine with `admin`, answers lines of question `id`, `on` the
   * device of that name. A yes is to what they read (`QuestionLine.as`): the whole answer is refused when a line said yes to
   * is another by now, and the cards of one count as they are now, which the person was told.
   */
  answer(
    id: string,
    { yes, no, word }: QuestionReply,
    { account, admin, on, by }: { account: string; admin: boolean; on?: string | undefined; by?: CallContext },
  ): Promise<void> {
    return this.#inTurn(async () => {
      const question = this.#questions.find((q) => q.id === id)
      if (question && (question.account !== account || (question.scope && !admin))) throw new KernelError('refused', '这个询问不是问你的')
      const lines = [...Object.keys(yes), ...no].map((line) => question?.lines.find((l) => l.id === line))
      if (!question || lines.some((line) => !line)) throw new KernelError('not-found', '这个询问已经结束')
      if (lines.some((line) => line?.answer)) throw new KernelError('conflict', '已经回答过')
      const agreed = (line: Line) => Object.hasOwn(yes, line.id)
      if (question.lines.some((line) => agreed(line) && this.#shown(question, line).as !== yes[line.id]))
        throw new KernelError('conflict', '内容刚刚变了，请重新确认')
      const at = Date.now()
      // Words said with a yes to all stand once, beside the first.
      const noted = word === undefined || no.length ? undefined : lines[0]
      const said = (line: Line): Line => {
        if (no.includes(line.id)) return { ...line, answer: { yes: false, at, ...(word === undefined ? {} : { word: plain(word, 500) }) } }
        if (!agreed(line)) return line
        const cards = Object.fromEntries(this.#cardsNow(question, line).map(({ card, is }) => [card, { ...line.cards[card]!, was: is }]))
        // Its runs stay as the question showed them: a yes to one picture is none to four it was set to meanwhile.
        return { ...line, cards, answer: { yes: true, at, ...(line === noted && { word: plain(word!, 500) }) } }
      }
      const answered: Question = { ...question, lines: question.lines.map(said) }
      const over = waits(answered) ? undefined : [overOf(answered, howOf(answered), on)]
      await this.#save(
        this.#questions.map((q) => (q === question ? answered : q)),
        this.#next,
        {
          over: question.lines.flatMap((line) =>
            line.held || !(agreed(line) || no.includes(line.id)) ? [] : [{ call: line.call, how: agreed(line) ? 'yes' : 'no' }],
          ),
          ...(word === undefined && (waits(answered) || question.lines.some(({ held }) => held)) ? {} : { answered, ...(by && { by }) }),
          ...(over ? { ended: over } : {}),
        },
      )
    })
  }

  /**
   * Takes back the lines `which` picks, with the yeses to them and what those let a task go on doing (`given`), whether
   * that can be written or not; `why` is what the pages say of it.
   */
  withdraw(which: (question: Question, line: Line) => boolean, why: Withdrawn): Promise<void> {
    return this.#inTurn(async () => {
      const gone = this.#questions.flatMap((q) => q.lines.filter((line) => which(q, line)))
      if (!gone.length) return
      const ended = this.#questions.filter((q) => waits(q) && q.lines.every((line) => line.answer || gone.includes(line)))
      this.#questions = this.#questions
        .map((q) => ({ ...q, lines: q.lines.filter((line) => !gone.includes(line)) }))
        .filter((q) => q.lines.length)
      this.#tell({
        over: gone.flatMap(({ call, answer, used, held }) => (answer?.yes === false || used || held ? [] : [{ call, how: 'withdrawn' }])),
        ...(ended.length ? { ended: ended.map((q) => overOf(q, why)) } : {}),
      })
      await this.#write(this.#questions, this.#next).catch((error: unknown) =>
        this.#warn(`could not save that agents' questions were withdrawn, ${this.#file}: ${String(error)}`),
      )
    })
  }

  /** What the person answered that `who` was not told yet, which counts as told once `tell` has said it. */
  async news(who: string, tell?: (news: News[]) => Promise<void>): Promise<News[]> {
    const ids = new Set<string>()
    const news = await this.#inTurn(async () => {
      // A call that is held has its yes from `rule`; only words beside that are news.
      const fresh = ({ id, answer, told, held }: Line) =>
        !!answer && !told && !this.#telling.has(id) && !(held && answer.yes && answer.word === undefined)
      const news = this.#questions.flatMap((q) =>
        q.who !== who
          ? []
          : q.lines.filter(fresh).map((line) => {
              ids.add(line.id)
              return newsOf(q, line)
            }),
      )
      if (!tell && news.length) await this.#told(ids)
      for (const id of tell ? ids : []) this.#telling.add(id)
      return news
    })
    if (!tell || !news.length) return news
    // Telling may wait for a login to be read, and nobody else's question is to wait for that.
    try {
      await tell(news)
      await this.#inTurn(() => this.#told(ids))
    } finally {
      for (const id of ids) this.#telling.delete(id)
    }
    return news
  }

  #told(ids: ReadonlySet<string>): Promise<void> {
    return this.#save(this.#questions.map((q) => ({ ...q, lines: q.lines.map((l) => (ids.has(l.id) ? { ...l, told: true } : l)) })))
  }

  /** How question `no` of `who` stands once nothing of it waits, or `ms`, 24 days at most, have gone by or `signal` aborts. */
  async settled(who: string, no: number, ms: number, signal: AbortSignal): Promise<'waiting' | 'gone' | News[]> {
    const stands = () => {
      const question = this.#questions.find((q) => q.who === who && q.no === no)
      if (!question) return 'gone'
      return waits(question) ? 'waiting' : question.lines.map((line) => newsOf(question, line))
    }
    const now = stands()
    if (now !== 'waiting' || signal.aborted) return now
    return new Promise((resolve) => {
      const end = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', end)
        off()
        resolve(stands())
      }
      const timer = setTimeout(end, ms)
      signal.addEventListener('abort', end, { once: true })
      const off = this.listen(() => {
        if (stands() !== 'waiting') end()
      })
    })
  }

  /** The questions with `line` changed so. */
  #with(line: Line, change: Partial<Line>): Question[] {
    return this.#questions.map((q) =>
      q.lines.includes(line) ? { ...q, lines: q.lines.map((l) => (l === line ? { ...l, ...change } : l)) } : q,
    )
  }

  /** Has `questions` be what there is, once the file does: one that cannot be kept was not asked, answered or used. */
  async #save(questions: Question[], next = this.#next, change: Change = { over: [] }): Promise<void> {
    await this.#write(questions, next)
    this.#questions = questions
    this.#next = next
    this.#tell(change)
  }

  #write(questions: Question[], next: number, outside = this.#outside): Promise<void> {
    const now = Date.now()
    // What is over is of no more use to anyone: used, too old, or refused and told.
    const over = (line: Line) => !!line.answer && now - line.answer.at >= YES_MS
    const kept = questions.filter((q) => !q.lines.every(over))
    return writeAtomic(
      this.#file,
      JSON.stringify({ next, questions: kept, outside: outside.filter(({ at }) => now - at < YES_MS) }, null, 2),
      0o600,
    )
  }

  #tell(change: Change): void {
    for (const listener of [...this.#listeners]) listener(change)
  }

  /** One after another, so two calls at once neither ask twice nor use one yes both. */
  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.#turn.then(work)
    // One that failed was told to its caller, and does not stop the next.
    this.#turn = done.catch(() => undefined)
    return done
  }
}

interface Had {
  q: Question
  line: Line
}
/** A no that stands, `same` where it answers the call it stands to as that is. */
interface Refused extends Had {
  same: boolean
}

/** Whether a yes to `had` is one to `is`: of the same cards as they were, risking nothing more and costing no more. */
const same = (had: Had, is: Comparison) =>
  !changedIn(had, is).length && is.line.terms.every((term) => had.line.terms.includes(term)) && !dearer(had.line, is.line)

/** The digest of `wanted` as the lines of `q` have theirs. */
const digestIn = ({ plan }: Question, { as, line }: Comparison): string => (plan ? as(plan.made) : line.digest)

function repriced(was: Line, is: Pick<Covered, 'price'>): boolean {
  const rates = was.price?.rates ?? was.price?.hourly
  return !!is.price && !!rates?.length && !ratesCover(rates, is.price.rates ?? is.price.hourly)
}

/** Whether `is` costs more than a yes to `was` covers. */
function dearer(was: Line, is: Pick<Covered, 'price'>): boolean {
  if (!is.price) return false
  if (repriced(was, is)) return true
  const { cost, unpriced } = beyond(was.price ?? { cost: [], unpriced: [] }, is.price).past
  return cost.length > 0 || unpriced.length > 0
}

/** What the person is told of why what they said or were asked before (`then`) is not this, whose cards `changed`. */
const since = ({ line }: Had, is: Wanted, changed: string[], then: '上次同意' | '上次询问'): string => {
  if (changed.length) return `${changed.join('、')}在${then}后改过`
  if (repriced(line, is.line)) return `运行位置或费率与${then}时不同`
  return dearer(line, is.line) && line.cost?.length ? `比${then}的贵，当时是 ${line.cost.map(money).join(' + ')}` : `和${then}的内容不同`
}

/** `line` as the person reads it: names that somebody chose are names and no words of the app, and a fact is one line. */
const shown = <L extends Pick<Line, 'title' | 'changes' | 'gives' | 'facts' | 'why' | 'cards'>>(line: L): L => ({
  ...line,
  title: nameIn(line.title),
  ...(line.changes ? { changes: line.changes.map((c) => ({ ...c, ...worded('before', c.before), ...worded('after', c.after) })) } : {}),
  gives: line.gives.map(({ title, value }) => ({ title: nameIn(title), value: plain(value, LONGEST) })),
  facts: line.facts.map((fact) => plain(fact, LONGEST)),
  ...(line.why === undefined ? {} : { why: plain(line.why, LONGEST) }),
  cards: Object.fromEntries(Object.entries(line.cards).map(([id, card]) => [id, { ...card, name: nameIn(card.name) }])),
})

/** A side of a change whose text cannot reorder what stands beside it or hide part of itself; its lines stay lines. */
const worded = (side: 'before' | 'after', value: ActivityValue | undefined): Partial<Record<typeof side, ActivityValue>> =>
  value && 'text' in value ? { [side]: { ...value, text: value.text.replace(UNSEEN, ' ') } } : {}
/** Control and format characters but for the ends of lines. */
const UNSEEN = /(?!\n)[\p{Cc}\p{Cf}]/gu

/** Who asks and why, as the person reads it (`shown`). */
const saidBy = ({ who, agent, task, plan }: Pick<Question, 'who' | 'agent' | 'task' | 'plan'>): Partial<Question> => ({
  agent: nameIn(agent),
  ...(task === undefined ? {} : { task: who.startsWith('agent:') ? plain(task, LONGEST) : nameIn(task) }),
  ...(plan ? { plan: { ...plan, summary: plain(plan.summary, LONGEST) } } : {}),
})

/** The names of the cards that are not as they were in `had`. */
const changedIn = ({ q, line }: Had, { line: { cards }, planned }: Comparison): string[] =>
  Object.entries(cards).flatMap(([id, { name, was }]) => {
    const had = line.cards[q.plan?.made[id] ?? id]?.was
    return had === (line.planned ? (planned?.[id] ?? was) : was) ? [] : [`「${nameIn(name)}」`]
  })

/** An answered line as its agent hears of it. */
const newsOf = ({ no }: Question, { nth, title, answer, again, held, cut }: Line): News => ({
  no,
  nth,
  title,
  yes: !!answer?.yes,
  word: answer?.word,
  again,
  held,
  cut,
})

const howOf = ({ lines }: Question): QuestionOver['how'] => {
  const yes = lines.filter(({ answer }) => answer?.yes).length
  return yes === lines.length ? 'yes' : yes ? 'some' : 'no'
}

const overOf = ({ id, account, scope, agent }: Question, how: QuestionOver['how'], on?: string): QuestionOver => ({
  ...{ id, account, agent, how },
  ...(scope ? { scope } : {}),
  ...(on === undefined ? {} : { on }),
})

/** What `lines` do, each action once. */
export const titleOf = (lines: readonly { title: string }[]): string => [...new Set(lines.map(({ title }) => title))].join('、')

/** The modes in which `asks` says to ask. */
export const modesThat = (asks: (mode: AgentMode) => boolean): AgentMode[] => AGENT_MODES.filter(asks)

/** What a call that waited says in 活动 once it no longer does; a yes is used by a later call, which says the rest. */
const ANSWERED = {
  yes: { outcome: 'unanswered', reason: '已允许' },
  no: { outcome: 'declined', reason: '不允许' },
  withdrawn: { outcome: 'unanswered', reason: '询问已取消' },
} as const

/** Has the calls in `activity` that wait on `questions` say what became of that. */
export function keepAnswers(questions: Questions, activity: Pick<Activity, 'amend'>): void {
  questions.listen(({ over }) => {
    for (const { call, how } of over) activity.amend(call, ANSWERED[how])
  })
}
