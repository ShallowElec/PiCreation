/**
 * The downloads kernel clients asked a worker for, which wait for the admin to start or drop them, as the owner manages
 * the shared model library; or, when the owner lets anyone download, none wait. Kept in `<data>/download-requests.json`,
 * readable by the worker's user only, as a request may carry a site's login.
 */
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { DownloadRequest } from '@picreation/plugin-api'
import { writeAtomic } from './project'
import type { Account, RequestedDownload } from './shared/calls/worker'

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
  #kept: Kept = { anyone: false, waiting: [] }

  constructor(file: string, now: () => number = Date.now) {
    this.#file = file
    this.#now = now
  }

  async load(): Promise<void> {
    const text = await readFile(this.#file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (text !== null) this.#kept = JSON.parse(text) as Kept
  }

  async #save(kept: Kept): Promise<void> {
    await writeAtomic(this.#file, JSON.stringify(kept), 0o600)
    this.#kept = kept
  }

  /** Whether a kernel client's download starts at once. */
  get anyone(): boolean {
    return this.#kept.anyone
  }

  setAnyone(anyone: boolean): Promise<void> {
    return this.#save({ ...this.#kept, anyone })
  }

  /** The requests of the accounts `shown` lets through, the oldest first. */
  list(shown: (account: string) => boolean): RequestedDownload[] {
    return this.#kept.waiting.filter((w) => shown(w.account.id)).map(({ asked: _, ...request }) => request)
  }

  /** Request `id`: whose it is and what it asks; undefined when there is no such request. */
  find(id: string): { account: Account; asked: Asked } | undefined {
    return this.#kept.waiting.find((w) => w.id === id)
  }

  /** Keeps `asked` for `account` until the admin decides; answers its id, which its download has once started. */
  async add(account: Account, asked: Asked): Promise<string> {
    const id = randomUUID()
    const { name, file, size } = asked
    const waiting: Waiting = { id, account, name, file, ...(size === undefined ? {} : { size }), at: this.#now(), asked }
    await this.#save({ ...this.#kept, waiting: [...this.#kept.waiting, waiting] })
    return id
  }

  /** Removes request `id`; false when there is no such request. */
  async remove(id: string): Promise<boolean> {
    const left = this.#kept.waiting.filter((w) => w.id !== id)
    if (left.length === this.#kept.waiting.length) return false
    await this.#save({ ...this.#kept, waiting: left })
    return true
  }

  /** Drops every request of account `account`. */
  async dropAccount(account: string): Promise<void> {
    await this.#save({ ...this.#kept, waiting: this.#kept.waiting.filter((w) => w.account.id !== account) })
  }
}
