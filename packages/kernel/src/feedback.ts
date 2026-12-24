/** Account-owned report previews and receipts. Neither the project nor the renderer stores a tracking token. */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { totalmem } from 'node:os'
import { z } from 'zod'
import { accountOf } from './auth'
import { Activity, type ActivityOptions } from './activity'
import { Diagnostics, summary, type Surface } from './diagnostics'
import { feedbackProject, readFeedback, submitFeedback, type FeedbackProject } from './feedbackHttp'
import type { SupervisedProcess } from './processes'
import { machineVault, type SecretStore, type Secrets } from './secrets'
import type { FeedbackCommand, FeedbackReceipt, FeedbackView } from './shared/calls/feedback'
import { KernelError, type CallContext } from './shared/rpc'

const crashSchema = z.object({ kind: z.enum(['kernel_gone', 'renderer_gone', 'main_gone']) })
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const receiptSchema = z.object({
  id: z.uuidv7(),
  token: z.string().regex(/^[0-9a-f]{64}$/),
  at: z.int(),
  status: z.enum(['open', 'triaged', 'in_progress', 'resolved', 'ignored']),
  reply: z.string(),
})
type PrivateReceipt = z.infer<typeof receiptSchema>
type Draft = { draft: string; json: string; token: string; crash: boolean; sending?: Promise<void> }
type Permission = Extract<FeedbackCommand, { action: 'consent' }>
type Profile = {
  choice?: Permission
  enabled: boolean | null
  crash: boolean | null
  receipts: PrivateReceipt[]
  draft?: Draft
  diagnostics?: Diagnostics
}
const denied = () => new KernelError('forbidden', '无法访问这条反馈。')
const unavailable = () => new KernelError('unavailable', '无法读取反馈设置，请重启 PiCreation 后重试或通过 GitHub 反馈。')

/** Reject suspicious free text before preview. Silently editing a person's words would change their report. */
function checkMessage(text: string) {
  if (!text.trim()) throw new KernelError('invalid', '请填写反馈内容。')
  if (Buffer.byteLength(text) > 8192) throw new KernelError('invalid', '反馈内容超过 8192 字节，请精简后再试。')
  const credentials =
    /\b(?:bearer|basic)\s+|(?:authorization|cookie|token|api[_ -]?key|password|secret|prompt|密码|密钥|提示词)["']?\s*[:=：]|\b(?:sk[-_]|pk_|ghp_|github_pat_|hf_|pc_ext_|pc_[a-f0-9]{16}_)\S+/iu
  const address =
    /(?:https?|file):\/\/|data:image\/|[a-z]:[\\/]|\\\\|\/(?:home|Users|private|root|tmp|var|mnt|etc|opt|workspace)\/|(?:^|[\s"'：=(])(?:~|\.{1,2})?\/[\p{L}\d_.-]+\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}/iu
  if (credentials.test(text) || address.test(text) || /(?![\n\t])[\p{Cc}\p{Cf}]/u.test(text))
    throw new KernelError('invalid', '请移除密钥、链接、文件路径或其他敏感内容后再预览。')
}

function systemInfo(source: Surface) {
  // A web page's server may be on a completely different machine.
  if (source !== 'desktop') return { runtime: source }
  const gb = totalmem() / 2 ** 30
  return { os: process.platform, arch: process.arch, ram_band: gb < 8 ? 'under-8gb' : gb < 16 ? '8-15gb' : gb < 32 ? '16-31gb' : '32gb+' }
}

export class Feedback {
  readonly #version: string
  readonly #config: FeedbackProject | undefined
  readonly #vault: SecretStore
  readonly #crashFile: string
  readonly #profiles = new Map<string, Profile>()
  readonly #refreshing = new Map<PrivateReceipt, Promise<void>>()
  readonly #closed = new AbortController()
  #kernel: Diagnostics | undefined
  #activity: Activity | undefined
  #kernelChoice: Permission | undefined
  #saved: Secrets = {}
  #saving = Promise.resolve()
  private constructor(dir: string, version: string, config?: FeedbackProject) {
    this.#version = /^[a-zA-Z0-9_.+-]{1,64}$/.test(version) ? version : 'unknown'
    this.#config = config
    this.#vault = machineVault(join(dir, 'feedback.bin'))
    this.#crashFile = join(dir, 'last_crash.json')
  }
  static async open(dir: string, version: string, activity?: ActivityOptions): Promise<Feedback> {
    const service = new Feedback(dir, version, feedbackProject)
    try {
      service.#saved = await service.#vault.load()
      if (service.#saved['kernel']?.['enabled'] === 'yes') service.#kernel = new Diagnostics(feedbackProject, 'kernel', service.#version)
    } catch {
      // A lost vault must not turn permissions back on or prevent the application from starting.
      console.warn('[feedback] cannot open local feedback preferences')
      return new Feedback(dir, version)
    }
    service.#activity = await Activity.open(dir, version, activity)
    return service
  }
  get activity() {
    return this.#activity
  }
  close() {
    this.#activity?.close()
    this.#closed.abort()
    this.#kernel?.stop()
    for (const profile of this.#profiles.values()) profile.diagnostics?.stop()
    this.#profiles.clear()
  }
  /** Bind a kernel operation to its current grant before starting any asynchronous work. */
  kernel() {
    return this.#kernel
  }
  onFailure(kind: 'model_import_failed' | 'install_failed' | 'download_failed') {
    const grant = this.#kernel
    return grant ? () => grant.record(kind) : undefined
  }
  watchRuntime(program: SupervisedProcess) {
    let grant: Diagnostics | undefined
    let ready = false
    program.onState((state, error) => {
      if (state === 'starting') {
        grant = this.#kernel
        ready = false
      } else if (state === 'ready') ready = true
      else if (error) {
        // A requested stop enters idle. The end of backoff carries no new error.
        if (state !== 'idle') grant?.record(ready ? 'runtime_exited' : 'runtime_start_failed')
        grant = undefined
      }
    })
  }
  exportOperation<A extends unknown[], R>(work: (...args: A) => R) {
    return async (...args: A): Promise<Awaited<R>> => {
      const grant = this.#kernel
      try {
        return await work(...args)
      } catch (error) {
        const refusal = error instanceof KernelError && error.code !== 'internal' && error.code !== 'unavailable'
        if (!refusal && !(error instanceof Error && error.name === 'AbortError')) grant?.record('export_failed')
        throw error
      }
    }
  }
  desktop(command: FeedbackCommand) {
    return this.#process('desktop', 'desktop', true, command)
  }
  async handle(command: FeedbackCommand, { principal, remote }: CallContext) {
    if (!principal || principal.kind === 'agent') throw denied()
    const extension = principal.scopes.includes('sites')
    const source = extension ? 'extension' : 'web'
    const identity = digest(JSON.stringify([source, accountOf(principal), principal.device?.id ?? principal.id]))
    const mayManage = !extension && !remote && principal.kind === 'owner' && principal.scopes.includes('admin')
    return this.#process(source, identity, mayManage, command)
  }

  #profile(key: string, source: Surface, config: FeedbackProject): Profile {
    const cached = this.#profiles.get(key)
    if (cached) return cached
    const entry = this.#saved[key]
    const enabled = entry?.['enabled'] === undefined ? null : entry['enabled'] === 'yes'
    const profile: Profile = {
      enabled,
      crash: entry?.['crash'] === undefined ? null : entry['crash'] === 'yes',
      receipts: z.array(receiptSchema).parse(JSON.parse(entry?.['receipts'] ?? '[]')),
      ...(enabled ? { diagnostics: new Diagnostics(config, source, this.#version) } : {}),
    }
    this.#profiles.set(key, profile)
    return profile
  }

  async #save(key: string, p: Profile, choice?: Permission) {
    // Merge at write time: a receipt may arrive while another account is changing its consent.
    const next = this.#saving.then(async () => {
      const enabled = choice?.enabled ?? p.enabled
      const crash = choice?.crash ?? p.crash
      const data = {
        ...this.#saved,
        ...(choice?.kernel === undefined ? {} : { kernel: { enabled: choice.kernel ? 'yes' : 'no' } }),
        [key]: {
          ...(enabled === null ? {} : { enabled: enabled ? 'yes' : 'no' }),
          ...(crash === null ? {} : { crash: crash ? 'yes' : 'no' }),
          receipts: JSON.stringify(p.receipts),
        },
      }
      await this.#vault.save(data)
      this.#saved = data
    })
    this.#saving = next.catch(() => undefined)
    try {
      await next
    } catch {
      throw new KernelError('unavailable', '无法保存反馈设置或回执，请检查本机存储空间。')
    }
  }

  async #choose(key: string, p: Profile, source: Surface, config: FeedbackProject, choice: Permission) {
    // A refusal takes effect immediately. A grant only takes effect after it is durable and still current.
    p.choice = choice
    if (choice.kernel !== undefined) this.#kernelChoice = choice
    if (!choice.enabled) {
      p.diagnostics?.stop()
      delete p.diagnostics
      p.enabled = false
      delete p.draft
    }
    if (choice.kernel === false) {
      this.#kernel?.stop()
      this.#kernel = undefined
    }
    if (choice.crash === false) {
      p.crash = false
      if (p.draft?.crash) delete p.draft
    }
    await this.#save(key, p, choice)
    if (this.#closed.signal.aborted) return
    if (this.#kernelChoice === choice && choice.kernel) this.#kernel ??= new Diagnostics(config, 'kernel', this.#version)
    if (p.choice !== choice) return
    if (choice.enabled) {
      p.diagnostics ??= new Diagnostics(config, source, this.#version)
      p.enabled = true
    }
    if (choice.crash !== undefined) {
      p.crash = choice.crash
      if (!choice.crash) await rm(this.#crashFile, { force: true })
    }
  }

  async #crash() {
    try {
      const file = await stat(this.#crashFile)
      if (!file.isFile() || file.size > 256) return
      return crashSchema.safeParse(JSON.parse(await readFile(this.#crashFile, 'utf8'))).data
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[feedback] cannot read recovery marker')
      return
    }
  }

  async #process(source: Surface, key: string, mayManage: boolean, command: FeedbackCommand): Promise<FeedbackView> {
    const config = this.#config
    if (!config || this.#closed.signal.aborted) {
      if (command.action !== 'info') throw unavailable()
      return { configured: false, enabled: null, receipts: [] }
    }
    const p = this.#profile(key, source, config)
    const desktop = source === 'desktop'
    let preview: FeedbackView['preview']
    switch (command.action) {
      case 'info':
        break
      case 'activity':
        if (!desktop || !this.#activity) throw denied()
        await this.#activity.choose(command.choices)
        break
      case 'consent': {
        if ((command.kernel !== undefined && !mayManage) || (command.crash !== undefined && !desktop)) throw denied()
        await this.#choose(key, p, source, config, command)
        break
      }
      case 'failure': {
        if (
          p.diagnostics?.lease === command.lease &&
          (source === 'extension') === (command.kind === 'extension_failed' || command.kind === 'extension_queue_failed')
        )
          p.diagnostics.record(command.kind, command.duration)
        return { configured: true, enabled: p.enabled, receipts: [] }
      }
      case 'preview':
      case 'previewCrash': {
        if (p.draft?.sending) throw new KernelError('conflict', '正在发送上一条反馈。')
        delete p.draft
        const crash = command.action === 'previewCrash'
        const recovery = crash && desktop && p.crash ? await this.#crash() : undefined
        if (crash && (!p.crash || !recovery)) throw denied()
        if (!crash) checkMessage(command.message)
        const token = randomBytes(32).toString('hex')
        const evidence = crash ? undefined : p.diagnostics?.evidence(command.logs, command.incident)
        const extra = { ...(!crash && command.system ? { system: systemInfo(source) } : {}), incident: evidence?.incident }
        const json = JSON.stringify({
          event_id: randomUUID(),
          tracking_hash: digest(token),
          ...(crash
            ? { type: 'crash', error: { ...summary(recovery!.kind), is_crash_recovery: true } }
            : { type: command.type, message: command.message }),
          context: { platform: source, app_version: this.#version, ...(extra.system || extra.incident ? { extra } : {}) },
          logs_tail: evidence?.logs_tail,
        })
        preview = { json, draft: randomUUID() }
        p.draft = { ...preview, token, crash }
        break
      }
      case 'discardCrash':
        if (!desktop) throw denied()
        if (p.draft?.crash) delete p.draft
        await rm(this.#crashFile, { force: true })
        break
      case 'discard':
        if (p.draft?.draft === command.draft) delete p.draft
        break
      case 'send': {
        const draft = p.draft
        if (!draft || draft.draft !== command.draft) throw new KernelError('invalid', '反馈已修改或预览已失效，请重新预览。')
        draft.sending ??= this.#deliver(config, key, p, draft).finally(() => delete draft.sending)
        await draft.sending
        break
      }
      case 'refresh': {
        const receipt = p.receipts.find((r) => r.id === command.id)
        if (!receipt) throw denied()
        // Overlapping refreshes must not let a slow response overwrite a newer reply.
        const refresh =
          this.#refreshing.get(receipt) ??
          readFeedback(config, receipt.id, receipt.token, this.#closed.signal)
            .then((result) => {
              Object.assign(receipt, result)
              return this.#save(key, p)
            })
            .finally(() => this.#refreshing.delete(receipt))
        this.#refreshing.set(receipt, refresh)
        await refresh
      }
    }
    return {
      configured: true,
      enabled: p.enabled,
      lease: p.diagnostics?.lease,
      ...(mayManage ? { kernel: this.#saved['kernel'] ? !!this.#kernel : null } : {}),
      ...(desktop ? { crash: p.crash, recovery: !!(p.crash && (await this.#crash())) } : {}),
      ...(desktop && this.#activity ? { activity: this.#activity.choices } : {}),
      ...(preview ? { preview } : {}),
      receipts: p.receipts.map(({ id, at, status, reply }): FeedbackReceipt => ({ id, at, status, reply })),
    }
  }

  async #deliver(config: FeedbackProject, key: string, p: Profile, draft: Draft) {
    const id = await submitFeedback(config, draft.json, this.#closed.signal)
    if (p.draft === draft) delete p.draft
    p.receipts = [
      { id, token: draft.token, at: Date.now(), status: 'open' as const, reply: '' },
      ...p.receipts.filter((r) => r.id !== id),
    ].slice(0, 50)
    try {
      if (draft.crash) await rm(this.#crashFile, { force: true })
      await this.#save(key, p)
    } catch {
      throw new KernelError('unavailable', '反馈已提交，但本机未能保存回执或清理恢复记录。请检查存储空间，无需重新提交。')
    }
  }
}
