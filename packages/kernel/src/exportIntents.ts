import { mkdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { accountOf, requireScope } from './auth'
import { sourceId, writeAtomic } from './project'
import { resolveAsset } from './routes/film'
import type { Session } from './session'
import { exportIntentDecisionSchema, exportIntentKey, exportIntentWarnings, type ExportIntentDecision } from './shared/exportIntent'
import { readFilm } from './shared/film'
import { KernelError, type CallContext } from './shared/rpc'

const savedKeys = z.array(exportIntentDecisionSchema.shape.key)
type Book = { file: string; keys: Set<string> }

/** The project supplies the inspection, never the person's answer. Keep answers out of shared and imported documents. */
export class ExportIntents {
  readonly #dir: string
  readonly #books = new WeakMap<Session, Map<string, Promise<Book>>>()
  #saving = Promise.resolve()

  constructor(dataDir: string) {
    this.#dir = join(dataDir, 'export-intents')
  }

  async #load({ dir }: Session['project'], account: string): Promise<Book> {
    // The session id changes on reopen. A different project made in a vacated folder must not inherit its answers.
    const { dev, ino } = await stat(dir, { bigint: true })
    const file = join(this.#dir, sourceId(JSON.stringify([dir, String(dev), String(ino), account])))
    try {
      return { file, keys: new Set(savedKeys.parse(JSON.parse(await readFile(file, 'utf8')))) }
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return { file, keys: new Set() }
      throw new KernelError('unavailable', '无法读取创作意图记录，请检查本机存储', { cause })
    }
  }

  #book(session: Session, account: string): Promise<Book> {
    const accounts = this.#books.get(session) ?? new Map<string, Promise<Book>>()
    const known = accounts.get(account)
    if (known) return known
    this.#books.set(session, accounts)
    const loading = this.#load(session.project, account).catch((error: unknown) => {
      accounts.delete(account)
      throw error
    })
    accounts.set(account, loading)
    return loading
  }

  async keys(session: Session, account: string): Promise<ReadonlySet<string>> {
    return (await this.#book(session, account)).keys
  }

  async decide(session: Session, caller: CallContext, input: ExportIntentDecision, currentReview: () => Promise<boolean>): Promise<void> {
    requireScope(caller.principal, 'own')
    requireScope(caller.principal, 'edit')
    if (caller.principal?.kind === 'agent') throw new KernelError('forbidden', '创作意图需要本人确认')
    const { documentId, rev, episodeId, exportId, key, intentional } = input
    const current = () => {
      if (session.documentId !== documentId || session.bus.rev !== rev) throw new KernelError('conflict', '项目已更改，请重新核对成片')
    }
    return session.alongside((ending) => {
      const saved = this.#saving.then(async () => {
        current()
        const episode = readFilm(session.bus.document.nodes).film.episodes.find((e) => e.id === episodeId)
        const record = episode?.exports.find((r) => r.id === exportId)
        if (!record) throw new KernelError('conflict', '找不到对应的成片记录，请重新核对')
        const known = key.startsWith('cut:')
          ? await currentReview()
          : exportIntentWarnings(record).some((warning) => exportIntentKey(episodeId, record, warning) === key)
        if (!known) throw new KernelError('conflict', '找不到这条可确认的成片提示，请重新核对')
        if (intentional && !(await resolveAsset(session)(record.video.asset))) throw new KernelError('not-found', '找不到已导出的成片文件')
        const book = await this.#book(session, accountOf(caller.principal))
        const failed = (cause: unknown) => {
          throw new KernelError('unavailable', '无法保存创作意图，请检查磁盘空间和写入权限', { cause })
        }
        await mkdir(this.#dir, { recursive: true }).catch(failed)
        ending.throwIfAborted()
        current()
        if (book.keys.has(key) === intentional) return
        const next = [...book.keys]
        if (intentional) next.push(key)
        else next.splice(next.indexOf(key), 1)
        await writeAtomic(book.file, JSON.stringify(next), 0o600).catch(failed)
        // A render already in progress has a read-only view of this set. Publish only after the write succeeds.
        if (intentional) book.keys.add(key)
        else book.keys.delete(key)
      })
      this.#saving = saved.catch(() => undefined)
      return saved
    })
  }
}
