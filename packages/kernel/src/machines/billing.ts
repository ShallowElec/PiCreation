/**
 * What a remote machine costs while this kernel knows it running: a session from its worker first being reached after
 * a connect until it is shut down or lost for good, a lost connection inside its grace window included as far as the
 * machine is known to have been up (`upTo`). Its runs cost
 * their time on the GPU at the machine's rate, which each run's result records (`Made.cost`). The rest of the session,
 * standing time (starting, idle, installs, downloads), is charged through the spend gate to the project that last ran
 * something there, in increments and at the end, so a crash loses at most one increment of it. A machine without a
 * rate is timed and charged nothing.
 */
import type { Cost } from '@picreation/plugin-api'
import { OWNER } from '../auth'
import type { Ledger } from '../ledger'
import type { MachineCap, MachineSession } from '../shared/calls/machines'
import { money } from '../shared/image'
import { KernelError } from '../shared/rpc'
import type { Spend } from '../spend'

/**
 * Refuses a cap in money of another currency than the rate's, which would never be reached, as no currency is
 * converted: the cap is the person's hard stop, so it must not be off without their knowing.
 */
export function checkCap(rate: Cost | undefined, cap: MachineCap | undefined): void {
  if (rate && cap && 'currency' in cap && cap.currency !== rate.currency)
    throw new KernelError('refused', `花费上限的币种（${cap.currency}）要和价格的币种（${rate.currency}）一样`)
}

/** How often standing time is charged while a session lasts (`settle`). */
export const INCREMENT_MS = 15 * 60_000

/** What `seconds` of a machine cost at `rate`, an hour's price. */
export const costOf = (rate: Cost, seconds: number): Cost => ({ amount: (rate.amount * seconds) / 3600, currency: rate.currency })

/** The machine as billing reads it, as it is now: the person may change its rate and cap during a session. */
interface Billed {
  name: string
  rate?: Cost
  cap?: MachineCap
}

export interface BillingDeps {
  now(): number
  /**
   * The latest moment the machine is known to have been up: now while its worker is heard from. A machine not heard
   * from may have been off, as when it shut itself down while this computer slept, so its time is counted only up to then.
   */
  upTo(): number
  machine(): Billed
  /** Charges `spend` to the project in folder `project`, or the open one when undefined; rejects when it could not. */
  charge(project: string | undefined, spend: Spend): Promise<void>
  log(message: string): void
}

export interface Session {
  startedAt: number
  runSeconds: number
  /** The standing seconds charged so far, those still owed included. */
  charged: number
}

/** Standing time that could not be charged, as with the disk full: at the rate of then, to the project of then. */
export interface Owed {
  project?: string | undefined
  cost: Cost
}

/** `owed` and `more`, which is one charge with what its project owes already. */
function owing(owed: readonly Owed[], more: Owed): readonly Owed[] {
  const same = owed.find((o) => o.project === more.project && o.cost.currency === more.cost.currency)
  if (!same) return [...owed, more]
  return owed.map((o) => (o === same ? { ...o, cost: { ...o.cost, amount: o.cost.amount + more.cost.amount } } : o))
}

export class MachineBilling {
  readonly #d: BillingDeps
  #session: Session | null = null
  /** Runs under way on the machine, and since when one has been: their time is not standing time. */
  #runs = 0
  #busySince: number | null = null
  /** The project that last ran something on the machine, which its standing time is charged to. */
  #project: string | undefined
  /** Charged with the next, whatever session is open by then. */
  #owed: readonly Owed[]
  /** The charge under way, which the next one waits for, so no standing second is charged twice. */
  #charging: Promise<void> = Promise.resolve()

  constructor(deps: BillingDeps, project?: string, session?: Session, owed: readonly Owed[] = []) {
    this.#d = deps
    this.#project = project
    this.#owed = owed
    if (session) this.#session = { startedAt: session.startedAt, runSeconds: session.runSeconds, charged: session.charged }
  }

  /** The session as it is, to be continued by a billing made from it; null while none is open. */
  snapshot(): Session | null {
    return this.#session && { ...this.#session }
  }

  get project(): string | undefined {
    return this.#project
  }

  /** What could not be charged, less what is being charged now, which a kernel that ends meanwhile loses rather than charge twice. */
  get owed(): readonly Owed[] {
    return this.#owed
  }

  /** Begins a session, unless one lasts: a connection that came back inside its grace window keeps its session. */
  begin(): void {
    if (this.#session) return
    this.#session = { startedAt: this.#d.now(), runSeconds: 0, charged: 0 }
  }

  /** A run was handed to the machine. */
  runStarted(): void {
    if (this.#runs++ === 0) this.#busySince = this.#d.now()
  }

  /** A run handed to the machine ended, having held its GPU `gpuSeconds`, for the project open now (`project`). */
  runEnded(gpuSeconds: number, project: string | undefined): void {
    this.#runs = Math.max(0, this.#runs - 1)
    if (this.#runs === 0) this.#busySince = null
    if (this.#session) this.#session.runSeconds += gpuSeconds
    if (project !== undefined) this.#project = project
  }

  /** The session's standing seconds up to `at`; time since a run began counts once that run says what of it was its own. */
  #standing(session: Session, at: number): number {
    const until = Math.min(at, this.#busySince ?? at)
    return Math.max(0, (until - session.startedAt) / 1000 - session.runSeconds)
  }

  /** The session; what it cost so far is its whole time at the rate, the runs under way included. */
  info(): MachineSession | undefined {
    const session = this.#session
    if (!session) return undefined
    const { rate } = this.#d.machine()
    const upTo = this.#d.upTo()
    const standingSeconds = this.#standing(session, upTo)
    const seconds = Math.max((upTo - session.startedAt) / 1000, session.runSeconds + standingSeconds)
    return {
      startedAt: session.startedAt,
      runSeconds: session.runSeconds,
      standingSeconds,
      ...(rate ? { cost: costOf(rate, seconds) } : {}),
    }
  }

  /** Why the machine takes no new run, as its session reached its cap; null while it has not. */
  capped(): string | null {
    const { name, cap } = this.#d.machine()
    const session = this.info()
    if (!cap || !session) return null
    if ('hours' in cap)
      return (this.#d.upTo() - session.startedAt) / 3_600_000 >= cap.hours ? `${name} 已到时长上限（${cap.hours} 小时）` : null
    // In the rate's currency, as `checkCap` refuses any other.
    const cost = session.cost
    if (!cost || cost.amount < cap.amount) return null
    return `${name} 已到花费上限（${money(cap)}）`
  }

  /** Charges the standing time not yet charged; what cannot be charged now is tried again next time. */
  settle(): Promise<void> {
    return this.#settle(this.#session, this.#d.upTo())
  }

  /** Charges the standing time of `session` not yet charged, up to `at`, and what is owed, once the charge before is done. */
  #settle(session: Session | null, at: number): Promise<void> {
    const { name, rate } = this.#d.machine()
    let due = this.#owed
    this.#owed = []
    const fresh = session && rate ? this.#standing(session, at) - session.charged : 0
    if (session && rate && fresh > 0) {
      session.charged += fresh
      due = owing(due, { project: this.#project, cost: costOf(rate, fresh) })
    }
    this.#charging = this.#charging.then(async () => {
      for (const one of due)
        try {
          // Spent already, so there is nothing to weigh: the person was asked before connecting, at the idle time's worth.
          await this.#d.charge(one.project, {
            kind: 'spend',
            title: `${name} 空闲和准备`,
            estimate: async () => [],
            spend: async () => [one.cost],
          })
        } catch (error) {
          this.#owed = owing(this.#owed, one)
          this.#d.log(`could not charge the standing time of ${name}: ${error instanceof Error ? error.message : String(error)}`)
        }
    })
    return this.#charging
  }

  /** Ends the session at `at`, charging what is left of its standing time; one already ended stays so. */
  end(at = this.#d.upTo()): Promise<void> {
    const session = this.#session
    if (!session) return this.#charging
    this.#session = null
    return this.#settle(session, at)
  }
}

/** What charging a project for standing time reads of the kernel. */
export interface ChargeDeps {
  /** The open project's folder; undefined while none is. */
  open(): string | undefined
  /** Puts `spend` through the spend gate in the open project, as the owner's, whose machine stood. */
  gate(spend: Spend): Promise<void>
  /** The ledger of the closed project in folder `dir`; null when no project is there any more. */
  ledger(dir: string): Promise<Pick<Ledger, 'add'> | null>
}

/**
 * Charges a spend to the project in folder `project`: through the spend gate while it is open, else written in its own
 * ledger, which its budget reads once it is opened. A project no longer there, or none named, leaves it to the open one.
 */
export const projectCharge =
  (d: ChargeDeps) =>
  async (project: string | undefined, spend: Spend): Promise<void> => {
    const open = d.open()
    if (project !== undefined && project !== open) {
      const ledger = await d.ledger(project)
      if (ledger) {
        const cost = (await spend.spend()) ?? []
        await ledger.add({ at: Date.now(), actor: 'user', account: OWNER, kind: 'tool', title: spend.title, cost, estimated: false })
        return
      }
    }
    if (open === undefined) throw new Error('没有打开的项目可以记这笔花费')
    await d.gate(spend)
  }
