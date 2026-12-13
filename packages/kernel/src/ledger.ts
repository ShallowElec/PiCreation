/**
 * What a project spent, action by action: each model call of an agent, what each run spent on each request or edit step,
 * whoever started it, and each tool or other spend outside a run, such as a plugin's call to its own platform. On a
 * server, where several people spend in one project, each entry names its account, so each person's spend is told
 * apart. It lives beside the project, one entry a line in `agent/ledger.jsonl`, appended and never rewritten. It is
 * not part of the document, so neither undo nor deleting or pasting a picture changes it: money spent stays spent.
 */
import { appendFile, mkdir, readFile, truncate } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Actor } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { z } from 'zod'
import { originSchema } from './runs'
import { sumCosts } from './shared/image'
import { costSchema } from './shared/steps'

/** Where in a project its ledger is. */
export const LEDGER = 'agent/ledger.jsonl'

export interface LedgerEntry {
  at: number
  actor: Actor
  /** The agent turn or task the action was part of. */
  turn?: string
  /** The person whose spend it is (`RunOrigin.account`); a server's ledger names one on every entry. */
  account?: string
  /**
   * `llm`, a call to a language model; `run`, what a run the actor started spent on one request or edit step; `tool`, a
   * tool call or another spend outside any run, with what it spent. A tool that starts runs leaves their cost to the
   * runs' own entries, so nothing is counted twice.
   */
  kind: 'llm' | 'tool' | 'run'
  /** What was done, in words for the person. */
  title: string
  /** The nodes it was done to. */
  targets?: string[]
  cost: Cost[]
  /** The cost is the provider's price list applied to the usage, not what the provider charged. */
  estimated: boolean
  /** `plan`, paid by a subscription the person holds, which costs nothing per call. */
  billing?: 'metered' | 'plan'
}

/**
 * The entry that says what a single-user project spent before it had this ledger: what its pictures recorded before the
 * person's runs were put in, or nothing for a project unpacked from a bundle, whose spend starts again on the machine it
 * moved to. A project whose ledger has a run of the person's is never carried over again.
 */
export const carriedOver = (cost: Cost[]): LedgerEntry => ({
  at: Date.now(),
  actor: 'user',
  kind: 'run',
  title: '此前的花费',
  cost,
  estimated: false,
})

const entrySchema = originSchema.extend({
  at: z.number(),
  kind: z.enum(['llm', 'tool', 'run']),
  title: z.string(),
  targets: z.array(z.string()).optional(),
  cost: z.array(costSchema),
  estimated: z.boolean(),
  billing: z.enum(['metered', 'plan']).optional(),
}) satisfies z.ZodType<LedgerEntry>

/** The JSON in `line`; undefined for none, which the caller reports as a damaged line. */
function json(line: string): unknown {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

export class Ledger {
  readonly #file: string
  readonly #entries: LedgerEntry[]
  readonly #listeners: ((entry: LedgerEntry) => void)[] = []
  #writing: Promise<void> = Promise.resolve()

  private constructor(file: string, entries: LedgerEntry[]) {
    this.#file = file
    this.#entries = entries
  }

  /**
   * Reads the ledger in `file`; an empty one when it is not there. A crash while an entry was appended leaves a line
   * without its end, which is cut off, so the next entry starts a line of its own. Any other line that is no entry is
   * skipped and told to `warn`.
   */
  static async open(file: string, warn: (message: string) => void): Promise<Ledger> {
    const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return ''
      throw error
    })
    const whole = text.slice(0, text.lastIndexOf('\n') + 1)
    if (whole !== text) await truncate(file, Buffer.byteLength(whole))
    const entries: LedgerEntry[] = []
    for (const [index, line] of whole.split('\n').entries()) {
      if (!line) continue
      const entry = entrySchema.safeParse(json(line))
      if (entry.success) entries.push(entry.data)
      else warn(`skipped line ${index + 1} of ${file}, which is not a ledger entry`)
    }
    return new Ledger(file, entries)
  }

  /**
   * Records `entry`, which counts at once; the promise settles once it is on disk. Entries are written one after
   * another, so the file keeps their order.
   */
  add(entry: LedgerEntry): Promise<void> {
    this.#entries.push(entry)
    for (const listener of this.#listeners) listener(entry)
    const line = `${JSON.stringify(entry)}\n`
    const written = this.#writing.then(async () => {
      await mkdir(dirname(this.#file), { recursive: true })
      await appendFile(this.#file, line)
    })
    this.#writing = written.catch(() => undefined)
    return written
  }

  /** Has `listener` hear each entry as it is added. */
  listen(listener: (entry: LedgerEntry) => void): void {
    this.#listeners.push(listener)
  }

  /** The entries of `turn`, oldest first, and what they cost together, per currency. */
  turn(turn: string): { entries: LedgerEntry[]; total: Cost[] } {
    const entries = this.#entries.filter((e) => e.turn === turn)
    return { entries, total: sumCosts(entries.flatMap((e) => e.cost)) }
  }

  /**
   * What was spent outside runs, per currency: calls to language models and what tools spent themselves, such as a
   * provider trial. No picture records it, unlike what runs spend.
   */
  outsideRuns(): Cost[] {
    return sumCosts(this.#entries.flatMap((e) => (e.kind === 'run' ? [] : e.cost)))
  }

  /** What was spent in the project, per currency, by anyone. */
  total(): Cost[] {
    return sumCosts(this.#entries.flatMap((e) => e.cost))
  }

  /** The entries of what runs spent, oldest first. */
  runs(): LedgerEntry[] {
    return this.#entries.filter((e) => e.kind === 'run')
  }

  /** What `actor` has spent in the project, per currency, in runs that are over and in everything else it did. */
  spent(actor: Actor): Cost[] {
    return sumCosts(this.#entries.flatMap((e) => (e.actor === actor ? e.cost : [])))
  }

  /** What the person `account` has spent in the project, per currency: everything put down to them, runs included. */
  spentBy(account: string): Cost[] {
    return sumCosts(this.#entries.flatMap((e) => (e.account === account ? e.cost : [])))
  }

  /** Waits for every entry added so far to be written. */
  saved(): Promise<void> {
    return this.#writing
  }
}
