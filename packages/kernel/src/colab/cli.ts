import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { RunProgress } from '../backend'
import { pluginEnvironment } from '../processes'
import type { ColabHeld, ColabPending } from '../shared/calls/colab'
import { inWords, worded } from '../shared/reason'
import { colabSd15Recipe, colabSd15Task } from './recipe'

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
  /** Tells the Google account the job runs under from another (`#account`), without its address. */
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

/** What a failed command's output says. One that is `busy` is `full` where there is no other session to close. */
export type ColabFailure = 'login' | 'offline' | 'busy' | 'full' | 'quota' | 'terms' | 'failed'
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
      login: '请在终端运行 colab sessions 登录',
      offline: '无法连接 Google Colab，请检查网络',
      busy: '请先关闭 Colab 中的其他会话',
      full: 'Colab 暂时没有可用的 GPU，请稍后重试',
      quota: 'Google Colab 当前额度不足',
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
  ['busy', /^\[colab\] Allocation refused \(precondition failed\)/m],
  ['quota', /^\[colab\] Backend rejected accelerator /m],
  ['terms', /^\[colab\] Backend returned HTTP \d+ while allocating .*\bTerms of Service\b/m],
]
/**
 * A `new` that fails so took no GPU: the CLI asked Colab for none yet, or Colab refused to give one. Not `terms`, as the
 * gateway error it stands for can hide the answer that gave one.
 */
const REFUSED = new Set<ColabFailure>(['login', 'busy', 'full', 'quota'])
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

interface Held {
  gpu: ColabHeld
  /** What came of giving it back, once that is known. */
  released: PromiseWithResolvers<ColabRelease>
  /** Resolved then, or already once it takes minutes to know (`confirming`). */
  settled: PromiseWithResolvers<void>
}

/** What `work` comes to, or why `signal` aborted once it does; `work` goes on all the same. */
const orAborted = <T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> =>
  new Promise((resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    work.then(resolve, reject)
  })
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
    const record = await this.status(id).catch(() => undefined)
    // Looked up after the read, so that of two calls at once the second joins the first.
    const held = this.#held.get(id)
    if (held) return held.released.promise
    // A record is there from before `new` until the GPU was given back, so a job without one holds none.
    return record === null ? { phase: 'released' } : this.#release(id, record)
  }

  /**
   * Runs one confirmed T4 image task and answers its picture. The input and recipe live in a private per-task directory.
   * However the task ends, its exact session is then released in the background, as `stop` can take minutes; the record
   * and CLI config are retained whenever that release cannot be confirmed.
   */
  async execute(
    id: string,
    input: Uint8Array,
    task: ColabTask,
    signal?: AbortSignal,
    progress?: (value: RunProgress) => void,
  ): Promise<Uint8Array> {
    this.#assertId(id)
    if (!isRecipePng(input, colabSd15Recipe.inputLimit)) throw new Error('底图必须是小于 10 MiB 的 512×512 PNG')
    const checkedTask = colabSd15Task(task)
    if (await this.status(id)) throw new Error('这个任务已有 Google Colab 记录')
    const job = this.#jobDir(id)
    const localScript = join(job, colabSd15Recipe.script)
    const localInput = join(job, 'input.png')
    const localTask = join(job, 'task.json')
    const localRequirements = join(job, colabSd15Recipe.requirements)
    const localOutput = join(job, 'result.png')
    // Before the checks, as the window can go to a server during them, where nobody would see the GPU that comes. And
    // before the record, which alone would tell of a GPU an earlier process left.
    this.#hold({ id, since: this.#now().getTime() })
    let record: ColabRecord
    try {
      const availability = await this.add(signal)
      if (!availability.available) throw new Error(availability.reason ?? 'Google Colab CLI 不可用')
      const account = await this.#account(id, signal)
      const now = this.#now().toISOString()
      record = {
        version: 1,
        id,
        session: `${sessionPrefix(id)}${this.#id()
          .replaceAll(/[^A-Za-z0-9]/g, '')
          .slice(0, 12)}`,
        account,
        phase: 'allocating',
        createdAt: now,
        updatedAt: now,
      }
      const saved = await this.#files(id, async () => {
        await this.#prepare()
        await this.#private(localScript, Buffer.from(checkedTask.script))
        await this.#private(localInput, input)
        await this.#private(localTask, Buffer.from(checkedTask.task))
        await this.#private(localRequirements, Buffer.from(checkedTask.requirements))
        await this.#save(record)
      })
      if (!saved) throw new Error('无法保存任务文件，请检查磁盘空间')
      signal?.throwIfAborted()
    } catch (error) {
      await this.#forget(id)
      this.#letGo(id, { phase: 'released' })
      throw error
    }

    // Not with the signal: cut off halfway, it can leave a GPU whose name it never stored, which `stop` cannot find.
    const allocated = this.#call(record, ['new', '--session', record.session, '--gpu', 'T4'], undefined, ALLOCATE_TIMEOUT_MS).then(
      () => this.#update(record, 'allocated'),
      async (error: unknown) => {
        // The CLI says in the same words that Colab is short of GPUs. Only its list can name other sessions to close.
        const others = failedAs('busy', error) ? await this.#sessions(id).catch(() => []) : null
        throw others?.length === 0 ? new ColabCommandError('full', 'create') : error
      },
    )
    try {
      progress?.({ phase: '申请 T4', fraction: 0.1 })
      await orAborted(allocated, signal)
      await this.#update(record, 'uploading')
      progress?.({ phase: '上传底图与参数', fraction: 0.2 })
      await this.#call(
        record,
        ['upload', '--session', record.session, localInput, `${colabSd15Recipe.remoteDir}/${colabSd15Recipe.input}`],
        signal,
      )
      await this.#call(
        record,
        ['upload', '--session', record.session, localTask, `${colabSd15Recipe.remoteDir}/${colabSd15Recipe.task}`],
        signal,
      )
      await this.#call(
        record,
        ['upload', '--session', record.session, localScript, `${colabSd15Recipe.remoteDir}/${colabSd15Recipe.script}`],
        signal,
      )
      await this.#call(
        record,
        ['upload', '--session', record.session, localRequirements, `${colabSd15Recipe.remoteDir}/${colabSd15Recipe.requirements}`],
        signal,
      )
      await this.#update(record, 'running')
      progress?.({ phase: '生成图片', fraction: 0.4 })
      await this.#call(record, ['exec', '--session', record.session, '--file', localScript, '--timeout', '0'], signal, RUN_TIMEOUT_MS)
      await this.#update(record, 'downloading')
      progress?.({ phase: '下载图片', fraction: 0.8 })
      await this.#call(
        record,
        ['download', '--session', record.session, `${colabSd15Recipe.remoteDir}/${colabSd15Recipe.output}`, localOutput],
        signal,
      )
      const output = await stat(localOutput)
      if (output.size > colabSd15Recipe.outputLimit) throw new Error('Google Colab 返回的图片无效')
      const image = new Uint8Array(await readFile(localOutput))
      if (!isRecipePng(image, colabSd15Recipe.outputLimit)) throw new Error('Google Colab 返回的图片无效')
      return image
    } finally {
      void this.#release(id, record, allocated)
    }
  }

  #hold(gpu: ColabHeld): void {
    const held = this.#held.get(gpu.id) ?? { released: Promise.withResolvers<ColabRelease>(), settled: Promise.withResolvers<void>() }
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
    this.#hold({ id, ...this.#held.get(id)?.gpu, releasing: true })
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
    // Another account finds no session, and has the CLI forget the name of this one. Right after the job, which asked who
    // is signed in as it began, `stop` goes first: a kernel that is closing waits only so long.
    if (record && later) await this.#sameAccount(record)
    const names = record ? [record.session] : (await this.#sessions(id)).map(({ name }) => name).filter(own)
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
    return (await this.#sessions(id)).some(({ name, gpu }) => own(name) || (name === '?' && gpu)) ? 'seen' : 'none'
  }

  async #sameAccount({ id, account }: ColabRecord): Promise<void> {
    if ((await this.#account(id)) !== account) throw new Error('请登录开始任务时使用的 Google 账号')
  }

  /** The Google account signed in, as the record of job `id` keeps it: a hash of its address, which names nobody, and the id. */
  async #account(id: string, signal?: AbortSignal): Promise<string> {
    const { stdout } = await this.#call({ id }, ['whoami'], signal)
    // A sign-in that does not tell its address has a note there instead, the same for every account.
    const address = /^Email:\s+(\S+@\S+)$/m.exec(stdout)?.[1]
    if (!address) throw new ColabCommandError('failed', 'check')
    return createHash('sha256').update(`${id} ${address}`).digest('hex')
  }

  /** Job `id` holds no GPU: its files go, and it counts as released even while they cannot. */
  async #forget(id: string): Promise<void> {
    this.#released.add(id)
    await this.#files(id, () => this.#remove(id))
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

  /**
   * The sessions the server runs, as the CLI lists them for job `id`: its store of its own names that job's alone, and
   * the person's others are `?`. A notice of a newer CLI may stand before the list, and a warning, as of a locked keyring,
   * on stderr. Throws without a clear answer, as when the CLI finds nobody signed in, prints that, and lists none.
   */
  async #sessions(id: string): Promise<{ name: string; gpu: boolean }[]> {
    const { stdout, stderr } = await this.#call({ id }, ['sessions'])
    const lines = stdout.split(/\r?\n/)
    const sessions = lines.flatMap((line) => {
      const [, name, variant] = /^\[([^\]]+)\] \S+ \| .*Variant: (\w+)/.exec(line) ?? []
      return name === undefined ? [] : [{ name, gpu: variant === 'GPU' }]
    })
    const listed = sessions.length > 0 || lines.includes('[colab] No active sessions found on server.')
    const doubt = stderr.split(/\r?\n/).some((line) => line.trim() && !line.startsWith('Warning: '))
    if (!listed || doubt) throw new ColabCommandError('failed', 'check')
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
    job: Pick<ColabRecord, 'id'>,
    command: readonly string[],
    signal?: AbortSignal,
    timeoutMs = 90_000,
  ): Promise<ColabCommandResult> {
    const options = ['--config', this.#configPath(job.id)]
    const identifies = command[0] === 'whoami'
    // Only the CLI's log says that it asks for a sign-in as it could not reach Google to renew the one there is. The log
    // includes auth traces even on success. Keep it to this command, whose output is none of the task's diagnostics.
    if (identifies) options.push('--logtostderr')
    try {
      return await this.#run(command, timeoutMs, signal, options)
    } catch (error) {
      const why = !identifies && failedAs('login', error) && (await this.#account(job.id, signal).catch((reason: unknown) => reason))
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
      throw new Error(missing ? '未找到 Google Colab CLI' : '无法检查 Google Colab CLI', { cause: error })
    })
    signal?.throwIfAborted()
    if (result.code === 0) return result
    this.#log(`Google Colab: colab ${command[0]} exited with code ${result.code}`)
    throw this.#failure(command, result.stderr || result.stdout)
  }

  #failure(command: readonly string[], output: string): ColabCommandError {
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
    const known = action === 'exec' ? undefined : WORDS.find(([, words]) => words.test(output))
    return new ColabCommandError(known?.[0] ?? 'failed', stage)
  }

  async #prepare(): Promise<void> {
    await mkdir(join(this.#dir, 'records'), { recursive: true, mode: 0o700 })
    await mkdir(join(this.#dir, 'jobs'), { recursive: true, mode: 0o700 })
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
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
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
