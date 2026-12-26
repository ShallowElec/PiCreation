import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { RunProgress } from '../backend'
import { pluginEnvironment } from '../processes'
import {
  COLAB_GPUS,
  type ColabAccount,
  type ColabGpu,
  type ColabHeld,
  type ColabPending,
  type ColabSession,
  type ColabVm,
} from '../shared/calls/colab'
import { inWords, worded } from '../shared/reason'
import { COLAB_GPU_MISMATCH, colabSd15Recipe, colabSd15Task } from './recipe'

const VERSION = '0.8.1'
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const RUN_TIMEOUT_MS = colabSd15Recipe.deadlineMs
/** Time for `new` to give up by itself, as it does two minutes into a request: cut off, it can leave a GPU it has no name for. */
const ALLOCATE_TIMEOUT_MS = 5 * 60_000
/** How long after `new` ended Colab can still give the GPU it asked for: the two minutes that the CLI waits for an answer. */
const ARRIVAL_MS = 2 * 60_000
/** How often Colab is asked whether such a GPU came. */
const ASK_AGAIN_MS = 30_000
const OUTPUT_LIMIT = 64 * 1024

/** How far a job got; one whose GPU was given back has no record. */
export type ColabPhase = 'allocating' | 'allocated' | 'uploading' | 'running' | 'downloading'

const PHASES = new Set<ColabPhase>(['allocating', 'allocated', 'uploading', 'running', 'downloading'])

export interface ColabRecord {
  version: 1
  id: string
  session: string
  /** Tells the Google account the job runs under from another without its address. */
  account: string
  phase: ColabPhase
  createdAt: string
  updatedAt: string
  /** Why the last try to give its GPU back could not tell whether it was. */
  releaseError?: string
}

export interface ColabCommandResult {
  code: number
  stdout: string
  stderr: string
}

export interface ColabCommand {
  run(command: string, args: readonly string[], options: { signal?: AbortSignal; timeoutMs: number }): Promise<ColabCommandResult>
}

export interface ColabAvailability {
  available: boolean
  version?: string
  /** The CLI has no non-interactive auth probe. This check never starts OAuth. */
  authorization: 'unknown'
  reason?: string
  /** What the system said of it, for 「详情」. */
  detail?: string | undefined
}

/** What came of giving a job's GPU back, and if that is not known, why. */
export type ColabRelease = { phase: 'released' } | { phase: 'release-unconfirmed'; releaseError: string }

export interface ColabTask {
  prompt: string
  seed: number
}

interface Acquisition {
  gpu: ColabGpu
  account?: string
  check?: () => void
}

interface Execution extends Acquisition {
  vm?: ColabVm
  allocated?: () => void
}

/** What a failed command's output says. Only a refusal with a confirmed empty list is `full`. */
export type ColabFailure = 'login' | 'offline' | 'busy' | 'full' | 'quota' | 'terms' | 'hardware' | 'failed'
export type ColabFailureStage = 'check' | 'create' | 'upload' | 'run' | 'download'

/** A command that failed. What it wrote can carry traces of the sign-in, so it is not in here: an error may be logged whole. */
export class ColabCommandError extends Error {
  readonly failure: ColabFailure
  readonly stage: ColabFailureStage

  constructor(failure: ColabFailure, stage: ColabFailureStage) {
    const failed = {
      check: '无法检查 Google Colab CLI',
      create: '创建 Google Colab 任务失败',
      upload: '上传任务文件失败',
      run: 'Google Colab 运行失败',
      download: '下载生成结果失败',
    }[stage]
    const message = {
      login: '请在「引擎与平台」登录 Google，或在终端运行 colab sessions',
      offline: '无法连接 Google Colab，请检查网络',
      busy: '请先关闭 Colab 中的其他会话',
      full: 'Colab 暂时没有可用的 GPU，请稍后重试',
      quota: 'Google Colab 当前额度不足',
      hardware: COLAB_GPU_MISMATCH,
      // The CLI cannot tell the two apart, and names both.
      terms: '请先在浏览器中打开 Colab 并接受条款；如已接受，请稍后重试',
      failed,
    }[failure]
    super(message)
    this.name = 'ColabCommandError'
    this.failure = failure
    this.stage = stage
  }
}

/**
 * How 0.8.1 words the failures the person can do something about. A few words of these would not do: its tracebacks show
 * the code that asked, which is full of `auth` whatever went wrong. It asks for a new sign-in also where it could not
 * reach Google to renew the one there is, so `offline` goes first.
 */
const WORDS: [ColabFailure, RegExp][] = [
  ['offline', /HTTPSConnectionPool\(|'Connection aborted\.'|^\[colab\] whoami: tokeninfo request failed: /m],
  ['login', /To authorize colab-cli, visit this URL|^ColabRequestError: [\s\S]*:\s+(?:Unauthorized|Forbidden)\b|\('invalid_grant: /m],
  ['quota', /^\[colab\] Backend rejected accelerator /m],
  ['terms', /^\[colab\] Backend returned HTTP \d+ while allocating .*\bTerms of Service\b/m],
]
/**
 * A `new` that fails so took no GPU: the CLI asked Colab for none yet, or Colab refused to give one. Not `terms`, as the
 * gateway error it stands for can hide the answer that gave one.
 */
const REFUSED = new Set<ColabFailure>(['login', 'busy', 'full', 'quota'])
const CAPACITY_REFUSAL =
  '[colab] Allocation refused (precondition failed). This can mean too many active sessions, or a temporary usage or capacity ' +
  'limit for the requested runtime. Run `colab stop` to free up a session, wait and retry, or try a different accelerator.'
const failedAs = (failure: ColabFailure, error: unknown) => error instanceof ColabCommandError && error.failure === failure
/** What to say of a GPU that may still be there: what kept that from being told, if the person can change it, and where to look. */
const unclear = (error?: unknown) => {
  const known = failedAs('failed', error) ? undefined : inWords(error)
  return `${known ? `${known}。` : ''}无法确认是否已释放，请在 Colab 的「管理会话」中查看`
}

export interface ColabCliOptions {
  /** Private local storage. It holds the CLI's per-job session token while release is still pending. */
  dataDir: string
  command?: string
  runner?: ColabCommand
  now?: () => Date
  id?: () => string
  /** Told of each command that failed, and of what failed without ending a job, such as a file left behind. */
  log?: (message: string) => void
  /** Called after what `held` or `pending` answers changed. */
  changed?: () => void
}

interface Reservation {
  cancel: AbortController
  ready?: { record: ColabRecord; session: ColabSession }
}

interface Held {
  gpu: ColabHeld
  reservation?: Reservation
  /** A planned task or reservation can outlive the account the person confirmed. */
  accountBound: boolean
  /** What came of giving it back, once that is known. */
  released: PromiseWithResolvers<ColabRelease>
  /** Resolved then, or already once it takes minutes to know (`confirming`). */
  settled: PromiseWithResolvers<void>
}

/** What `work` comes to, or why `signal` aborted once it does; `work` goes on all the same. */
function orAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

const accountHash = (id: string, email: string) => createHash('sha256').update(`${id} ${email}`).digest('hex')
const sessionLine =
  /^\[([^\]]+)\] (\S+) \| Hardware: (\w+) \| Shape: (?:Standard|High-RAM) \| Variant: (GPU|TPU|DEFAULT)(?: \| Status: (IDLE|BUSY(?: \(.+\))?))?$/
const notice = /^\[colab\] (?:A new version of Colab CLI is available: .+|Pruned \d+ stale local session\(s\)\.)$/
const keyringWarning = /^Warning: Keyring .+ is locked; waiting on unlock prompt for \d+s .+$/
const changedSession = () => new Error('Colab 虚拟机已更改或不可用，请刷新后重新选择')
const validId = (id: string) => /^[A-Za-z0-9_-]{1,64}$/.test(id)
/** What the name of job `id`'s session starts with; the rest is random. */
const sessionPrefix = (id: string) => `picreation-${id.slice(0, 32)}-`
const isRecipePng = (bytes: Uint8Array, limit: number) =>
  bytes.length >= 24 &&
  bytes.length <= limit &&
  PNG.every((byte, index) => bytes[index] === byte) &&
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(16) === colabSd15Recipe.width &&
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(20) === colabSd15Recipe.height

/** A local adapter for the official CLI. It never picks a default session or starts an OAuth flow. */
export class ColabCli {
  readonly #dir: string
  readonly #command: string
  readonly #runner: ColabCommand
  readonly #now: () => Date
  readonly #id: () => string
  readonly #log: (message: string) => void
  readonly #changed: () => void
  /** The GPUs jobs of this process hold, by job. */
  readonly #held = new Map<string, Held>()
  /** Jobs whose GPU was given back, for a record that could not be removed. */
  readonly #released = new Set<string>()
  /** Why it is not known of these jobs whether their GPU was given back, for a record that cannot say it. */
  readonly #unclear = new Map<string, string>()

  constructor({
    dataDir,
    command = 'colab',
    runner = processCommand,
    now = () => new Date(),
    id = randomUUID,
    log = (message) => console.warn(message),
    changed = () => undefined,
  }: ColabCliOptions) {
    this.#dir = dataDir
    this.#command = command
    this.#runner = runner
    this.#now = now
    this.#id = id
    this.#log = log
    this.#changed = changed
  }

  /** Checks only the binary version. Authentication stays unknown until a confirmed job uses the user's existing CLI login. */
  async add(signal?: AbortSignal): Promise<ColabAvailability> {
    let checked: ColabCommandResult
    try {
      checked = await this.#run(['version'], 15_000, signal)
    } catch (error) {
      signal?.throwIfAborted()
      const { message, detail } = worded(error)
      return { available: false, authorization: 'unknown', reason: message, detail }
    }
    const version = /^Version:\s*(\S+)$/m.exec(checked.stdout)?.[1]
    if (!version) return { available: false, authorization: 'unknown', reason: '无法读取 Google Colab CLI 版本' }
    if (version !== VERSION) return { available: false, version, authorization: 'unknown', reason: `需要 Google Colab CLI ${VERSION}` }
    return { available: true, version, authorization: 'unknown' }
  }

  async #ready(signal?: AbortSignal): Promise<void> {
    const availability = await this.add(signal)
    if (!availability.available) throw new Error(availability.reason ?? 'Google Colab CLI 不可用')
  }

  /** Only the owner sees the address. The CLI's other token details never leave this adapter. */
  async account(signal?: AbortSignal): Promise<string> {
    const { stdout } = await this.#call(undefined, ['whoami'], signal)
    const addresses = [...stdout.matchAll(/^Email:[ \t]+([\w.+%-]+@[\w.-]+\.[\w-]+)$/gm)]
    if (addresses.length !== 1) throw new ColabCommandError('failed', 'check')
    return addresses[0]![1]!
  }

  async #expectedAccount(expected?: string, signal?: AbortSignal): Promise<string> {
    const address = await this.account(signal)
    if (expected !== undefined && expected !== address) throw new Error('请登录开始任务时使用的 Google 账号')
    return address
  }

  /** `status` lists only the local CLI's named sessions. `usage` is optional on some accounts. */
  async inspect(signal?: AbortSignal): Promise<ColabAccount> {
    await this.#ready(signal)
    const email = await this.account(signal)
    const sessions = await this.#named(email, undefined, signal)
    const usage = await this.#call(undefined, ['usage'], signal).catch(() => {
      signal?.throwIfAborted()
      return undefined
    })
    await this.#expectedAccount(email, signal)
    const units = /^Current balance: (-?\d+\.\d+) compute units\r?\nUsage rate: (\d+\.\d+)\/hr$/m.exec(usage?.stdout ?? '')
    const balance = Number(units?.[1])
    const rate = Number(units?.[2])
    if (!Number.isFinite(balance) || !Number.isFinite(rate)) return { email, sessions, warning: '暂时无法获取 Colab 额度和用量' }
    return { email, sessions, balance, rate }
  }

  /** Reads PiCreation's record only. It deliberately does not contact Colab or trigger OAuth. */
  async status(id: string): Promise<ColabRecord | null> {
    this.#assertId(id)
    try {
      const value: unknown = JSON.parse(await readFile(this.#recordPath(id), 'utf8'))
      if (!isRecord(value) || value.id !== id) throw new Error('Google Colab 任务记录损坏')
      return value
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  /** The GPUs jobs of this process hold now, those being given back among them. */
  held(): ColabHeld[] {
    return [...this.#held.values()].map(({ gpu }) => gpu)
  }

  /** Settles once it is known of each GPU held now what came of giving it back, or that it takes minutes to know. */
  async settled(): Promise<void> {
    await Promise.all([...this.#held.values()].map(({ settled }) => settled.promise))
  }

  /**
   * The jobs that ended without their GPU being seen to be given back, those of an earlier process among them. The name
   * of a record's file says enough, so a damaged one is listed like the others.
   */
  async pending(): Promise<ColabPending[]> {
    const files = await readdir(join(this.#dir, 'records')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      this.#log(`Google Colab: could not list the records of jobs: ${error.message}`)
      throw new Error('无法读取任务记录，请检查应用数据文件夹的权限', { cause: error })
    })
    const ids = files
      .filter((file) => file.endsWith('.json'))
      .map((file) => file.slice(0, -'.json'.length))
      .filter(validId)
      .sort()
    const jobs = await Promise.all(
      ids.map(async (id) => ({ id, error: this.#unclear.get(id) ?? (await this.status(id).catch(() => null))?.releaseError })),
    )
    return jobs.filter(({ id }) => !this.#held.has(id) && !this.#released.has(id))
  }

  /** Drops the record of job `id` on the person's word that they ended its GPU in Colab themselves. */
  async ended(id: string): Promise<void> {
    this.#assertId(id)
    await this.#forget(id)
    this.#changed()
  }

  /**
   * Gives back the GPU of job `id`, unless it is no longer there. A job under way gives its GPU back as it ends, which
   * this waits for.
   */
  async release(id: string): Promise<ColabRelease> {
    this.#assertId(id)
    const record = this.#held.has(id) ? null : await this.status(id).catch(() => undefined)
    // Looked up after the read, so that of two calls at once the second joins the first.
    const held = this.#held.get(id)
    if (held) {
      if (held.reservation && !held.gpu.releasing) {
        if (held.reservation.ready) return this.#release(id, held.reservation.ready.record)
        held.reservation.cancel.abort()
      }
      return held.released.promise
    }
    // A record is there from before `new` until the GPU was given back, so a job without one holds none.
    return record === null ? { phase: 'released' } : this.#release(id, record)
  }

  /** A reservation keeps the exact, recoverable session until release, including when no picture has used it yet. */
  async reserve(id: string, gpu: ColabGpu, account: string, signal: AbortSignal, check?: () => void): Promise<number> {
    const reservation = { cancel: new AbortController() }
    const { since } = await this.#allocate(id, { gpu, account, check, reservation }, AbortSignal.any([signal, reservation.cancel.signal]))
    return since
  }

  async #allocate(
    id: string,
    {
      gpu,
      account,
      check,
      reservation,
      write,
      progress,
    }: Acquisition & {
      reservation?: Reservation
      write?: () => Promise<void>
      progress?: (value: RunProgress) => void
    },
    signal?: AbortSignal,
  ) {
    this.#assertId(id)
    if (!COLAB_GPUS.includes(gpu)) throw new Error('不支持这个 Colab GPU')
    if (this.#held.has(id)) throw new Error('这个任务正在使用 Google Colab')
    // Hold before even reading the record, so release can cancel an allocation from its first turn.
    this.#hold({ id, since: this.#now().getTime() }, reservation, account !== undefined)
    let record: ColabRecord
    let address: string
    let fresh = false
    try {
      if (await this.status(id)) throw new Error('这个任务已有 Google Colab 记录')
      fresh = true
      this.#released.delete(id)
      this.#unclear.delete(id)
      await this.#ready(signal)
      address = await this.#expectedAccount(account, signal)
      const now = this.#now().toISOString()
      record = {
        version: 1,
        id,
        session: `${sessionPrefix(id)}${this.#id()
          .replaceAll(/[^A-Za-z0-9]/g, '')
          .slice(0, 12)}`,
        account: accountHash(id, address),
        phase: 'allocating',
        createdAt: now,
        updatedAt: now,
      }
      const saved = await this.#files(id, async () => {
        await this.#prepare(this.#jobDir(id))
        await write?.()
        await this.#save(record)
      })
      if (!saved) throw new Error('无法保存任务文件，请检查磁盘空间')
      signal?.throwIfAborted()
      progress?.({ phase: `申请 ${gpu}`, fraction: 0.1 })
      check?.()
      signal?.throwIfAborted()
    } catch (error) {
      if (fresh) await this.#forget(id)
      this.#letGo(id, { phase: 'released' })
      throw error
    }

    // Not with the signal: cut off halfway, it can leave a GPU whose name it never stored, which `stop` cannot find.
    const allocated = this.#call(record, ['new', '--session', record.session, '--gpu', gpu], undefined, ALLOCATE_TIMEOUT_MS).then(
      async () => {
        // Billing has already started while we persist the record and verify the session.
        const since = this.#now().getTime()
        await this.#update(record, 'allocated')
        return since
      },
    )
    try {
      const since = await orAborted(allocated, signal)
      if (reservation) {
        await this.#sameAccount(record, signal)
        const session = (await this.#named(address, record, signal)).find((entry) => entry.name === record.session)
        signal?.throwIfAborted()
        if (!session || session.busy || session.gpu !== gpu) throw changedSession()
        reservation.ready = { record, session }
      }
      return { record, allocated, since }
    } catch (error) {
      if (error instanceof ColabCommandError && error.stage === 'create' && error.failure === 'busy') {
        // A failed list is not an empty list. Finish deleting this attempt's state before allowing reuse of the id.
        let empty: boolean
        let removed: boolean
        try {
          await this.#sameAccount(record, signal)
          empty = (await this.#listing({ id }, 'sessions', signal)).length === 0
        } finally {
          removed = await this.#forget(id)
          this.#letGo(id, { phase: 'released' })
        }
        signal?.throwIfAborted()
        if (!removed) throw new Error('无法清理 Colab 任务文件，请检查应用数据文件夹的权限', { cause: error })
        if (empty) throw new ColabCommandError('full', 'create')
      } else void this.#release(id, record, allocated)
      throw error
    }
  }

  /** One confirmed picture. Only a new, one-shot GPU is given back as the task ends. */
  async execute(
    id: string,
    input: Uint8Array,
    task: ColabTask,
    signal?: AbortSignal,
    progress?: (value: RunProgress) => void,
    options: Execution = { gpu: 'T4' },
  ): Promise<Uint8Array> {
    this.#assertId(id)
    if (!isRecipePng(input, colabSd15Recipe.inputLimit)) throw new Error('底图必须是小于 10 MiB 的 512×512 PNG')
    const { gpu, vm } = options
    const lease = vm?.owned ? this.#held.get(vm.id)?.reservation?.ready : undefined
    if (vm && (gpu !== vm.gpu || (vm.owned && !lease))) throw changedSession()
    const workspace = vm ? randomUUID() : undefined
    const checked = colabSd15Task(task, gpu, workspace)
    const { recipe } = checked
    const job = this.#jobDir(workspace ?? id)
    const local = (name: string) => join(job, name)
    const remote = (name: string) => `${recipe.remoteDir}/${name}`
    const write = async () => {
      await this.#private(local(recipe.script), Buffer.from(checked.script))
      await this.#private(local(recipe.input), input)
      await this.#private(local(recipe.task), Buffer.from(checked.task))
      await this.#private(local(recipe.requirements), Buffer.from(checked.requirements))
      if (checked.prepare) await this.#private(local('prepare.py'), Buffer.from(checked.prepare))
      if (checked.cleanup) await this.#private(local('cleanup.py'), Buffer.from(checked.cleanup))
    }

    const fresh = vm ? undefined : await this.#allocate(id, { ...options, write, progress }, signal)
    const record = fresh?.record ?? lease?.record
    const target = lease?.session ?? vm
    // Each CLI invocation resolves its name anew. Never send another file or run cleanup on a replacement VM.
    const send = async (action: 'upload' | 'exec' | 'download', args: string[], stop = signal, timeoutMs?: number) => {
      if (target) {
        const email = await this.#expectedAccount(options.account, stop)
        const current = (await this.#named(email, record, stop)).find((session) => session.id === target.id)
        if (!current || current.name !== target.name || current.gpu !== gpu || (lease && this.#held.get(lease.record.id)?.gpu.releasing))
          throw changedSession()
        if (current.busy) throw new Error('Colab 虚拟机正在运行其他任务')
      }
      if (action === 'upload') options.check?.()
      await this.#call(record, [action, '--session', record?.session ?? target!.name, ...args], stop, timeoutMs)
    }
    const script = (name: string) => ['--file', local(name), '--timeout', '0']
    let prepared = false
    try {
      if (fresh) {
        options.allocated?.()
        if (options.account !== undefined) await this.#sameAccount(fresh.record, signal)
        await this.#update(fresh.record, 'uploading')
      } else {
        await this.#ready(signal)
        const saved = await this.#files(id, async () => {
          await this.#prepare(job)
          await write()
        })
        if (!saved) throw new Error('无法保存任务文件，请检查磁盘空间')
        options.check?.()
        await send('exec', script('prepare.py'))
        prepared = true
      }
      progress?.({ phase: '上传底图与参数', fraction: 0.2 })
      for (const name of [recipe.input, recipe.task, recipe.script, recipe.requirements]) await send('upload', [local(name), remote(name)])
      if (fresh) await this.#update(fresh.record, 'running')
      progress?.({ phase: '生成图片', fraction: 0.4 })
      await send('exec', script(recipe.script), signal, RUN_TIMEOUT_MS)
      if (fresh) await this.#update(fresh.record, 'downloading')
      progress?.({ phase: '下载图片', fraction: 0.8 })
      const output = local(recipe.output)
      await send('download', [remote(recipe.output), output])
      if ((await stat(output)).size > recipe.outputLimit) throw new Error('Google Colab 返回的图片无效')
      const image = await readFile(output)
      if (!isRecipePng(image, recipe.outputLimit)) throw new Error('Google Colab 返回的图片无效')
      return new Uint8Array(image.buffer, image.byteOffset, image.byteLength)
    } finally {
      if (fresh) void this.#release(id, fresh.record, fresh.allocated)
      else {
        // Even after cancellation the task's private files should go, but never delay a managed release indefinitely.
        if (prepared)
          await send('exec', script('cleanup.py'), AbortSignal.timeout(10_000)).catch(() =>
            this.#log('Google Colab: could not remove the remote task folder'),
          )
        await this.#files(id, () => rm(job, { recursive: true, force: true }))
      }
    }
  }

  #hold(gpu: ColabHeld, reservation?: Reservation, accountBound = false): void {
    const held = this.#held.get(gpu.id) ?? {
      released: Promise.withResolvers<ColabRelease>(),
      settled: Promise.withResolvers<void>(),
      reservation,
      accountBound,
    }
    this.#held.set(gpu.id, { ...held, gpu })
    if (gpu.confirming) held.settled.resolve()
    this.#changed()
  }

  /** Job `id` no longer holds its GPU, or it is not known to be given back: `how` says which. */
  #letGo(id: string, how: ColabRelease): void {
    const held = this.#held.get(id)
    if (!held) return
    this.#held.delete(id)
    held.released.resolve(how)
    held.settled.resolve()
    this.#changed()
  }

  /**
   * Gives the GPU of job `id` back once `allocated`, its `new`, ended; `record` is undefined when it is damaged, and is
   * then left as it is.
   */
  async #release(id: string, record: ColabRecord | undefined, allocated?: Promise<unknown>): Promise<ColabRelease> {
    const held = this.#held.get(id)
    // The request can arrive after its consumer has gone. Keep the shell's mandatory cancellation guard until then.
    const waiting = record?.phase === 'allocating' && held?.accountBound
    this.#hold({ id, ...held?.gpu, releasing: true, ...(waiting ? { waiting: true } : held?.reservation && { reserved: true }) })
    const [asked] = await Promise.allSettled([allocated])
    // Not looked for on Colab: a GPU the person's own notebook has there would pass for one left by this job.
    const refused = asked.status === 'rejected' && asked.reason instanceof ColabCommandError && REFUSED.has(asked.reason.failure)
    // Whatever can still be written about it: the record from before `new` already counts the GPU as held, and a full
    // disk must not keep it so.
    const left = refused ? null : await this.#giveBack(id, record, !allocated)
    if (left === null) await this.#forget(id)
    else {
      this.#unclear.set(id, left)
      await this.#files(id, () => this.#removeArtifacts(id))
      if (record) await this.#files(id, () => this.#save(Object.assign(record, { releaseError: left })))
    }
    const how: ColabRelease = left === null ? { phase: 'released' } : { phase: 'release-unconfirmed', releaseError: left }
    this.#letGo(id, how)
    return how
  }

  /**
   * Stops the GPU of job `id`, and answers null once it is gone, or why that is not known. The GPU of a `new` that failed
   * or was cut off can still come, so until it no longer can, Colab is asked again. `later` says that this is not right
   * after the job, as after a restart.
   */
  async #giveBack(id: string, record: ColabRecord | undefined, later: boolean): Promise<string | null> {
    for (let coming = this.#coming(record, later); ; coming -= ASK_AGAIN_MS) {
      const asked = performance.now()
      const how = await this.#stop(id, record, later).catch((error: unknown) => ({ error }))
      if (how === 'stopped') return null
      if (how === 'seen') return unclear()
      // By the time left as Colab was asked, not now: a GPU can have come since.
      if (coming <= 0) return how === 'none' ? null : unclear(how.error)
      // Without an answer, each command takes a minute and a half.
      coming -= performance.now() - asked
      this.#hold({ id, ...this.#held.get(id)?.gpu, confirming: true })
      // Not something for a process to stay open for: the record tells the next one.
      await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS).unref())
      later = true
    }
  }

  /** How long the GPU that `record`'s `new` asked for can still come, in milliseconds. */
  #coming(record: ColabRecord | undefined, later: boolean): number {
    if (record?.phase !== 'allocating') return 0
    if (!later) return ARRIVAL_MS
    // The `new` of an earlier process may still run. No longer than this even with the clock set back since.
    const most = ALLOCATE_TIMEOUT_MS + ARRIVAL_MS
    return Math.min(most, Date.parse(record.createdAt) + most - this.#now().getTime())
  }

  /**
   * Stops the session `record` names, or with a damaged one the only session the CLI lists under job `id`; never `--all`,
   * nor one the CLI picks. Answers whether that worked, and if not, whether Colab still runs a GPU that can be the job's,
   * which with a damaged record is always so; throws while that cannot be told.
   */
  async #stop(id: string, record: ColabRecord | undefined, later: boolean): Promise<'stopped' | 'seen' | 'none'> {
    const own = (name: string) => name.startsWith(sessionPrefix(id))
    // A stop under another account can prune the private name. Only an immediate, unplanned task stops first, as a
    // closing kernel waits only so long.
    if (record && (later || this.#held.get(id)?.accountBound)) await this.#sameAccount(record)
    const names = record ? [record.session] : (await this.#listing({ id }, 'sessions')).map(({ name }) => name).filter(own)
    if (names.length === 1) {
      const stopped = await this.#call({ id }, ['stop', '--session', names[0]!]).then(
        () => true,
        () => false,
      )
      if (stopped) return 'stopped'
    }
    // Only the record tells which account the job ran under, and another lists none of its sessions.
    if (!record) return 'seen'
    if (!later) await this.#sameAccount(record)
    // However `stop` failed, the GPU may be gone: given back by one that lost its answer, or ended by Colab or the person.
    // One listed without a name can be the job's, as a `new` that was cut off leaves it.
    return (await this.#listing({ id }, 'sessions')).some(({ name, gpu }) => own(name) || (name === '?' && gpu)) ? 'seen' : 'none'
  }

  async #sameAccount({ id, account }: ColabRecord, signal?: AbortSignal): Promise<void> {
    if (accountHash(id, await this.account(signal)) !== account) throw new Error('请登录开始任务时使用的 Google 账号')
  }

  /** Job `id` holds no GPU: its files go, and it counts as released even while they cannot. */
  async #forget(id: string): Promise<boolean> {
    this.#released.add(id)
    return this.#files(id, () => this.#remove(id))
  }

  /**
   * Does `work` on the files of job `id`, and answers whether that worked. A failure is only logged: it says nothing about
   * the GPU, and the system's words for it, a code and a path, are none to show.
   */
  async #files(id: string, work: () => Promise<void>): Promise<boolean> {
    try {
      await work()
      return true
    } catch (error) {
      this.#log(`Google Colab: could not update the files of job ${id}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /** `sessions` also lists unnamed assignments. Neither partial output nor failed authentication can prove absence. */
  async #listing(job: Pick<ColabRecord, 'id'> | undefined, action: 'status' | 'sessions', signal?: AbortSignal) {
    const { stdout, stderr } = await this.#call(job, [action], signal)
    const failed = () => new ColabCommandError('failed', 'check')
    if (
      Buffer.byteLength(stdout) >= OUTPUT_LIMIT ||
      Buffer.byteLength(stderr) >= OUTPUT_LIMIT ||
      stderr.split(/\r?\n/).some((line) => line.trim() && !keyringWarning.test(line))
    )
      throw failed()
    const status = action === 'status'
    const none = status ? '[colab] No active sessions.' : '[colab] No active sessions found on server.'
    const sessions = []
    let empty = false
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim() || notice.test(line)) continue
      if (status && sessions.length && line.startsWith('  Last Execution: ')) continue
      if (empty) throw failed()
      if (line === none && !sessions.length) {
        empty = true
        continue
      }
      const [, name, endpoint, hardware, variant, state] = sessionLine.exec(line) ?? []
      if (!name || !endpoint || !hardware || status !== (state !== undefined)) throw failed()
      sessions.push({ name, endpoint, hardware, gpu: variant === 'GPU', busy: state !== 'IDLE' })
    }
    if (!empty && !sessions.length) throw failed()
    return sessions
  }

  async #named(email: string, job: ColabRecord | undefined, signal?: AbortSignal): Promise<ColabSession[]> {
    const rows = await this.#listing(job, 'status', signal)
    const names = new Set<string>()
    const endpoints = new Set<string>()
    const sessions: ColabSession[] = []
    for (const { name, endpoint, gpu, hardware, busy } of rows) {
      if (names.has(name) || endpoints.has(endpoint)) throw changedSession()
      names.add(name)
      endpoints.add(endpoint)
      if (!gpu || !/^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,127}$/u.test(name)) continue
      const accelerator = COLAB_GPUS.find((value) => value === hardware)
      if (!accelerator) continue
      const id = createHash('sha256')
        .update(JSON.stringify([email, name, endpoint, accelerator]))
        .digest('hex')
      sessions.push({ id, name, gpu: accelerator, busy })
    }
    return sessions
  }

  async #remove(id: string): Promise<void> {
    // The record first, as the job counts as unreleased while it is there.
    await rm(this.#recordPath(id), { force: true })
    await rm(this.#jobDir(id), { recursive: true, force: true })
  }

  /** Keep the CLI state for a later exact stop, but never retain image inputs or generated code after an unconfirmed release. */
  async #removeArtifacts(id: string): Promise<void> {
    const job = this.#jobDir(id)
    await Promise.all([
      rm(join(job, 'input.png'), { force: true }),
      rm(join(job, colabSd15Recipe.task), { force: true }),
      rm(join(job, colabSd15Recipe.script), { force: true }),
      rm(join(job, colabSd15Recipe.requirements), { force: true }),
      rm(join(job, 'result.png'), { force: true }),
    ])
  }

  async #call(
    job: Pick<ColabRecord, 'id'> | undefined,
    command: readonly string[],
    signal?: AbortSignal,
    timeoutMs = 90_000,
  ): Promise<ColabCommandResult> {
    const options = job ? ['--config', this.#configPath(job.id)] : []
    const identifies = command[0] === 'whoami'
    // Only the CLI's log says that it asks for a sign-in as it could not reach Google to renew the one there is. The log
    // includes auth traces even on success. Keep it to this command, whose output is none of the task's diagnostics.
    if (identifies) options.push('--logtostderr')
    try {
      return await this.#run(command, timeoutMs, signal, options)
    } catch (error) {
      const why = !identifies && failedAs('login', error) && (await this.account(signal).catch((reason: unknown) => reason))
      throw failedAs('offline', why) ? why : error
    }
  }

  /** Runs `command`, whose first word is what it does, with the CLI's own `options` before it. */
  async #run(
    command: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal,
    options: readonly string[] = [],
  ): Promise<ColabCommandResult> {
    signal?.throwIfAborted()
    const result = await this.#runner.run(this.#command, [...options, ...command], { signal, timeoutMs }).catch((error: unknown) => {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
      throw new Error(
        missing ? '未找到 Google Colab CLI' : '无法检查 Google Colab CLI',
        command[0] === 'version' ? { cause: error } : undefined,
      )
    })
    signal?.throwIfAborted()
    if (result.code === 0) return result
    this.#log(`Google Colab: colab ${command[0]} exited with code ${result.code}`)
    throw this.#failure(command, result)
  }

  #failure(command: readonly string[], { code, stdout, stderr }: ColabCommandResult): ColabCommandError {
    const [action] = command
    const stage: ColabFailureStage =
      action === 'new'
        ? 'create'
        : action === 'upload'
          ? 'upload'
          : action === 'exec'
            ? 'run'
            : action === 'download'
              ? 'download'
              : 'check'
    // What `exec` writes is mostly the notebook's, which can fail to reach other places in the same words.
    if (action === 'exec')
      return new ColabCommandError(
        stdout.includes(COLAB_GPU_MISMATCH) || stderr.includes(COLAB_GPU_MISMATCH) ? 'hardware' : 'failed',
        stage,
      )
    if (code !== 1) return new ColabCommandError('failed', stage)
    if (action === 'new') {
      const messages = stderr.split(/\r?\n/).filter((line) => line && !keyringWarning.test(line))
      const creating = `[colab] Creating session '${command[2]}'...`
      if (
        messages.length === 1 &&
        messages[0] === CAPACITY_REFUSAL &&
        stdout.split(/\r?\n/).every((line) => !line || line === creating || notice.test(line))
      )
        return new ColabCommandError('busy', stage)
    }
    const known = WORDS.find(([, words]) => words.test(stderr || stdout))
    return new ColabCommandError(known?.[0] ?? 'failed', stage)
  }

  async #prepare(job: string): Promise<void> {
    await mkdir(job, { recursive: true, mode: 0o700 })
    await chmod(this.#dir, 0o700)
  }

  #assertId(id: string): void {
    if (!validId(id)) throw new Error('Google Colab 任务标识无效')
  }

  #recordPath(id: string): string {
    return join(this.#dir, 'records', `${id}.json`)
  }

  #jobDir(id: string): string {
    return join(this.#dir, 'jobs', id)
  }

  #configPath(id: string): string {
    return join(this.#jobDir(id), 'sessions.json')
  }

  /** Notes how far a job got. One that cannot be written down goes on: its record from before `new` tells of its GPU. */
  async #update(record: ColabRecord, phase: ColabPhase): Promise<void> {
    record.phase = phase
    await this.#files(record.id, () => this.#save(record))
  }

  async #save(record: ColabRecord): Promise<void> {
    record.updatedAt = this.#now().toISOString()
    const file = this.#recordPath(record.id)
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    const temporary = `${file}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(record), { mode: 0o600 })
    await rename(temporary, file)
    await chmod(file, 0o600)
  }

  async #private(path: string, bytes: Uint8Array): Promise<void> {
    await writeFile(path, bytes, { mode: 0o600 })
    await chmod(path, 0o600)
  }
}

function isRecord(value: unknown): value is ColabRecord {
  if (!value || typeof value !== 'object') return false
  const record = value as Partial<ColabRecord>
  return (
    record.version === 1 &&
    typeof record.id === 'string' &&
    typeof record.session === 'string' &&
    record.session.startsWith(sessionPrefix(record.id)) &&
    /^[a-zA-Z0-9_-]{1,64}$/.test(record.session) &&
    typeof record.account === 'string' &&
    typeof record.phase === 'string' &&
    PHASES.has(record.phase as ColabPhase) &&
    typeof record.createdAt === 'string' &&
    !Number.isNaN(Date.parse(record.createdAt)) &&
    typeof record.updatedAt === 'string'
  )
}

/**
 * Spawn without a shell and cap diagnostic output so a failed CLI cannot exhaust the kernel's memory. What came last is
 * kept, as an error stands there, under pages of calls.
 */
export const processCommand: ColabCommand = {
  run: (command, args, { signal, timeoutMs }) =>
    new Promise((resolve, reject) => {
      // One request per `new`: asking again after one that timed out, Colab can refuse it for the GPU the first one got.
      const env = { ...pluginEnvironment(), COLAB_CLI_ASSIGN_RETRIES: '0' }
      const child = spawn(command, args, { env, shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      const output = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
      let settled = false
      let forceKill: ReturnType<typeof setTimeout> | undefined
      const done = (callback: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        clearTimeout(forceKill)
        signal?.removeEventListener('abort', abort)
        callback()
      }
      const collect = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
        output[stream] = Buffer.concat([output[stream], chunk]).subarray(-OUTPUT_LIMIT)
      }
      const abort = () => {
        if (forceKill) return
        child.kill('SIGTERM')
        forceKill = setTimeout(() => child.kill('SIGKILL'), 1_000)
      }
      const timeout = setTimeout(abort, timeoutMs)
      signal?.addEventListener('abort', abort, { once: true })
      child.stdout.on('data', (chunk: Buffer) => collect('stdout', chunk))
      child.stderr.on('data', (chunk: Buffer) => collect('stderr', chunk))
      child.once('error', (error) => done(() => reject(error)))
      child.once('close', (code, killed) =>
        done(() =>
          resolve({
            code: code ?? (killed ? 128 : 1),
            stdout: output.stdout.toString('utf8'),
            stderr: output.stderr.toString('utf8'),
          }),
        ),
      )
    }),
}
