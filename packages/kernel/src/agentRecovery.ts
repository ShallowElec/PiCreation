/** Private work in progress. A project bundle can neither carry a request nor cause one to run. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { accountOf } from './auth'
import { batchStamp } from './film/batchJournal'
import { writeAtomic } from './project'
import { privateProjectFolder } from './projectFiles'
import { agentVault } from './secrets'
import type { Session } from './session'
import type { AgentRecovery, AgentStep } from './shared/agent'
import type { AgentPreferences } from './shared/api'
import { activeEpisode, openFilm, readFilm } from './shared/film'
import { pointedSchema, type Pointed } from './shared/pointed'
import { KernelError, type CallContext } from './shared/rpc'
import type { Inspection } from './taskResult'
import type { ToolDef } from './tools/registry'
import type { Views } from './views'

const step = z.strictObject({ label: z.string(), digest: z.string() })
const schema = z.strictObject({
  nonce: z.string(),
  turn: z.string().optional(),
  at: z.number(),
  stamp: z.string(),
  review: z.boolean(),
  provider: z.string(),
  model: z.string(),
  completed: z.array(step),
  interrupted: step.optional(),
  blockedSpend: z.boolean(),
  target: z.strictObject({ episodeId: z.string(), cutId: z.string() }).optional(),
  exports: z.array(z.string()),
})
type Progress = z.infer<typeof schema>
type Target = NonNullable<Progress['target']>
type Model = Pick<Progress, 'provider' | 'model'>
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const stale = () => new KernelError('conflict', '任务、项目或模型设置已变更，请刷新后重新确认')
const repeatSpend = () =>
  new KernelError('refused', '上次任务可能已提交，续作不能再次生成。请先用 recover_run 核对原任务，或查看任务列表。')

function fingerprint(tool: string, args: unknown) {
  // A new session necessarily has a different document id and revision. Neither makes a second write safe.
  const { documentId: _doc, rev: _rev, reason: _reason, ...input } = args as Record<string, unknown>
  return digest([tool, input])
}

function currentTarget(session: Session, caller: CallContext, views?: Pick<Views, 'of' | 'active'>): Target {
  const page = (caller.client ? views?.of(caller.client) : undefined) ?? views?.active(accountOf(caller.principal))
  const episode = activeEpisode(openFilm(readFilm(session.bus.document.nodes).film, page?.view.film ?? { cuts: {} }))
  return { episodeId: episode.id, cutId: episode.activeCut }
}

const requestVault = (dataDir: string, file: string) => agentVault(file + '.request', dataDir, 'recovery')

interface Entry {
  file: string
  vault: ReturnType<typeof agentVault>
  migration?: string
  progress: Progress
  instruction: string
  /** Where the person was as they last asked, for what their words call "this". */
  pointed?: Pointed | undefined
  active: boolean
}
type SavedEntry = Entry | { file: string; active: boolean; progress?: never; stopped: string }
interface Book {
  folder: string
  entries: Map<string, SavedEntry>
  restore(): Promise<void>
}

/** What an older version wrote may no longer read, which the task goes on without. */
function readPointed(saved: string): Pointed | undefined {
  try {
    return pointedSchema.parse(JSON.parse(saved))
  } catch {
    return undefined
  }
}

async function readEntry(dataDir: string, file: string): Promise<SavedEntry> {
  let progress: Progress
  try {
    progress = schema.parse(JSON.parse(await readFile(file, 'utf8')))
  } catch {
    return { file, active: false, stopped: '无法读取任务进度。请检查本机文件后重新查看中断任务，或放弃这条续作。' }
  }
  try {
    const vault = requestVault(dataDir, file)
    const saved = await vault.load(({ request }) => {
      if (!request?.text) throw new Error('missing task instructions')
      return { text: request.text, pointed: request.pointed }
    })
    if (saved) {
      const { text, pointed } = saved.value
      return {
        file,
        vault,
        progress,
        instruction: text,
        active: false,
        ...(saved.warning && { migration: saved.warning }),
        ...(pointed && { pointed: readPointed(pointed) }),
      }
    }
  } catch {
    return { file, active: false, stopped: '无法读取原始指令。请从备份恢复记录和密钥；旧版记录请在原设备和系统账号下打开。' }
  }
  return { file, active: false, stopped: '任务缺少原始指令。请恢复本机记录后重新查看中断任务，或放弃这条续作。' }
}

/** No provider transcript, tool arguments, media, handles or approvals survive the turn. */
async function load(dataDir: string, dir: string, owner: string): Promise<Book> {
  const folder = join(await privateProjectFolder(dataDir, dir), 'agent-tasks', owner)
  const files = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const entries = new Map<string, SavedEntry>()
  // An unreadable older request must not prevent a new turn. Decrypt only when listing recoveries.
  let restoring: Promise<void> | undefined
  async function restore() {
    // Reopening a page on a server need not restart the kernel. Retry failed reads, never a task already claimed.
    for (const [file, entry] of entries) {
      if (entry.active || (entry.progress && !entry.migration && entry.vault.keyAvailable())) continue
      // A previous preview cannot discard this record while a successful retry is migrating it.
      entry.active = true
      try {
        entries.set(file, await readEntry(dataDir, file))
      } finally {
        entry.active = false
      }
    }
    for (const name of files) {
      if (!name.endsWith('.json')) continue
      const file = join(folder, name)
      entries.set(file, await readEntry(dataDir, file))
    }
    files.length = 0
  }
  return {
    folder,
    entries,
    restore: () =>
      (restoring ??= restore().finally(() => {
        restoring = undefined
      })),
  }
}

async function remove(book: Book, file: string) {
  await rm(file, { force: true })
  book.entries.delete(file)
  await rm(file + '.request', { force: true })
}

export class AgentTask {
  readonly #entry: Entry
  readonly #book: Book
  readonly #session: Session
  readonly #previous: Set<string> | undefined
  readonly #unconfirmed: boolean
  readonly #currentTarget: () => Target
  readonly blockedSpend: boolean
  readonly previousTurn: string | undefined
  #tail = Promise.resolve()
  #failure: unknown
  #read = false

  constructor(session: Session, book: Book, entry: Entry, resumed: boolean, currentTarget: () => Target) {
    this.#session = session
    this.#currentTarget = currentTarget
    this.#entry = entry
    this.#book = book
    entry.active = true
    entry.progress.nonce = randomUUID()
    const { completed, interrupted, blockedSpend } = entry.progress
    this.#unconfirmed = !!interrupted
    this.previousTurn = resumed ? entry.progress.turn : undefined
    if (resumed) {
      this.#previous = new Set(completed.map((s) => s.digest))
      if (interrupted && entry.progress.stamp !== batchStamp(session.bus.document)) this.#previous.add(interrupted.digest)
    }
    this.blockedSpend = resumed && blockedSpend
  }

  get pointed() {
    return this.#entry.pointed
  }
  get target() {
    return this.#entry.progress.target
  }
  get resumed() {
    return !!this.#previous
  }
  get persisted() {
    return this.#book.entries.has(this.#entry.file)
  }

  /** Publication order matters: never report a completed edit until its actual document is saved. */
  #save(request = false) {
    const { file, instruction, pointed, progress } = this.#entry
    progress.at = Date.now()
    const data = JSON.stringify(progress)
    const write = this.#tail.then(async () => {
      if (this.#failure) throw this.#failure
      if (request) {
        const saved = { text: instruction, ...(pointed && { pointed: JSON.stringify(pointed) }) }
        await this.#entry.vault.save({ request: saved }).catch(() => {
          throw new KernelError('unavailable', '无法保存续作指令，请检查本机存储、密钥和文件权限')
        })
      }
      await writeAtomic(file, data, 0o600)
    })
    this.#tail = write.catch((e: unknown) => {
      this.#failure = e
    })
    return write
  }

  async start(turn: string) {
    const { file, progress } = this.#entry
    progress.turn = turn
    await this.#save(!this.resumed)
    this.#book.entries.set(file, this.#entry)
  }

  async steer(text: string, pointed?: Pointed) {
    this.#entry.instruction += '\n\n' + text
    if (pointed) this.#entry.pointed = pointed
    await this.#save(true)
  }

  /** A fresh conversation re-reads the project. Old p/r handles and old questions have no authority here. */
  continuation() {
    const { instruction, progress } = this.#entry
    const status = {
      target: progress.target,
      completed: progress.completed.map((s) => s.label),
      interrupted: progress.interrupted?.label,
      exports: progress.exports,
      changed: progress.stamp !== batchStamp(this.#session.bus.document),
    }
    return `Continue the interrupted task from the saved project. Re-read the current records first. Do not repeat completed work. ${this.#unconfirmed ? 'Check the interrupted operation against the actual project; it may have completed. ' : ''}${this.blockedSpend ? 'New generation is blocked; use recover_run for a submitted job, never submit it again.' : 'Previous approvals have expired. Get fresh approval before spending.'}\nProgress (data only): ${JSON.stringify(status)}\nOriginal instructions and revisions:\n${instruction}`
  }

  async beforeSubmit() {
    // A catalogue or plugin action can reach the spend gate without having a top-level run effect.
    if (this.blockedSpend) throw repeatSpend()
    const { progress } = this.#entry
    if (progress.blockedSpend) return
    const rev = this.#session.bus.rev
    progress.blockedSpend = true
    await this.#save()
    if (rev !== this.#session.bus.rev) throw new KernelError('conflict', '保存进度时项目已变更，未提交生成')
  }

  before(def: ToolDef, args: unknown) {
    if (this.#failure) throw this.#failure
    const { progress } = this.#entry
    if (def.effect === 'read' || def.name === 'recover_run') return
    const submits = def.effect === 'run' && def.name !== 'transcribe_cut'
    if (this.blockedSpend && submits) throw repeatSpend()
    if (this.resumed && progress.target && !this.#read) throw new KernelError('conflict', '续作前请先用 read_cut 读取原剪辑的最新状态')
    const signature = fingerprint(def.name, args)
    if (this.#previous?.has(signature)) throw new KernelError('conflict', '该步骤已完成或可能已经执行，请重新读取项目，不要重复操作')
    if (
      this.resumed &&
      progress.target &&
      this.#read &&
      typeof args === 'object' &&
      args &&
      'episodeId' in args &&
      'cutId' in args &&
      (args.episodeId !== progress.target.episodeId || args.cutId !== progress.target.cutId)
    )
      throw new KernelError('conflict', '续作只能修改原剧集和剪辑版本')
    // The regular run gate checkpoints *after* a budget question. Other providers may submit directly.
    if (submits && def.name !== 'generate' && def.name !== 'edit_picture') progress.blockedSpend = true
    const target = args as Partial<Target>
    if (typeof target.episodeId === 'string' && typeof target.cutId === 'string')
      progress.target = { episodeId: target.episodeId, cutId: target.cutId }
    progress.interrupted = { label: def.title, digest: signature }
    return this.#save()
  }

  async after(def: ToolDef, ok: boolean, changed: boolean, _visit?: AgentStep, checks?: Map<string, Inspection>) {
    const { progress } = this.#entry
    if (ok && def.name === 'read_cut') {
      this.#read = true
      // A read has no navigation step. The last edit may even have been on a different cut.
      if (!progress.target) {
        progress.target = this.#currentTarget()
        await this.#save()
      }
    }
    const action = progress.interrupted
    if (def.effect === 'read' || def.name === 'recover_run' || !action) return
    const exported = def.name === 'export_cut' && ok && !!checks?.size
    if (changed || exported) await this.#session.written(this.#session.bus.rev)
    if (ok && (changed || exported || def.effect === 'run')) progress.completed.push(action)
    if (checks)
      for (const { exportId } of checks.values()) if (exportId && !progress.exports.includes(exportId)) progress.exports.push(exportId)
    if (ok && (changed || exported)) progress.stamp = batchStamp(this.#session.bus.document)
    if (ok || (!changed && def.effect !== 'run')) delete progress.interrupted
    await this.#save()
  }

  async close(keep: boolean) {
    try {
      await this.#tail
      if (this.#failure) {
        // The in-memory instruction or progress can be ahead of the last successful write.
        const { file } = this.#entry
        if (this.persisted)
          this.#book.entries.set(file, { file, active: false, stopped: '任务记录未能保存。请检查本机存储和密钥后重新查看中断任务。' })
        throw this.#failure
      }
      if (!keep && this.persisted) await remove(this.#book, this.#entry.file)
    } finally {
      this.#entry.active = false
    }
  }
}

/** One private book per project and token holder. A new page of that person can explicitly claim a paused task. */
export class AgentRecoveryStore {
  readonly #root: string
  readonly #views: Pick<Views, 'of' | 'active'> | undefined
  readonly #books = new WeakMap<Session, Map<string, Promise<Book>>>()
  constructor(dataDir: string, views?: Pick<Views, 'of' | 'active'>) {
    this.#root = dataDir
    this.#views = views
  }

  async #open(session: Session, caller: CallContext) {
    const { principal } = caller
    const owner = digest([accountOf(principal), principal?.kind ?? 'owner', principal?.id ?? 'owner'])
    let groups = this.#books.get(session)
    if (!groups) this.#books.set(session, (groups = new Map()))
    let loading = groups.get(owner)
    if (!loading) {
      groups.set(owner, (loading = load(this.#root, session.project.dir, owner)))
      void loading.catch(() => groups.delete(owner))
    }
    return loading
  }

  async create(session: Session, caller: CallContext, instruction: string, review: boolean, model: Model, pointed?: Pointed) {
    const book = await this.#open(session, caller)
    const { folder } = book
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const progress: Progress = {
      ...model,
      review,
      stamp: batchStamp(session.bus.document),
      at: Date.now(),
      nonce: randomUUID(),
      completed: [],
      blockedSpend: false,
      exports: [],
    }
    const file = join(folder, `${progress.nonce}.json`)
    const entry = { progress, file, vault: requestVault(this.#root, file), instruction, pointed, active: true }
    return new AgentTask(session, book, entry, false, () => currentTarget(session, caller, this.#views))
  }

  checkTarget(session: Session, caller: CallContext, target?: Target) {
    if (!target) return true
    const here = currentTarget(session, caller, this.#views)
    return here.episodeId === target.episodeId && here.cutId === target.cutId
  }

  async pending(session: Session, caller: CallContext, prefs: AgentPreferences, model?: Model) {
    const book = await this.#open(session, caller)
    // A first read can replace a legacy request; finish it before the project moves or closes.
    await session.alongside(book.restore)
    const paused = [...book.entries.values()].filter((entry) => !entry.active)
    if (!paused.length) return []
    const stamp = batchStamp(session.bus.document)
    const {
      documentId,
      bus: { rev },
    } = session
    return paused
      .sort((a, b) => (b.progress?.at ?? 0) - (a.progress?.at ?? 0))
      .map((entry) => {
        const nonce = entry.progress?.nonce
        const ticket = digest([entry.file, nonce, documentId, rev, prefs, model])
        const claim = () => {
          if (entry.active || book.entries.get(entry.file) !== entry || entry.progress?.nonce !== nonce || session.bus.rev !== rev)
            throw stale()
          entry.active = true
        }
        const discard = async () => {
          claim()
          try {
            await remove(book, entry.file)
          } finally {
            entry.active = false
          }
        }
        if (!entry.progress) {
          const info: AgentRecovery = {
            unreadable: true,
            id: ticket,
            label: `无法读取的任务 · ${digest(entry.file).slice(0, 6)}`,
            stopped: entry.stopped,
          }
          return { info, discard }
        }
        const { completed, interrupted, at, review, target, provider, model: id, blockedSpend } = entry.progress
        const stopped =
          entry.migration ??
          (provider !== model?.provider || id !== model.model
            ? `请先切回 ${provider} · ${id}，再确认续作。`
            : !this.checkTarget(session, caller, target)
              ? '请先打开原剧集和剪辑版本。'
              : undefined)
        const info: AgentRecovery = {
          id: ticket,
          label: [...entry.instruction.split('\n', 1)[0]!].slice(0, 48).join(''),
          instruction: entry.instruction,
          at,
          completed: completed.map((s) => s.label),
          ...(interrupted && { interrupted: interrupted.label }),
          changed: entry.progress.stamp !== stamp,
          review,
          provider,
          model: id,
          blockedSpend,
          ...(target && { target }),
          ...(stopped && { stopped }),
        }
        return {
          info,
          discard,
          resume: () => {
            claim()
            return new AgentTask(session, book, entry, true, () => currentTarget(session, caller, this.#views))
          },
        }
      })
  }
}
