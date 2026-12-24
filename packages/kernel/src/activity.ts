import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { feedbackProject, sendCount, type CountRevisions } from './feedbackHttp'
import { writeAtomic } from './project'
import { KernelError } from './shared/rpc'

export interface ActivityOptions extends CountRevisions {
  launch: boolean
}
const choices = z.object({
  project: z.string().optional(),
  usageRevision: z.int().positive().optional(),
  funnelRevision: z.int().positive().optional(),
  usage: z.boolean().nullable(),
  funnel: z.boolean().nullable(),
})
type Choices = Pick<z.infer<typeof choices>, 'usage' | 'funnel'>
type Outcome = 'ok' | 'failed' | 'cancelled'
type Metric = 'launch' | 'export_ok' | 'export_failed' | 'generate_ok' | 'generate_failed' | 'generate_cancelled'
const today = () => Math.floor(Date.now() / 86400000)

/** Only a step number leaves the machine. A project and its matching assets stay in memory until export or expiry. */
type Flow = { assets: string[]; day: number; accepted: number }

export class Activity {
  readonly #file: string
  readonly #revisions: CountRevisions
  #choices: Choices
  #usage = new AbortController()
  #funnel = new AbortController()
  #results = new WeakMap<object, Flow[]>()
  #pending = Promise.resolve()
  #queued = 0
  #saving = false

  static async open(dir: string, version: string, options?: ActivityOptions) {
    if (!options || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version)) return
    const { usageRevision, funnelRevision } = options
    if (![usageRevision, funnelRevision].every((n) => Number.isSafeInteger(n) && n > 0)) return
    const file = join(dir, 'activity.json')
    const saved: Choices = { usage: null, funnel: null }
    try {
      const previous = choices.parse(JSON.parse(await readFile(file, 'utf8')))
      if (previous.project === feedbackProject.uuid) {
        if (previous.usageRevision === usageRevision) saved.usage = previous.usage
        if (previous.funnelRevision === funnelRevision) saved.funnel = previous.funnel
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[activity] cannot read participation choices')
        return
      }
    }
    const service = new Activity(file, { usageRevision, funnelRevision }, saved)
    if (saved.usage && options.launch) service.#count(service.#usage.signal, 'launch')
    return service
  }

  private constructor(file: string, revisions: CountRevisions, saved: Choices) {
    this.#file = file
    this.#revisions = revisions
    this.#choices = saved
  }

  get choices() {
    return { ...this.#choices }
  }

  async choose(patch: { usage?: boolean; funnel?: boolean }) {
    if (this.#saving) throw new KernelError('conflict', '正在保存统计设置，请稍后重试。')
    this.#saving = true
    if (patch.usage === false) {
      this.#choices.usage = false
      this.#usage.abort()
      this.#usage = new AbortController()
    }
    if (patch.funnel === false) {
      this.#choices.funnel = false
      this.#funnel.abort()
      this.#funnel = new AbortController()
      this.#results = new WeakMap()
    }
    try {
      const next = { ...this.#choices, ...patch }
      await writeAtomic(this.#file, JSON.stringify({ project: feedbackProject.uuid, ...this.#revisions, ...next }), 0o600)
      this.#choices = next
    } catch {
      throw new KernelError('unavailable', '无法保存统计设置，请检查本机存储空间。')
    } finally {
      this.#saving = false
    }
  }

  close() {
    this.#usage.abort()
    this.#funnel.abort()
    this.#results = new WeakMap()
  }

  generation(project: object) {
    const usage = this.#choices.usage ? this.#usage.signal : undefined
    const funnel = this.#choices.funnel ? this.#funnel.signal : undefined
    if (!usage && !funnel) return
    const flow: Flow = { assets: [], day: today(), accepted: 0 }
    if (funnel) this.#count(undefined, undefined, funnel, flow, 1)
    return (outcome: Outcome, assets: string[] = []) => {
      const metric: Metric = `generate_${outcome}`
      if (outcome === 'ok' && funnel && !funnel.aborted && flow.day === today()) {
        flow.assets = assets
        const recent = (this.#results.get(project) ?? []).filter((r) => r.day === flow.day).slice(-63)
        this.#results.set(project, [...recent, flow])
        this.#count(usage, metric, funnel, flow, 2)
      } else this.#count(usage, metric)
    }
  }

  exporting(project: object) {
    const usage = this.#choices.usage ? this.#usage.signal : undefined
    const funnel = this.#choices.funnel ? this.#funnel.signal : undefined
    if (!usage && !funnel) return
    const candidates = this.#results.get(project) ?? []
    return (assets?: string[]) => {
      const current = this.#results.get(project) ?? []
      const flow = assets && candidates.findLast((r) => current.includes(r) && r.assets.some((asset) => assets.includes(asset)))
      if (flow)
        this.#results.set(
          project,
          current.filter((r) => r !== flow),
        )
      this.#count(usage, assets ? 'export_ok' : 'export_failed', funnel, flow, 3)
    }
  }

  flush() {
    return this.#pending
  }

  #count(usage?: AbortSignal, metric?: Metric, funnel?: AbortSignal, flow?: Flow, step?: number) {
    if (this.#queued >= 32) return
    this.#queued++
    this.#pending = this.#pending
      .then(async () => {
        const signals: AbortSignal[] = []
        const body: { usage?: Metric; step?: number } = {}
        if (metric && usage && !usage.aborted) {
          body.usage = metric
          signals.push(usage)
        }
        if (flow && funnel && !funnel.aborted && flow.day === today() && step === flow.accepted + 1) {
          body.step = step
          signals.push(funnel)
        }
        if (!signals.length) return
        const signal = AbortSignal.any([...signals, AbortSignal.timeout(5000)])
        const accepted = await sendCount(feedbackProject, this.#revisions, JSON.stringify(body), signal)
        if (accepted && flow && body.step) flow.accepted = body.step
      })
      .catch(() => {
        // An optional counter must never block generation or generate a diagnostic about itself.
        if (!usage?.aborted && !funnel?.aborted) console.warn('[activity] count not confirmed')
      })
      .finally(() => this.#queued--)
  }
}
