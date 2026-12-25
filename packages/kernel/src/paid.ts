/**
 * The requests of a project that cost money at a platform. Each is on disk before it leaves (`KeptRuns`) and goes only
 * with its platform's final answer or as the person removes it, so what was paid for is neither forgotten nor ordered
 * twice, whatever becomes of its run, its plugin or the app meanwhile.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { Cost, GenerateRequest, JobState, Made } from '@picreation/plugin-api'
import { MESSAGES, unreachable } from '@picreation/provider-kit'
import { Starting } from './backend'
import { because, inWords, UNKNOWN, worded } from './shared/reason'
import { CLOUD_GRACE_MS, paidFor, PluginError } from './pluginHost'
import { jobRunsOn, PluginGone, RunFailure, Unwatched } from './runs'
import { emptyWords } from './shared/image'
import { KernelError } from './shared/rpc'
import { inputsOf, mapInputs } from './shared/calls/worker'
import type { KeptRuns, PaidRequest, Platform } from './keptRuns'

/** What the platform's plugin says a request would cost now; undefined when it has no price for it or cannot be asked. */
export type Price = () => Promise<Cost | undefined>

/** Follows one request to platform `to`, from before it leaves; asked for as `request` is ready to go. */
export type Paying = (to: Platform, request: GenerateRequest, price: Price) => Promise<PaidCall | Bought>

/** What a request made before, its files in the request's folder by now: it is not sent again. */
interface Bought {
  made: Made
}

/** What follows a request that costs money, as the backends tell of it. */
export interface PaidCall {
  /** The job it was sent as before: that is collected, and nothing is sent. */
  state?: JobState
  /** See JobContext.sending. */
  sending(cost?: Cost): Promise<void>
  /** See JobContext.submitted; one that cannot be written down is told of (`keep`), and its job goes on. */
  submitted(state: JobState): Promise<void>
  /** See JobContext.ended. */
  ended(): void
  /** Learns by `price` what a job sent before costs, when the app that sent it wrote down no price. */
  priced?(price: Price): void
  /** Hears what it made, and answers that for whoever asked for it. */
  finished?(made: Made): Promise<Made>
  /** It came to `error`, which its run would show as `shown`; answers what the run ends with. */
  failed(shown: unknown, error: unknown): unknown
}

/** What is to be put down for a paid request, under `entry`, by which the ledger takes it once (`LedgerEntry.request`). */
export interface Owed {
  cost: Cost[]
  entry: string
}

/** What `request` still owes now that its platform says it charged `cost`: only what is above what was put down before. */
function owing({ id, charged, cost: before }: PaidRequest, cost: Cost | undefined): Owed {
  if (!cost) return { cost: [], entry: id }
  if (!charged || !before) return { cost: [cost], entry: id }
  if (before.currency !== cost.currency || cost.amount <= before.amount) return { cost: [], entry: id }
  const more = Math.round((cost.amount - before.amount) * 1e6) / 1e6
  return { cost: [{ amount: more, currency: cost.currency }], entry: `${id}:${cost.amount}` }
}

/** A request `PaidRequests.follow` follows, for the run that takes what it made. */
export interface Followed extends PaidCall {
  readonly id: string
  /** What it made, at its estimate when the plugin does not say what it cost. */
  finished(made: Made): Promise<Made>
  /**
   * What is to be put down as spent now that its platform has made it, whatever becomes of that here: what `made` says it
   * cost, once, so for a job fetched again only what that is above what was put down before.
   */
  owed(made: Made): Owed
  /**
   * What it made is in the project: answers its id when nothing is left to say, for the write that keeps the results to
   * let go of it (`KeptRuns.set`). One the person had called off stays, for them to hear of it.
   */
  stored(late?: boolean): string | undefined
  /** What it made is in the project as assets, `made`, for the rest of its edit step to use, now or as it runs again. */
  bought(made: Made, late: boolean): void
  /**
   * What it made could not be kept, for `error`: a job can be fetched again, so it stays, and what came with the answer
   * to its request is lost, though paid for. Answers what the run ends with.
   */
  unstored(error: unknown): RunFailure
}

/** What a request is for, as its run knows it. */
export type About = Omit<PaidRequest, 'id' | 'status' | 'at' | 'to' | 'request' | 'cost' | 'state' | 'made' | 'gone' | 'late'>

export class PaidRequests {
  readonly #kept: KeptRuns
  readonly #changed: () => void
  /** Hears that a record could not be written. */
  readonly #error: (error: unknown) => void
  /** Puts down as spent what a request owes that has nothing to show for it. */
  readonly #spent: (request: PaidRequest, owed: Owed) => void
  /** Its files are on a server's disk, which is not the person's own to make room on. */
  readonly #served: boolean
  /** Set as the app quits or the project closes: no request leaves any more, and none under way ends for its run. */
  #held = false
  readonly #settling = new Set<() => void>()

  constructor(
    kept: KeptRuns,
    changed: () => void,
    error: (error: unknown) => void,
    spent: (request: PaidRequest, owed: Owed) => void,
    served: boolean,
  ) {
    this.#kept = kept
    this.#served = served
    this.#changed = () => {
      for (const settle of this.#settling) settle()
      changed()
    }
    this.#error = error
    this.#spent = spent
  }

  all(): PaidRequest[] {
    return this.#kept.paid()
  }

  /** Has the pages look again, once what could not be written was, or the write that kept what a request made let go of it. */
  told(): void {
    this.#changed()
  }

  find(id: string): PaidRequest | undefined {
    return this.all().find((r) => r.id === id)
  }

  /** Keeps `request` as it is now; one that cannot be written is kept until the app ends, and told of. */
  keep(request: PaidRequest): void {
    const { unsaved } = this.#kept
    this.#kept.keepPaid(request).then(
      () => unsaved && this.#changed(),
      (error: unknown) => {
        this.#error(error)
        this.#changed()
      },
    )
    this.#changed()
  }

  release(...ids: string[]): void {
    if (!ids.length) return
    this.#kept.releasePaid(...ids).catch(this.#error)
    this.#changed()
  }

  /** Puts down what `request` owes at `cost`, by default what it is known to, and answers it as charged for that. */
  #charge(request: PaidRequest, cost = request.cost): PaidRequest {
    const owed = owing(request, cost)
    if (owed.cost.length) this.#spent(request, owed)
    return { ...request, charged: true, ...(owed.cost.length && cost ? { cost } : {}) }
  }

  /** `request` was done at its platform, and what it made is not to be had: it is paid for, which the person has yet to hear. */
  expire(request: PaidRequest): void {
    const { state: _, request: __, of: ___, ...rest } = this.#charge(request)
    this.keep({ ...rest, status: 'expired', at: Date.now() })
  }

  /**
   * What waited for job `id` ended on `error` without the job's end, as an edit step whose plugin did not start: it is
   * left to be asked about again. Answers what its run ends with, which names a job that can be waited for again.
   */
  unfollowed(id: string, error?: unknown): unknown {
    const request = this.find(id)
    if (this.#held || !request) return error
    if (request.status === 'cancelling') this.keep({ ...request, status: 'stopped', at: Date.now() })
    if (request.status !== 'sent') return error
    return request.to && error !== undefined
      ? this.#lost(request, request.to, error, error)
      : this.keep({ ...request, status: 'lost', at: Date.now() })
  }

  /** Lets no request leave any more, and those at their platforms run on for the project's next opening. */
  end(): void {
    this.#held = true
  }

  /**
   * As `end`, and waits for the requests that left to be answered, at most as long as a platform is given for that:
   * killed with its plugin, one would be neither known to be sent nor known not to be.
   */
  hold(): Promise<void> {
    this.end()
    return this.answered(CLOUD_GRACE_MS)
  }

  /** How many requests left and have no answer yet: a job is not known by then, and a picture may come with the answer. */
  get unanswered(): number {
    return this.all().filter((r) => r.status === 'sending').length
  }

  /** Waits until every request that left is answered, for `ms` or until `over` at most. */
  answered(ms: number, over?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(late)
        this.#settling.delete(settle)
        over?.removeEventListener('abort', done)
        resolve()
      }
      const settle = () => {
        if (!this.unanswered) done()
      }
      const late = setTimeout(done, ms)
      over?.addEventListener('abort', done, { once: true })
      this.#settling.add(settle)
      settle()
    })
  }

  /**
   * Follows `request` to platform `to` for the run `signal` cancels; with `known`, one that was sent before and whose job
   * is collected. The record is written before the request leaves, and each change of it as it happens. One whose plugin
   * does not say what the request costs is put down at `price`.
   */
  follow(
    about: About,
    to: Platform,
    request: GenerateRequest | undefined,
    signal: AbortSignal,
    known?: PaidRequest,
    price?: Price,
  ): Followed {
    const id = known?.id ?? randomUUID()
    let record: PaidRequest | undefined
    // Unwatched, it runs on for the next opening; without the plugin of its edit step, for the step's next run.
    const calledOff = () => signal.aborted && !jobRunsOn(signal.reason)
    const now = (change: Partial<PaidRequest>) => {
      if (!record) return
      record = { ...record, ...change, at: Date.now() }
      this.keep(record)
    }
    const cancelling = () => {
      if (calledOff()) now({ status: 'cancelling' })
    }
    const over = () => signal.removeEventListener('abort', cancelling)
    const release = () => {
      if (record) this.release(record.id)
      record = undefined
    }
    const start = (cost?: Cost): PaidRequest => {
      const { dir: _, preview: __, ...sent } = request ?? { dir: '' }
      return {
        id,
        status: 'sending',
        at: Date.now(),
        to,
        ...about,
        ...(request ? { request: sent as PaidRequest['request'] & object } : {}),
        ...(cost ? { cost } : {}),
      }
    }
    // What came with the answer to its request is nowhere else, and what a job made is still at its platform.
    const unstored = (error: unknown): RunFailure => {
      over()
      const { message, detail } = worded(because('任务已完成并计费，但结果没有保存', error), this.#served)
      const shown = new RunFailure(message, { code: 'expired', detail })
      if (record?.state !== undefined) return this.#lost(record, to, shown, error)
      release()
      return shown
    }
    let pricing: Promise<void> | undefined
    const priced = (by = price) => {
      if (!record || record.cost) return
      pricing ??= by?.().then((cost) => {
        const kept = this.find(id)
        if (!cost || !kept || this.#held) return
        if (record) record = { ...record, cost }
        this.keep({ ...kept, cost })
      })
    }
    /** Its platform ended it with nothing made, which `error` tells: what that says was charged is put down, once. */
    const emptied = (shown: unknown, { outcome: { cost, empty }, detail }: PluginError): unknown => {
      if (!record) return shown
      if (cost) record = this.#charge(record, cost)
      // Its model is free.
      else if (!record.charged && record.cost?.amount === 0) {
        release()
        return shown
      }
      record = { ...record, empty: true }
      const charged = !!record.charged
      // Its run is not told, so the next opening finds what became of it.
      if (this.#held) {
        now({ status: 'unknown' })
        return shown
      }
      const { state } = record
      const again = empty !== 'over' && state !== undefined
      if (calledOff() && (again || !charged)) {
        now({ status: 'stopped' })
        return shown
      }
      const why = inWords(shown)
      const reason = why === undefined || why === UNKNOWN || why === MESSAGES.nothing ? '' : `。${why}`
      const words = `${emptyWords(to.platform, charged, record.cost)}${again ? reason.replaceAll(/[重再]试/g, '取回结果') : reason}`
      if (again || !charged) {
        now({ status: again ? 'lost' : 'unknown' })
        return new RunFailure(words, { ...(charged ? { code: 'unfetched' } : {}), detail, request: id })
      }
      if (calledOff() || record.late) this.expire(record)
      else release()
      return new RunFailure(words, { code: 'expired', detail })
    }
    if (known) {
      const { gone: _, empty: __, ...rest } = known
      record = { ...rest, to: { ...known.to, ...to } }
      now({ status: calledOff() ? 'cancelling' : 'sent' })
    }
    signal.addEventListener('abort', cancelling, { once: true })
    return {
      id,
      ...(known?.state === undefined ? {} : { state: known.state }),
      sending: async (cost) => {
        // A plugin that would order the job again where it was to collect it.
        if (known) throw new KernelError('refused', '平台已不支持恢复此任务。请先到平台查看原任务，避免重复计费。')
        if (this.#held) throw new Unwatched()
        signal.throwIfAborted()
        record = start(cost)
        try {
          await this.#kept.keepPaid(record)
        } catch (error) {
          this.#error(error)
          release()
          throw new KernelError('unavailable', '任务记录无法保存，请求没有发出：检查磁盘空间后重试')
        }
        this.#changed()
        if (!signal.aborted && !this.#held) return priced()
        release()
        throw signal.aborted ? (signal.reason as Error) : new Unwatched()
      },
      submitted: async (state) => {
        // A plugin made before `sending` was says only now that it sent something.
        record ??= start()
        now({ status: calledOff() ? 'cancelling' : 'sent', state })
        priced()
        await this.#kept.saved()
      },
      ended: release,
      priced,
      finished: async (made) => {
        if (!made.cost) await pricing
        return made.cost || !record?.cost ? made : { ...made, cost: record.cost }
      },
      stored: (late = calledOff()) => {
        over()
        if (!record || !late) return record?.id
        const { state: _, request: __, of: ___, ...rest } = record
        record = { ...rest, status: 'completed' }
        now({})
        return undefined
      },
      bought: (made, late) => {
        over()
        now({ status: 'made', made, ...(late ? { late } : {}) })
      },
      owed: ({ cost }) => {
        if (!record) return { cost: cost ? [cost] : [], entry: id }
        const owed = owing(record, cost)
        now({ charged: true, ...(owed.cost.length && cost ? { cost } : {}) })
        return owed
      },
      unstored,
      failed: (shown, error) => {
        // As `unstored` answered it, for an edit step, whose requests are stored while its engine is still called.
        if (error instanceof RunFailure) return error
        over()
        // A job is looked at again once the project is opened again; what came with the answer to its request is known only here.
        if (error instanceof PluginError && error.outcome.empty && !(this.#held && record?.state !== undefined))
          return emptied(shown, error)
        // Not over, but no longer watched: it goes on once the project is opened again.
        if (!record || this.#held || signal.reason instanceof Unwatched) return shown
        if (error instanceof PluginError && error.code === 'expired') {
          // Its run says so on the card, and one the person had called off says nothing any more.
          if (calledOff() || record.late) this.expire(record)
          else {
            this.#charge(record)
            release()
          }
          return new RunFailure(worded(shown).message, { code: error.code, detail: error.detail })
        }
        const made = paidFor(error)
        if (made) record = this.#charge(record, error instanceof PluginError ? error.outcome.cost : undefined)
        if (calledOff()) {
          now({ status: 'stopped' })
          return shown
        }
        if (made) {
          now({})
          return unstored(error)
        }
        if (error instanceof PluginError && error.code === 'missing') {
          // Kept with its job, which the platform can be asked about once more, where it said what that is.
          now({ status: 'unknown' })
          const why = record.state === undefined ? '没有给出任务编号' : '已找不到这个任务'
          return new RunFailure(`「${to.platform}」${why}，可能已经计费`, { detail: error.detail, request: id })
        }
        if (record.state !== undefined) return this.#lost(record, to, shown, error)
        now({ status: 'unknown' })
        return new RunFailure(unsure(to), { detail: worded(because(unsure(to), error)).detail, request: id })
      },
    }
  }

  /** The run of `record` ended on `error` without its platform's final answer; what it shows says so. */
  #lost(record: PaidRequest, { platform }: Platform, shown: unknown, error: unknown): RunFailure {
    // One that is starting again went as well: its job goes on once it is there.
    const gone = error instanceof PluginGone || error instanceof Starting
    this.keep({ ...record, status: 'lost', at: Date.now(), ...(gone ? { gone } : {}) })
    const message = error instanceof Error ? error.message : String(error)
    const said = inWords(shown)
    // The job may be made and paid for, so nothing here says 重试, which would order it again: the words name what the
    // button of its card does instead (`waitLabel`).
    const why = gone
      ? // Which one is not said: it may be that of the edit step that asked for the job.
        `插件已停止，「${platform}」的任务可能已经完成并计费`
      : unreachable(message) && !record.charged
        ? `与「${platform}」的连接中断，任务可能已经完成并计费`
        : said === undefined || said === UNKNOWN
          ? `无法确认「${platform}」的任务状态，任务可能已经完成并计费`
          : said.replaceAll(/[重再]试/g, record.charged ? '取回结果' : '重新连接')
    return new RunFailure(why, {
      code: error instanceof PluginError ? error.code : undefined,
      detail: worded(because(why, error)).detail,
      request: record.id,
    })
  }
}

/** What is said of a request whose answer never came. */
const unsure = (to: Pick<Platform, 'platform'> | undefined): string =>
  `不确定${to ? `「${to.platform}」` : '平台'}是否收到了这次请求，可能会计费`

/**
 * What tells a request of an edit step from the step's others, and finds it again when the step runs again: all it asks
 * for but the seed, which may be drawn anew each time, with its files by what is in them, as their folder is not the same.
 */
export async function requestKey(request: GenerateRequest): Promise<string> {
  const files = new Map(
    await Promise.all(
      inputsOf(request).map(
        async (file) =>
          [
            file,
            createHash('sha256')
              .update(await readFile(file))
              .digest('hex'),
          ] as const,
      ),
    ),
  )
  const { dir: _, preview: __, seed: ___, ...asked } = mapInputs(request, (file) => files.get(file) ?? file)
  return createHash('sha256').update(JSON.stringify(asked)).digest('hex')
}
