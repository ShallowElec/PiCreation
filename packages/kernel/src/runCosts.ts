import type { Change, CommandBus } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { isPerson, OWNER } from './auth'
import type { Due, KeptRun, KeptRuns, PaidRequest } from './keptRuns'
import type { Ledger, LedgerEntry } from './ledger'
import { PaidRequests } from './paid'
import type { RunOrigin } from './runs'
import { projectCost, readImage, sumCosts } from './shared/image'
import type { ShownRun } from './shared/places'
import type { Unpriced } from './shared/steps'
import { unpaid, type Estimate } from './spend'

/**
 * What the places say a run costs, and whether one of them could not say (`Session.estimate`), or a check was `missed`,
 * as it could not be made, so that it is worth making again; and the same as a page that shows it carries it.
 */
export interface Told extends Estimate {
  untold: boolean
  missed?: boolean | undefined
  asks?: ShownRun
}

/** The call that request `r` is, as one at a price nobody knows. */
export const unpricedOf = ({ of, to, request }: PaidRequest): Unpriced => ({
  on: to?.backend ?? '',
  model: request?.model ?? '',
  task: request?.task ?? (of?.kind === 'step' ? 'image-to-image' : 'generate'),
  platform: to?.platform ?? '',
})

/** What `requests` were noted to cost, or that nobody knows it. */
export const askedFor = (requests: PaidRequest[]): Estimate => ({
  cost: requests.flatMap((r) => r.cost ?? []),
  unpriced: requests.filter((r) => !r.cost).map(unpricedOf),
})

/** The person whose request `r` is. */
export const ownerOf = (r: PaidRequest): string => r.origin?.account ?? OWNER
export const nameOf = (r: PaidRequest): string => r.origin?.accountName ?? ownerOf(r)

interface RunCostOptions {
  bus: Pick<CommandBus, 'document'>
  ledger: Pick<Ledger, 'add' | 'runs'>
  kept: KeptRuns
  accountNeeded: boolean
  openRequests(): void
  error(error: unknown): void
}

export class RunCosts {
  readonly #bus: RunCostOptions['bus']
  readonly #ledger: RunCostOptions['ledger']
  readonly #kept: Pick<KeptRuns, 'due' | 'owe' | 'booked'>
  readonly #error: (error: unknown) => void
  /** The requests that cost money, each kept until its platform's final answer. */
  readonly paid: PaidRequests
  /** What each run under way has put down in the ledger so far, by its node, which runs one thing at a time. */
  readonly #charged = new Map<string, Cost[]>()
  /** The nodes whose run under way failed: it orders nothing more, though it takes a moment to end. */
  readonly #over = new Set<string>()
  /** What the budget gate weighed the run under way of each node at, which stands in for a price. */
  readonly #weighedAt = new Map<string, Estimate>()
  /**
   * A single-user project with neither a run of the person in its ledger nor a cost on its pictures when it opened: the
   * first priced picture it gets, pasted or made, writes the 「此前的花费」 of nothing, so its next open carries none over.
   */
  #uncarried = false

  constructor({ bus, ledger, kept, accountNeeded, openRequests, error }: RunCostOptions) {
    this.#bus = bus
    this.#ledger = ledger
    this.#kept = kept
    this.#error = error
    this.paid = new PaidRequests(
      kept,
      openRequests,
      error,
      ({ origin, title, node, late }, owed) => this.charge(origin, title, node, owed.cost, late, owed.entry),
      accountNeeded,
    )
  }

  prune(live: ReadonlySet<string>): void {
    for (const of of [this.#charged, this.#over, this.#weighedAt]) for (const node of of.keys()) if (!live.has(node)) of.delete(node)
  }

  over(node: string): boolean {
    return this.#over.has(node)
  }

  /** Says that the run of `node` under `signal` orders nothing more; one called off says so itself (`RunQueue.stopping`). */
  ends(node: string, signal: AbortSignal): void {
    if (!signal.aborted) this.#over.add(node)
  }

  weigh(node: string, at: Estimate): void {
    this.#weighedAt.set(node, at)
  }

  weighed(node: string): Estimate | undefined {
    return this.#weighedAt.get(node)
  }

  restore(kept: KeptRun): void {
    // What it made before the restart was charged as it was stored.
    this.#charged.set(
      kept.job.node,
      kept.results.flatMap((r) => r.made?.cost ?? []),
    )
  }

  recorded(node: string): Cost[] {
    return this.#charged.get(node) ?? []
  }

  /**
   * What the run under way for `node` has put down in the ledger so far, per currency: the part of its estimate that is
   * spent already.
   */
  charged(node: string): Cost[] {
    return sumCosts(this.recorded(node))
  }

  /**
   * What the requests may still cost that are open at their platforms and no run under way waits for, each with who sent
   * it: as good as spent until the platform gives its final answer or the person takes the request off the list. What one
   * whose result is still to be fetched cost is in the ledger, as it was made. One without a `cost` has a price nobody
   * knows. What a run under way was sent is in its estimate, until it is called off or ends without its answer.
   */
  openCosts(): { origin?: RunOrigin; cost?: Cost }[] {
    return this.paid.all().flatMap(({ status, late, origin, cost, charged }) => {
      const beside = late && status === 'sent'
      const open = !charged && (beside || ['cancelling', 'unknown', 'lost', 'stopped'].includes(status))
      return open ? [{ ...(cost ? { cost } : {}), ...(origin ? { origin } : {}) }] : []
    })
  }

  /**
   * What the request that the run under way for `node`, or its edit step `step`, waits for may cost until that is spent,
   * or that nobody knows it.
   */
  onOrder(node: string, step?: string): Estimate {
    const waited = (r: PaidRequest) => r.node === node && !r.late && !r.charged && (r.status === 'sending' || r.status === 'sent')
    const ofStep = ({ of }: PaidRequest) => step === undefined || (of?.kind === 'step' && of.step === step)
    return askedFor(this.paid.all().filter((r) => waited(r) && ofStep(r)))
  }

  /**
   * Puts what a run of `node` just spent down to `origin` in the ledger, whoever that is: the budget weighs the ledger,
   * so what a picture's results record and lose when it is deleted, or gain again when it is pasted, does not count. A
   * run nobody named, as the kernel's own on a single-user kernel, is the owner's. What was spent `beside` the queue is
   * no part of a run `node` may have under way. What a paid request owes is put down once, by its `request` (`Owed`).
   */
  charge(origin: RunOrigin | undefined, verb: string, node: string | undefined, cost: Cost[], beside = false, request?: string): void {
    if (!cost.length) return
    if (node !== undefined && !beside) this.#charged.set(node, [...this.recorded(node), ...cost])
    const name = node === undefined ? undefined : readImage(this.#bus.document.nodes[node])?.name
    const title = name ? `${verb}「${name}」` : verb
    const entry: LedgerEntry = {
      at: Date.now(),
      ...(origin ?? { actor: 'user' }),
      kind: 'run',
      title,
      ...(node === undefined ? {} : { targets: [node] }),
      cost: sumCosts(cost),
      estimated: false,
    }
    if (request === undefined) this.#ledger.add(entry).catch(this.#error)
    else this.#book({ ...entry, request })
  }

  /**
   * Puts what the platforms have made in the ledger once more: what is kept beside the project may say that it was paid
   * for where the ledger does not, as the app ended while only the project's disk was full. Once the project is the one
   * open, as the pages are told of what is spent.
   */
  chargeAgain(): void {
    const charged = this.#chargedAlone()
    for (const entry of this.#kept.due()) this.#book(entry)
    for (const { id, origin, title, node, cost } of charged) this.charge(origin, title, node, [cost], true, id)
  }

  /** The requests that were paid for and have no entry waiting: the ledger has theirs, unless it is one from before that. */
  #chargedAlone() {
    const due = new Set(this.#kept.due().map((entry) => entry.request))
    return this.paid.all().flatMap((r) => (r.charged && r.cost && !due.has(r.id) ? [{ ...r, cost: r.cost }] : []))
  }

  /** Puts `entry` in the ledger, and keeps it beside the project until the ledger has it on disk. */
  #book(entry: Due): void {
    this.#kept.owe(entry)
    this.#ledger.add(entry).then(() => this.#kept.booked(entry.request), this.#error)
  }

  /**
   * Writes down once what a single-user project's pictures recorded before the person's runs were put in the ledger, so
   * its budget does not start again. Those ledgers had runs of other actors only, which the pictures record as well, so
   * only the rest is new, less what `chargeAgain` is about to put in. The entry is written even when nothing is left, so
   * the project is not carried over twice, as when a priced picture is pasted later. A project with nothing to carry gets
   * it with its first priced picture (`#uncarried`), so an empty one keeps no ledger.
   */
  carryOver(): void {
    const runs = this.#ledger.runs()
    if (runs.some((e) => isPerson(e.actor))) return
    const recorded = projectCost(this.#bus.document)
    if (!recorded.length) {
      this.#uncarried = true
      return
    }
    const again = [...this.#kept.due(), ...this.#chargedAlone().map((r) => ({ request: r.id, cost: [r.cost] }))]
    const due = again.filter((d) => !runs.some((e) => e.request === d.request))
    this.#carried(
      unpaid(
        recorded,
        [...runs, ...due].flatMap((e) => e.cost),
      ).filter((c) => c.amount > 0),
    )
  }

  changed(changes: readonly Change[]): void {
    if (this.#uncarried && this.#priced(changes)) {
      this.#uncarried = false
      this.#carried([])
    }
  }

  /** Whether a picture `changes` touch records a cost: only those, as weighing the whole document each time grows with it. */
  #priced(changes: readonly Change[]): boolean {
    const nodes = this.#bus.document.nodes
    return changes.some((c) => {
      const node = c.table === 'nodes' ? nodes[c.id] : undefined
      return node !== undefined && projectCost({ nodes: { [c.id]: node }, edges: {} }).length > 0
    })
  }

  /** Writes down `cost` as what the project spent before the person's runs were in its ledger. */
  #carried(cost: Cost[]): void {
    this.#ledger.add({ at: Date.now(), actor: 'user', kind: 'run', title: '此前的花费', cost, estimated: false }).catch(this.#error)
  }
}
