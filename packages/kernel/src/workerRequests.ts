/**
 * The downloads kernel clients asked a worker for, which wait for the admin to start or decline them, as the owner
 * manages the shared model library; or, when the owner lets anyone download, none wait but those of a file that may run
 * code (`pickle`). A declined one stays a week, so its person sees it was. Kept in `<data>/download-requests.json`,
 * readable by the worker's user only, as a request may carry a site's login.
 */
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { DownloadRequest } from '@picreation/plugin-api'
import { writeAtomic } from './project'
import { DECLINED_MS, pickleFormat, type Account, type RequestedDownload, type ServerRequest } from './shared/calls/worker'

/** A request as it waits: what the client asked to download, its file relative to the models folder. */
export type Asked = Omit<DownloadRequest, 'into'>

interface Waiting extends RequestedDownload {
  asked: Asked
}

interface Kept {
  anyone: boolean
  waiting: Waiting[]
}

export class DownloadRequests {
  readonly #file: string
  readonly #now: () => number
  readonly #changed: () => void
  #kept: Kept = { anyone: false, waiting: [] }
  /** This process's changes, one after the other, so none is lost to another made meanwhile. */
  #writing: Promise<unknown> = Promise.resolve()

  /** `changed` hears each change saved, as the people using the worker see their requests. */
  constructor(file: string, changed: () => void = () => undefined, now: () => number = Date.now) {
    this.#file = file
    this.#changed = changed
    this.#now = now
  }

  async load(): Promise<void> {
    const text = await readFile(this.#file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (text !== null) this.#kept = JSON.parse(text) as Kept
  }

  /**
   * Saves what `change` makes of the requests as they stand once the changes before it are saved, and answers what it
   * answers; a change that makes nothing new saves nothing.
   */
  #change<T>(change: (kept: Kept) => [Kept, T]): Promise<T> {
    const changed = this.#writing.then(async () => {
      const [changed, result] = change(this.#kept)
      if (changed === this.#kept) return result
      const kept = { ...changed, waiting: changed.waiting.filter((w) => !this.#lapsed(w)) }
      await writeAtomic(this.#file, JSON.stringify(kept), 0o600)
      this.#kept = kept
      this.#changed()
      return result
    })
    this.#writing = changed.catch(() => undefined)
    return changed
  }

  /** Whether a kernel client's download starts at once. */
  get anyone(): boolean {
    return this.#kept.anyone
  }

  setAnyone(anyone: boolean): Promise<void> {
    return this.#change((kept) => [{ ...kept, anyone }, undefined])
  }

  /** Whether `waiting` was declined over a week ago, and is gone for everyone. */
  #lapsed(waiting: Waiting): boolean {
    return waiting.declinedAt !== undefined && this.#now() - waiting.declinedAt >= DECLINED_MS
  }

  /** The requests waiting for the admin of the accounts `shown` lets through, the oldest first. */
  list(shown: (account: string) => boolean): RequestedDownload[] {
    return this.#shown((w) => shown(w.account.id) && w.declinedAt === undefined)
  }

  /** What the accounts `shown` lets through asked for, those waiting and those declined within the week, as their pages show it. */
  asked(shown: (account: string) => boolean): ServerRequest[] {
    return this.#shown((w) => shown(w.account.id) && !this.#lapsed(w)).map(({ id, account, name, size, at, pickle, declinedAt }) => ({
      id,
      account,
      name,
      ...(size === undefined ? {} : { size }),
      at,
      pickle,
      ...(declinedAt === undefined ? {} : { declinedAt }),
    }))
  }

  #shown(which: (waiting: Waiting) => boolean): RequestedDownload[] {
    return this.#kept.waiting.filter(which).map(({ asked: _, ...request }) => request)
  }

  /** Request `id` while it waits: whose it is and what it asks; undefined when there is no such request. */
  find(id: string): Pick<Waiting, 'account' | 'asked' | 'pickle' | 'file'> | undefined {
    return this.#kept.waiting.find((w) => w.id === id && w.declinedAt === undefined)
  }

  /** Keeps `asked` for `account` until the admin decides; answers its id, which its download has once started. */
  add(account: Account, asked: Asked): Promise<string> {
    const id = randomUUID()
    const { name, file, size, sha256, urls, model } = asked
    const waiting: Waiting = {
      id,
      account,
      name,
      file,
      ...(size === undefined ? {} : { size }),
      ...(sha256 === undefined ? {} : { sha256 }),
      // Logins travel in a URL's user part and query as well as in headers; none of them is shown.
      sources: urls.map((url) => {
        const { origin, pathname } = new URL(url)
        return `${origin}${pathname}`
      }),
      ...(model?.site === undefined ? {} : { site: model.site }),
      at: this.#now(),
      pickle: pickleFormat(file) !== undefined,
      asked,
    }
    return this.#change((kept) => [{ ...kept, waiting: [...kept.waiting, waiting] }, id])
  }

  /** Marks request `id` declined; false when there is no such request waiting. */
  decline(id: string): Promise<boolean> {
    return this.#change((kept) => {
      const declined = (w: Waiting) => w.id === id && w.declinedAt === undefined
      if (!kept.waiting.some(declined)) return [kept, false]
      const waiting = kept.waiting.map((w) => (declined(w) ? { ...w, declinedAt: this.#now() } : w))
      return [{ ...kept, waiting }, true]
    })
  }

  /** Removes request `id`; false when there is no such request. */
  remove(id: string): Promise<boolean> {
    return this.#change((kept) => {
      const left = kept.waiting.filter((w) => w.id !== id)
      return left.length === kept.waiting.length ? [kept, false] : [{ ...kept, waiting: left }, true]
    })
  }

  /** Drops every request of account `account`. */
  dropAccount(account: string): Promise<void> {
    return this.#change((kept) => [{ ...kept, waiting: kept.waiting.filter((w) => w.account.id !== account) }, undefined])
  }
}
