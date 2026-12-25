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
import type { Actor, CommandBus, ProjectDocument } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { z } from 'zod'
import type { Activity } from './activity'
import { agentKey } from './agentModes'
import { writeAtomic } from './project'
import { nameIn, plain } from './plain'
import type { ActivityValue } from './shared/activity'
import { AGENT_MODES, type AgentMode } from './shared/agentMode'
import {
  QUESTION,
  questionLineSchema,
  type AgentQuestion,
  type QuestionLine,
  type QuestionOver,
  type QuestionReply,
  type Withdrawn,
} from './shared/question'
import { money } from './shared/image'
import { KernelError } from './shared/rpc'
import { costSchema, listedSchema } from './shared/steps'
import { beyond } from './spend'

/** How long a yes may wait for its call, after which what was agreed to may be long past what the person has in mind. */
const YES_MS = 24 * 60 * 60_000
/** The most that one agent may have wait for the person, past which they would no longer read what they say yes to. */
const MOST_QUESTIONS = 20
const MOST_LINES = 50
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
  /** The runs it starts, each by its kind and card (`runsOf`), its cards named as a plan's lines name them. */
  runs: z.array(z.string()).optional(),
  /** What a no to it covers for its task, whatever else of a call differs (`ToolDef.about`). */
  about: z.string().optional(),
  /** The call that asked, by its entry in 活动. */
  call: z.string(),
  /** What each card it is about was, by id (`cardState`). */
  cards: z.record(z.string(), z.object({ name: z.string(), was: z.string() })),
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
    })
    .optional(),
  /** The call goes on once it is answered, so it is of no use when that is over. */
  held: z.literal(true).optional(),
  /** What the agent does after a yes, in place of the same call again, where that would do over what the call had done. */
  again: z.string().optional(),
  /** `word` is what the person said with a no that the agent is to do otherwise. */
  answer: z.object({ yes: z.boolean(), at: z.number(), word: z.string().optional() }).optional(),
  /** The agent was told the answer. */
  told: z.boolean().optional(),
  used: z.boolean().optional(),
  /** The call that used its yes, by its entry in 活动, whose changes the agent's other yeses hold past (`went`). */
  ran: z.string().optional(),
  /** The task that used its yes, which its `cap` and its platforms hold for. */
  by: z.string().optional(),
})
type Line = z.infer<typeof lineSchema>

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
  lines: z.array(lineSchema),
})
export type Question = z.infer<typeof keptSchema>
/** An agent read words of `source` when question `no` was the next: those from it on tell the person so. */
const outsideSchema = z.object({ who: z.string(), turn: z.string().optional(), source: z.string(), no: z.number(), at: z.number() })
type Outside = z.infer<typeof outsideSchema>
const fileSchema = z.object({ next: z.number(), questions: z.array(keptSchema), outside: z.array(outsideSchema).default([]) })

/** A call that needs a yes: who asks, and the line it puts to the person. */
export interface Wanted extends Pick<Question, 'who' | 'turn' | 'agent' | 'task' | 'account' | 'scope' | 'node'> {
  /** It may stand with others in one question. */
  joins: boolean
  line: Omit<Line, 'id' | 'answer' | 'told' | 'used' | 'by' | 'ran' | 'planned' | 'nth' | 'why' | 'needs'>
  /** Its digest with the cards of `made` named as a plan's lines name them. */
  as(made: Readonly<Record<string, string>>): string
  /** What each card is to a line of a plan, by id (`Line.planned`). */
  planned?: Readonly<Record<string, string>>
  /** Nothing but what a plan says of it holds it back. */
  free?: boolean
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
  /** `known`: it was asked already. `changed`: why the yes it had is not for this, by the names of the cards that changed. */
  | { is: 'wait'; no: number; known: boolean; changed?: string[] }

/** What the person said no to of runs an agent is about to start, the card first. */
export type RunRefusal = Extract<Ruling, { is: 'no' }> & { node: string }

/** What an answer is told to its agent as. */
export interface News {
  no: number
  /** Its place in a plan. */
  nth?: number | undefined
  title: string
  yes: boolean
  word?: string | undefined
  again?: string | undefined
}

/** What the pages, 活动 and the agent itself hear of a change. */
export interface Change {
  /** How calls that waited stand now, by their entries in 活动. */
  over: { call: string; how: 'yes' | 'no' | 'withdrawn' }[]
  /** The question the person has just answered the last of, which no call that is held hears itself. */
  answered?: Question
  /** Those a page may have open that nobody needs to answer any more. */
  ended?: QuestionOver[]
}

/** How a line of a plan names a card that the line of that place makes. */
export const PLACE = /^\$([1-9]\d*)$/

/** Who asks: an external agent by its token, the built-in one by the conversation it is in, which alone knows what it asked for. */
export const askerOf = (caller: { actor: Actor; account?: string | undefined; client?: string | undefined }): string =>
  caller.actor.startsWith('agent:') ? `${agentKey(caller)}\n${caller.client ?? ''}` : caller.actor

/**
 * The task `caller` is in, which what the person says holds for: what an outside agent calls in none is asked about each
 * time, as nobody can tell where one thing it was told to do ends and the next begins.
 */
export const taskOf = ({ turn, loose }: { turn?: string | undefined; loose?: true | undefined }): { turn?: string } =>
  turn === undefined || loose ? {} : { turn }

/** Whether `who` is the agent that goes by the mode of `key` (`agentKey`). */
export const isAgent = (who: string, key: string): boolean => who.split('\n')[0] === key

/** Whether the person said no to `line`, which holds for its task whatever becomes of its question. */
export const isNo = ({ answer }: Pick<Line, 'answer'>): boolean => answer?.yes === false

const waits = (question: Question) => question.lines.some(({ answer }) => !answer)
/** Whether a yes `line` had is still there to be used. */
const usable = ({ answer, used }: Line, now: number) => answer?.yes === true && !used && now - answer.at < YES_MS

/** Whether the no to `line` still holds. */
const refuses = ({ answer }: Line, now: number) => answer?.yes === false && now - answer.at < YES_MS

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

/**
 * What starts a run of `kind` of each of `nodes`, by which a no to it holds whatever call starts it, in whatever order or
 * company; of no card at all where it names none.
 */
export const runsOf = (kind: string, nodes: readonly string[]): string[] =>
  [...new Set(nodes.length ? nodes : [''])].map((node) => `${kind}\n${node}`)

/** `runsOf` a call of `tool` that spends by itself, of cards `nodes`; where it names none it is that very call, by its digest. */
export const spendsOf = (tool: string, digest: string, nodes: readonly string[]): string[] =>
  runsOf(nodes.length ? tool : `${tool} ${digest}`, nodes)

/** Run `kind` of `nodes`, the same whichever tool starts it and in whatever order it names them. */
export const runDigest = (
  { kind, nodes }: { kind: string; nodes: readonly string[] },
  made: Readonly<Record<string, string>> = {},
): string => digestOf('run', { kind, nodes: [...new Set(nodes.map((id) => made[id] ?? id))].toSorted() })

/** `value` with the cards of `made` in it named so, wherever one stands by itself. */
export function renamed(value: unknown, made: Readonly<Record<string, string>>): unknown {
  if (typeof value === 'string') return Object.hasOwn(made, value) ? made[value] : value
  if (Array.isArray(value)) return value.map((v) => renamed(v, made))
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
  /** What the pages were last told that changed of the cards that wait. */
  #moved = ''

  readonly #warn: (message: string) => void

  private constructor(file: string, warn: (message: string) => void, { next, questions, outside }: z.infer<typeof fileSchema>) {
    this.#file = file
    this.#warn = warn
    this.#next = next
    this.#questions = questions
    this.#outside = outside
  }

  /**
   * Opens those kept in `file` that are still `wanted`; `warn` hears of a file that cannot be read, whose agents then
   * have to ask again.
   */
  static async open(
    file: string,
    warn: (message: string) => void,
    wanted: (question: Question) => boolean = () => true,
  ): Promise<Questions> {
    const none = { next: 1, questions: [], outside: [] }
    const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (text === undefined) return new Questions(file, warn, none)
    try {
      const kept = fileSchema.parse(JSON.parse(text))
      const questions = kept.questions.flatMap((q) => {
        const lines = q.lines.filter((line) => !line.held || line.answer)
        return lines.length && wanted(q) ? [{ ...q, lines }] : []
      })
      return new Questions(file, warn, { ...kept, questions })
    } catch (error) {
      warn(`what agents asked in this project is damaged, ${file}: ${error instanceof Error ? error.message : String(error)}`)
      return new Questions(file, warn, none)
    }
  }

  listen(listener: (change: Change) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Has the pages told once a card somebody is asked about is not as it was, by the project `bus` is of. */
  follow(bus: Pick<CommandBus, 'document' | 'subscribe'>): void {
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
    const { id, title, effect, nth, why, needs, changes, gives, facts, irreversible, cost, cap, platforms, price, planned, cards } = line
    const now = this.#cardsNow(q, line)
    const changed = now.filter(({ was, is }) => was !== is).map(({ name }) => name)
    const read = {
      ...{ id, title, effect, gives, facts, irreversible },
      objects: Object.entries(cards).map(([card, { name }]) => {
        const node = byName.get(card) ?? (PLACE.test(card) ? undefined : card)
        return { name, ...(node === undefined ? {} : { id: node }) }
      }),
      ...(nth === undefined ? {} : { nth }),
      ...(why === undefined ? {} : { why }),
      ...(needs?.length ? { needs } : {}),
      ...(changes?.length ? { changes } : {}),
      ...(cost ? { cost } : {}),
      ...(cap ? { cap } : {}),
      ...(platforms?.length ? { platforms } : {}),
      ...((price ? price.unpriced.length : planned) ? { unpriced: true as const } : {}),
      ...(changed.length ? { changed } : {}),
    }
    return { ...read, as: hash([read, now.map(({ is }) => is)]) }
  }

  /** The questions waiting, oldest first, as pages have them. */
  pending(): AgentQuestion[] {
    return this.#questions.filter(waits).map((q) => {
      const { id, at, agent, task, account, scope, node, plan, lines } = q
      return {
        ...{ id, at, agent, account },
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
   * send to `platforms`. Nothing of one taken back (`withdraw`), older than a yes may be, or asked before the agent read
   * what `outside` has.
   */
  given(who: string, turn: string): { cap?: Cost; platforms: string[] } {
    const now = Date.now()
    const since = Math.max(0, ...this.#read(who, turn).map(({ no }) => no))
    const lines = this.#questions
      .filter((q) => q.who === who && q.no >= since)
      .flatMap((q) => q.lines.filter(({ by, answer }) => by === turn && answer && now - answer.at < YES_MS))
    const cap = lines.toSorted((a, b) => a.answer!.at - b.answer!.at).findLast((line) => line.cap)?.cap
    return { ...(cap ? { cap } : {}), platforms: lines.flatMap(({ platforms = [] }) => platforms) }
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
      const outside = [...this.#outside, { who, ...(turn === undefined ? {} : { turn }), source, no: this.#next, at: Date.now() }]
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
    return this.#inTurn(async () => {
      this.#outside = this.#outside.filter((o) => o.who !== who)
      await this.#write(this.#questions, this.#next)
    })
  }

  /**
   * What the person last said of `runs` (`runsOf`) that `who` is about to start by `call`: the no that holds for the task,
   * past any other yes; `ask` where one they said no to in another task is not to go by what this one may do unasked.
   * A generation runs the edit steps after it, so a no to those is one to it.
   */
  refusedRun(
    { who, turn, call }: { who: string; turn?: string | undefined; call: string },
    runs: readonly string[],
  ): RunRefusal | 'ask' | undefined {
    const now = Date.now()
    let ask = false
    for (const run of runs) {
      const [kind = '', node = ''] = run.split('\n')
      // What a line of a plan makes is no card yet, which nobody was asked about.
      if (PLACE.test(node)) continue
      const kinds = kind === 'generate' ? [kind, 'steps'] : [kind]
      const said = this.#questions
        .filter((q) => q.who === who)
        .flatMap((q) => {
          const same = kinds.flatMap((k) => runsOf(k, [q.plan?.made[node] ?? node]))
          return q.lines.flatMap((line) =>
            line.answer && now - line.answer.at < YES_MS && same.some((r) => line.runs?.includes(r)) ? [{ q, line }] : [],
          )
        })
        .toSorted((a, b) => a.line.answer!.at - b.line.answer!.at)
      const no = said.findLast(({ q, line }) => !line.answer!.yes && q.turn === turn)
      const since = said.slice(no ? said.indexOf(no) + 1 : 0)
      if (no && !since.some(({ line }) => line.answer!.yes && (!line.used || line.ran === call))) {
        const { word } = no.line.answer!
        return { is: 'no', no: no.q.no, node, ...(word === undefined ? {} : { word }) }
      }
      ask ||= said.at(-1)?.line.answer?.yes === false
    }
    return ask ? 'ask' : undefined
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
          const now = { ...asks, id, call, facts: [...asks.facts, since(open, wanted, changedIn(open, wanted), '上次询问')] }
          await this.#save(
            this.#questions.map((q) => (q === open.q ? { ...q, lines: q.lines.map((l) => (l === open.line ? now : l)) } : q)),
          )
        }
        return { is: 'wait', no: open.q.no, known: true }
      }
      const yeses = had.filter((l) => usable(l.line, now))
      const nos = had.filter((l) => refuses(l.line, now))
      // It holds for the task it was said in, unless the person said yes to the same since.
      const no = [...nos, ...this.#aboutSame(wanted)].findLast(
        (l) => l.q.turn === wanted.turn && refuses(l.line, now) && !yeses.some((y) => y.line.answer!.at > l.line.answer!.at),
      )
      if (no) {
        if (!no.line.told) await this.#save(this.#with(no.line, { told: true }))
        const { word } = no.line.answer!
        return { is: 'no', no: no.q.no, ...(word === undefined ? {} : { word }) }
      }
      const yes = yeses.find((l) => same(l, wanted))
      if (yes) {
        const { turn } = wanted
        await this.#save(
          this.#with(yes.line, {
            used: true,
            told: true,
            ran: line.call,
            ...(turn === undefined ? {} : { by: turn }),
          }),
        )
        return { is: 'yes', no: yes.q.no, line: yes.line.id, waited: yes.line.answer!.at - yes.q.at }
      }
      const [stale] = yeses
      if (wanted.free && !nos.length) {
        // It asks about its price as it is about to spend, if at all.
        if (stale) await this.#save(this.#with(stale.line, { used: true }))
        return { is: 'free' }
      }
      const changed = stale && changedIn(stale, wanted)
      const asked: Line = {
        ...asks,
        ...(changed ? { facts: [...asks.facts, since(stale, wanted, changed, '上次同意')] } : {}),
        id: randomUUID(),
      }
      // One that was agreed to as it was is no use any more.
      const rest = stale ? this.#with(stale.line, { used: true }) : this.#questions
      const joined = wanted.joins
        ? rest.find((q) => q.open && q.who === who && q.turn === wanted.turn && q.scope === wanted.scope && waits(q))
        : undefined
      this.#holds(who, joined ? 0 : 1, 1)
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
      await this.#save(joined ? rest.map((q) => (q === joined ? question : q)) : [...rest, question], joined ? this.#next : this.#next + 1)
      return { is: 'wait', no: question.no, known: false, ...(changed ? { changed } : {}) }
    })
  }

  /**
   * Puts `lines` to the person as one question, the plan `asks` is of; the same one proposed again while it waits, or
   * while a yes to it is not used, is that one.
   */
  propose(asks: Omit<Question, 'id' | 'no' | 'at' | 'open' | 'lines'>, lines: Omit<Line, 'id'>[]): Promise<{ no: number; known: boolean }> {
    return this.#inTurn(async () => {
      const now = Date.now()
      const digests = (q: Pick<Question, 'lines'> | { lines: Omit<Line, 'id'>[] }) => q.lines.map(({ digest }) => digest).join()
      const same = this.#questions.find(
        (q) => q.plan && q.who === asks.who && digests(q) === digests({ lines }) && (waits(q) || q.lines.some((l) => usable(l, now))),
      )
      if (same) return { no: same.no, known: true }
      const refused = lines.find(
        ({ digest, about, runs = [] }) =>
          typeof this.refusedRun({ who: asks.who, turn: asks.turn, call: '' }, runs) === 'object' ||
          this.#questions.some(
            (q) =>
              q.who === asks.who &&
              q.turn === asks.turn &&
              q.lines.some((l) => (l.digest === digest || (about !== undefined && l.about === about)) && refuses(l, now)),
          ),
      )
      if (refused)
        throw new KernelError(
          'refused',
          `The person said no to line ${refused.nth} in this task already. Leave it out: do not ask for it again unless they do.`,
        )
      this.#holds(asks.who, 1, lines.length)
      const no = this.#next
      const question = {
        ...asks,
        ...saidBy(asks),
        id: `${QUESTION}${randomUUID()}`,
        no,
        at: now,
        lines: lines.map((line) => ({ ...shown(line), id: randomUUID() })),
      }
      await this.#save([...this.#questions, question], no + 1)
      return { no, known: false }
    })
  }

  /** Refuses `who` to ask `questions` and `lines` more than it may have wait. */
  #holds(who: string, questions: number, lines: number): void {
    const waiting = this.#questions.filter((q) => q.who === who && waits(q))
    const open = waiting.reduce((sum, q) => sum + q.lines.filter(({ answer }) => !answer).length, 0)
    if (waiting.length + questions <= MOST_QUESTIONS && open + lines <= MOST_LINES) return
    throw new KernelError(
      'refused',
      `Not done, and not asked: ${waiting.length} questions of yours with ${open} calls wait for the person already. Ask nothing more before they answer: do what needs no yes, then say what waits.`,
    )
  }

  /** Whether a plan says anything of `wanted` that still holds. */
  planned(wanted: Wanted): boolean {
    const now = Date.now()
    return this.#had(wanted).some(({ line }) => line.planned && (!line.answer || usable(line, now) || refuses(line, now)))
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
            Object.entries(cards).map(([card, { name, was }]) => {
              const loose = planned === 'loose'
              const node = byName.get(card) ?? card
              const stood = !theirs(node) && (was === '' || cardState(before, node, loose) === was)
              return [card, { name, was: stood && node in after.nodes ? cardState(after, node, loose) : was }]
            }),
          )
        return { ...q, ...(plan ? { plan } : {}), lines: q.lines.map((l) => (l.used ? l : { ...l, cards: now(l) })) }
      }
      await this.#save(this.#questions.map((q) => (q.who === of.who ? carried(q) : q)))
    })
  }

  /** The lines a no to which is one to `wanted` too, whatever call each is. */
  #aboutSame({ who, line: { about } }: Wanted): Had[] {
    if (about === undefined) return []
    return this.#questions
      .filter((q) => q.who === who)
      .flatMap((q) => q.lines.flatMap((line) => (line.about === about ? [{ q, line }] : [])))
  }

  /** The lines there are of the call `wanted` is. */
  #had(wanted: Wanted): Had[] {
    return this.#questions
      .filter((q) => q.who === wanted.who)
      .flatMap((q) => {
        const digest = q.plan ? wanted.as(q.plan.made) : wanted.line.digest
        return q.lines.filter((line) => line.digest === digest).map((line) => ({ q, line }))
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
    { account, admin, on }: { account: string; admin: boolean; on?: string | undefined },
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
      const said = (line: Line): Line => {
        if (no.includes(line.id)) return { ...line, answer: { yes: false, at, ...(word === undefined ? {} : { word: plain(word, 500) }) } }
        if (!agreed(line)) return line
        const cards = Object.fromEntries(this.#cardsNow(question, line).map(({ card, name, is }) => [card, { name, was: is }]))
        return { ...line, cards, answer: { yes: true, at } }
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
          ...(waits(answered) || question.lines.some(({ held }) => held) ? {} : { answered }),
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

  /** What the person answered that `who` was not told yet, which counts as told from now on. */
  news(who: string): Promise<News[]> {
    return this.#inTurn(async () => {
      const told = (q: Question, line: Line) => q.who === who && !!line.answer && !line.told
      const news = this.#questions.flatMap((q) => q.lines.filter((line) => told(q, line)).map((line) => newsOf(q, line)))
      if (news.length)
        await this.#save(this.#questions.map((q) => ({ ...q, lines: q.lines.map((l) => (told(q, l) ? { ...l, told: true } : l)) })))
      return news
    })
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

/** Whether a yes to `had` is one to `is`: of the same cards as they were, risking nothing more and costing no more. */
const same = (had: Had, is: Wanted) =>
  !changedIn(had, is).length && is.line.terms.every((term) => had.line.terms.includes(term)) && !dearer(had.line, is.line)

/** Whether `is` costs more than a yes to `was` covers. */
function dearer(was: Line, is: Pick<Covered, 'price'>): boolean {
  if (!is.price) return false
  const { cost, unpriced } = beyond(was.price ?? { cost: [], unpriced: [] }, is.price).past
  return cost.length > 0 || unpriced.length > 0
}

/** What the person is told of why what they said or were asked before (`then`) is not this, whose cards `changed`. */
const since = ({ line }: Had, is: Wanted, changed: string[], then: '上次同意' | '上次询问'): string => {
  if (changed.length) return `${changed.join('、')}在${then}后改过`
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
  cards: Object.fromEntries(Object.entries(line.cards).map(([id, { name, was }]) => [id, { name: nameIn(name), was }])),
})

/** A side of a change whose text cannot reorder what stands beside it or hide part of itself; its lines stay lines. */
const worded = (side: 'before' | 'after', value: ActivityValue | undefined): Partial<Record<typeof side, ActivityValue>> =>
  value && 'text' in value ? { [side]: { ...value, text: value.text.replace(UNSEEN, ' ') } } : {}
/** Control and format characters but for the ends of lines. */
const UNSEEN = /(?!\n)[\p{Cc}\p{Cf}]/gu

/** Who asks and why, as the person reads it (`shown`). */
const saidBy = ({ agent, task, plan }: Pick<Question, 'agent' | 'task' | 'plan'>): Partial<Question> => ({
  agent: nameIn(agent),
  ...(task === undefined ? {} : { task: nameIn(task) }),
  ...(plan ? { plan: { ...plan, summary: plain(plan.summary, LONGEST) } } : {}),
})

/** The names of the cards that are not as they were in `had`. */
const changedIn = ({ q, line }: Had, { line: { cards }, planned }: Wanted): string[] =>
  Object.entries(cards).flatMap(([id, { name, was }]) => {
    const had = line.cards[q.plan?.made[id] ?? id]?.was
    return had === (line.planned ? planned?.[id] : was) ? [] : [`「${nameIn(name)}」`]
  })

/** An answered line as its agent hears of it. */
const newsOf = ({ no }: Question, { nth, title, answer, again }: Line): News => ({
  no,
  nth,
  title,
  yes: !!answer?.yes,
  word: answer?.word,
  again,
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
