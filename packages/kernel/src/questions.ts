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
import type { Actor, ProjectDocument } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { z } from 'zod'
import type { Activity } from './activity'
import { agentKey } from './agentModes'
import { writeAtomic } from './project'
import { AGENT_MODES, type AgentMode } from './shared/agentMode'
import { QUESTION, questionLineSchema, type AgentQuestion, type QuestionReply } from './shared/question'
import { money } from './shared/image'
import { KernelError } from './shared/rpc'
import { costSchema, listedSchema } from './shared/steps'
import { beyond } from './spend'

/** How long a yes may wait for its call, after which what was agreed to may be long past what the person has in mind. */
const YES_MS = 24 * 60 * 60_000

const lineSchema = questionLineSchema.extend({
  /** The tool and its arguments, hashed: they can hold a whole prompt. */
  digest: z.string(),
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
  /** The platforms it goes to. */
  platforms: z.array(z.string()).optional(),
  /** What the agent does after a yes, in place of the same call again, where that would do over what the call had done. */
  again: z.string().optional(),
  answer: z.object({ yes: z.boolean(), at: z.number() }).optional(),
  /** The agent was told the answer. */
  told: z.boolean().optional(),
  used: z.boolean().optional(),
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
  /** Takes further lines while it waits. */
  open: z.boolean().optional(),
  lines: z.array(lineSchema),
})
export type Question = z.infer<typeof keptSchema>
const fileSchema = z.object({ next: z.number(), questions: z.array(keptSchema) })

/** A call that needs a yes: who asks, and the line it puts to the person. */
export interface Wanted extends Pick<Question, 'who' | 'turn' | 'agent' | 'task' | 'account' | 'scope' | 'node'> {
  /** It may stand with others in one question. */
  joins: boolean
  /** What its task has spent so far in `currency`. */
  spent?: (currency: string) => number
  line: Omit<Line, 'id' | 'answer' | 'told' | 'used' | 'by'>
}

/** What a call may do: go ahead on the yes it had, wait for the answer to `no`, or leave it as the person said no. */
export type Ruling =
  | { is: 'yes'; no: number; waited: number }
  | { is: 'no'; no: number }
  /** `known`: it was asked already. `changed`: why the yes it had is not for this, by the names of the cards that changed. */
  | { is: 'wait'; no: number; known: boolean; changed?: string[] }

/** What an answer is told to its agent as. */
export interface News {
  no: number
  title: string
  yes: boolean
  again?: string | undefined
}

/** What the pages, 活动 and the agent itself hear of a change. */
export interface Change {
  /** How calls that waited stand now, by their entries in 活动. */
  over: { call: string; how: 'yes' | 'no' | 'withdrawn' }[]
  /** The question the person has just answered the last of. */
  answered?: Question
}

/** Who asks: an external agent by its token, the built-in one by the conversation it is in, which alone knows what it asked for. */
export const askerOf = (caller: { actor: Actor; account?: string | undefined; client?: string | undefined }): string =>
  caller.actor.startsWith('agent:') ? `${agentKey(caller)}\n${caller.client ?? ''}` : caller.actor

/** Whether `who` is the agent that goes by the mode of `key` (`agentKey`). */
export const isAgent = (who: string, key: string): boolean => who.split('\n')[0] === key

const waits = (question: Question) => question.lines.some(({ answer }) => !answer)
/** Whether a yes `line` had is still there to be used. */
const usable = ({ answer, used }: Line, now: number) => answer?.yes === true && !used && now - answer.at < YES_MS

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

/** What card `id` is and what leads into it, which decides what a run of it makes and what its deletion takes. */
export function cardState({ nodes, edges }: ProjectDocument, id: string): string {
  const into = Object.values(edges)
    .filter(({ to }) => to.node === id)
    .map(({ from, to }) => JSON.stringify(sorted([from, to, nodes[from.node]?.params])))
  return hash([nodes[id]?.params, into.toSorted()])
}

export class Questions {
  readonly #file: string
  #next: number
  #questions: Question[]
  #turn: Promise<unknown> = Promise.resolve()
  readonly #listeners = new Set<(change: Change) => void>()

  readonly #warn: (message: string) => void

  private constructor(file: string, warn: (message: string) => void, { next, questions }: z.infer<typeof fileSchema>) {
    this.#file = file
    this.#warn = warn
    this.#next = next
    this.#questions = questions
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
    const none = { next: 1, questions: [] }
    const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (text === undefined) return new Questions(file, warn, none)
    try {
      const { next, questions } = fileSchema.parse(JSON.parse(text))
      return new Questions(file, warn, { next, questions: questions.filter(wanted) })
    } catch (error) {
      warn(`what agents asked in this project is damaged, ${file}: ${error instanceof Error ? error.message : String(error)}`)
      return new Questions(file, warn, none)
    }
  }

  listen(listener: (change: Change) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** The questions waiting, oldest first, as pages have them. */
  pending(): AgentQuestion[] {
    return this.#questions.filter(waits).map(({ id, at, agent, task, account, scope, node, lines }) => ({
      id,
      at,
      agent,
      account,
      ...(task === undefined ? {} : { task }),
      ...(scope === undefined ? {} : { scope }),
      ...(node === undefined ? {} : { node }),
      lines: lines
        .filter(({ answer }) => !answer)
        .map(({ id, title, objects, facts, irreversible, cost, cap }) => ({
          ...{ id, title, objects, facts, irreversible },
          ...(cost ? { cost } : {}),
          ...(cap ? { cap } : {}),
        })),
    }))
  }

  /**
   * What yeses that task `turn` of `who` used let it do more of: spend up to `cap` in all, in place of the caps before, and
   * send to `platforms`. Nothing of one taken back (`withdraw`), or older than a yes may be.
   */
  given(who: string, turn: string): { cap?: Cost; platforms: string[] } {
    const now = Date.now()
    const lines = this.#questions
      .filter((q) => q.who === who)
      .flatMap((q) => q.lines.filter(({ by, answer }) => by === turn && answer && now - answer.at < YES_MS))
    const cap = lines.toSorted((a, b) => a.answer!.at - b.answer!.at).findLast((line) => line.cap)?.cap
    return { ...(cap ? { cap } : {}), platforms: lines.flatMap(({ platforms = [] }) => platforms) }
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
      const had = this.#questions
        .flatMap((q) => (q.who === who ? q.lines.map((line) => ({ q, line })) : []))
        .filter((l) => l.line.digest === line.digest)
      const open = had.find((l) => !l.line.answer)
      if (open) return { is: 'wait', no: open.q.no, known: true }
      const no = had.find((l) => l.line.answer?.yes === false && !l.line.told)
      if (no) {
        await this.#save(this.#with(no.line, { told: true }))
        return { is: 'no', no: no.q.no }
      }
      const yeses = had.filter((l) => usable(l.line, now))
      const yes = yeses.find((l) => same(l.line, line))
      if (yes) {
        // The cap was offered on top of what the task had spent; the one that uses it may be another, or have spent more.
        const { cap } = yes.line
        const raised = cap && { ...cap, amount: cap.amount + (wanted.spent?.(cap.currency) ?? 0) }
        const { turn } = wanted
        await this.#save(
          this.#with(yes.line, { used: true, told: true, ...(turn === undefined ? {} : { by: turn }), ...(raised ? { cap: raised } : {}) }),
        )
        return { is: 'yes', no: yes.q.no, waited: yes.line.answer!.at - yes.q.at }
      }
      const [stale] = yeses
      const changed = stale && changedIn(stale.line, line)
      const asked: Line = {
        ...line,
        ...(changed ? { facts: [...line.facts, since(stale.line, line, changed)] } : {}),
        id: randomUUID(),
      }
      // One that was agreed to as it was is no use any more.
      const rest = stale ? this.#with(stale.line, { used: true }) : this.#questions
      const joined = wanted.joins
        ? rest.find((q) => q.open && q.who === who && q.turn === wanted.turn && q.scope === wanted.scope && waits(q))
        : undefined
      const { joins, line: _line, spent: _spent, ...asks } = wanted
      const question: Question = joined
        ? { ...joined, lines: [...joined.lines, asked] }
        : { ...asks, id: `${QUESTION}${randomUUID()}`, no: this.#next, at: now, ...(joins ? { open: true } : {}), lines: [asked] }
      await this.#save(joined ? rest.map((q) => (q === joined ? question : q)) : [...rest, question], joined ? this.#next : this.#next + 1)
      return { is: 'wait', no: question.no, known: false, ...(changed ? { changed } : {}) }
    })
  }

  /** The person `account`, whose page may answer for the machine with `admin`, answers lines of question `id`. */
  answer(id: string, reply: QuestionReply, { account, admin }: { account: string; admin: boolean }): Promise<void> {
    return this.#inTurn(async () => {
      const question = this.#questions.find((q) => q.id === id)
      if (question && (question.account !== account || (question.scope && !admin))) throw new KernelError('refused', '这个询问不是问你的')
      const lines = Object.keys(reply).map((line) => question?.lines.find((l) => l.id === line))
      if (!question || lines.some((line) => !line)) throw new KernelError('not-found', '这个询问已经结束')
      if (lines.some((line) => line?.answer)) throw new KernelError('conflict', '已经回答过')
      const at = Date.now()
      const answered: Question = {
        ...question,
        lines: question.lines.map((line) => (Object.hasOwn(reply, line.id) ? { ...line, answer: { yes: reply[line.id]!, at } } : line)),
      }
      await this.#save(
        this.#questions.map((q) => (q === question ? answered : q)),
        this.#next,
        {
          over: question.lines.flatMap(({ id, call }) => (Object.hasOwn(reply, id) ? [{ call, how: reply[id] ? 'yes' : 'no' }] : [])),
          ...(waits(answered) ? {} : { answered }),
        },
      )
    })
  }

  /**
   * Takes back the lines `which` picks, with the yeses to them and what those let a task go on doing (`given`), whether
   * that can be written or not.
   */
  withdraw(which: (question: Question, line: Line) => boolean): Promise<void> {
    return this.#inTurn(async () => {
      const gone = this.#questions.flatMap((q) => q.lines.filter((line) => which(q, line)))
      if (!gone.length) return
      this.#questions = this.#questions
        .map((q) => ({ ...q, lines: q.lines.filter((line) => !gone.includes(line)) }))
        .filter((q) => q.lines.length)
      this.#tell({ over: gone.flatMap(({ call, answer, used }) => (answer?.yes === false || used ? [] : [{ call, how: 'withdrawn' }])) })
      await this.#write(this.#questions, this.#next).catch((error: unknown) =>
        this.#warn(`could not save that agents' questions were withdrawn, ${this.#file}: ${String(error)}`),
      )
    })
  }

  /** What the person answered that `who` was not told yet, which counts as told from now on. */
  news(who: string): Promise<News[]> {
    return this.#inTurn(async () => {
      const told = (q: Question, line: Line) => q.who === who && !!line.answer && !line.told
      const news = this.#questions.flatMap((q) =>
        q.lines.filter((line) => told(q, line)).map(({ title, answer, again }) => ({ no: q.no, title, yes: answer!.yes, again })),
      )
      if (news.length)
        await this.#save(this.#questions.map((q) => ({ ...q, lines: q.lines.map((l) => (told(q, l) ? { ...l, told: true } : l)) })))
      return news
    })
  }

  /** How question `no` of `who` stands once nothing of it waits, or `ms` have gone by or `signal` aborts. */
  async settled(who: string, no: number, ms: number, signal: AbortSignal): Promise<'waiting' | 'gone' | News[]> {
    const stands = () => {
      const question = this.#questions.find((q) => q.who === who && q.no === no)
      if (!question) return 'gone'
      return waits(question) ? 'waiting' : question.lines.map(({ title, answer, again }) => ({ no, title, yes: answer!.yes, again }))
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

  #write(questions: Question[], next: number): Promise<void> {
    const now = Date.now()
    // What is over is of no more use to anyone: used, too old, or refused and told.
    const over = (line: Line) => !!line.answer && now - line.answer.at >= YES_MS
    const kept = questions.filter((q) => !q.lines.every(over))
    return writeAtomic(this.#file, JSON.stringify({ next, questions: kept }, null, 2), 0o600)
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

/** Whether a yes to `was` is one to `is`: of the same cards as they were, risking nothing more and costing no more. */
const same = (was: Line, is: Wanted['line']) =>
  !changedIn(was, is).length && is.terms.every((term) => was.terms.includes(term)) && !dearer(was, is)

/** Whether `is` costs more than a yes to `was` covers. */
function dearer(was: Line, is: Wanted['line']): boolean {
  if (!is.price) return false
  const { cost, unpriced } = beyond(was.price ?? { cost: [], unpriced: [] }, is.price).past
  return cost.length > 0 || unpriced.length > 0
}

/** What the person is told of why a yes to `was` is not one to `is`, whose cards `changed`. */
const since = (was: Line, is: Wanted['line'], changed: string[]): string => {
  if (changed.length) return `${changed.join('、')}在上次同意后改过`
  return dearer(was, is) && was.cost?.length ? `比上次同意的贵，当时是 ${was.cost.map(money).join(' + ')}` : '和上次同意的内容不同'
}

/** The names of the cards that are not as they were in `was`. */
const changedIn = (was: Line, is: Wanted['line']): string[] =>
  Object.entries(is.cards).flatMap(([id, { name, was: state }]) => (state === was.cards[id]?.was ? [] : [`「${name}」`]))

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
