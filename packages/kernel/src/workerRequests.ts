/**
 * The downloads kernel clients asked a worker for, which wait for the admin to start or decline them, as the owner
 * manages the shared model library; or, when the owner lets anyone download, none wait but those of a file that may run
 * code (`pickle`). The models people brought in a file of theirs wait here too, for the admin to let them run
 * (`workerCarried.ts`). A declined one stays a week, so its person sees it was, as its page shows it and no more: its login
 * and addresses go when it is declined. Kept in `<data>/download-requests.json`, readable by the worker's user only, as a
 * request waiting may carry a site's login.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { DownloadRequest } from '@picreation/plugin-api'
import { workUnderWay } from './downloadWork'
import { writeAtomic } from './project'
import { DECLINED_MS, itemOffered, pickleFormat, type Account, type RequestedDownload, type ServerRequest } from './shared/calls/worker'

/**
 * What a request of the file `file`, relative to the models folder, carries as `offered`: a hash of it, so its
 * person's page tells the site's file it asked for without learning where the file goes.
 */
export const fileOffered = (file: string): string => JSON.stringify(['file', createHash('sha256').update(file).digest('hex')])

/** A request as it waits: what the client asked to download, its file relative to the models folder. */
export type Asked = Omit<DownloadRequest, 'into'>

/** An item of a backend's library asked for, which approving has the backend's plugin download. */
export interface AskedItem {
  backend: string
  item: string
}

/** A model someone brought, which approving lets run (`workerCarried.ts`). */
export interface AskedModel {
  backend: string
  model: string
}

interface Waiting extends RequestedDownload {
  /** What to download, or for an item of a backend's library, `item`, or for a model someone brought, `carried`. */
  asked?: Asked
  item?: AskedItem
  carried?: AskedModel
  declinedAt?: undefined
}

/** A declined request, kept only for its person's page, which no one can approve. */
type Declined = ServerRequest & { declinedAt: number }

interface Kept {
  anyone: boolean
  waiting: (Waiting | Declined)[]
}

export class DownloadRequests {
  readonly #file: string
  readonly #now: () => number
  readonly #changed: () => void
  #kept: Kept = { anyone: false, waiting: [] }
  /** Only the agent that first asked, until another requester joins it. Never sent to the pages. */
  readonly #agents = new WeakMap<Waiting, string>()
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

  /** A backend finished a tracked install, possibly after the queue's last file. */
  settled(): void {
    this.#changed()
  }

  /** Whether a kernel client's download starts at once. */
  get anyone(): boolean {
    return this.#kept.anyone
  }

  setAnyone(anyone: boolean): Promise<void> {
    return this.#change((kept) => [{ ...kept, anyone }, undefined])
  }

  /** Whether `waiting` was declined over a week ago, and is gone for everyone. */
  #lapsed(request: Waiting | Declined): boolean {
    return request.declinedAt !== undefined && this.#now() - request.declinedAt >= DECLINED_MS
  }

  /** The requests waiting for the admin of the accounts `shown` lets through, the oldest first. */
  list(shown: (account: string) => boolean): RequestedDownload[] {
    return this.#kept.waiting
      .filter((w): w is Waiting => w.declinedAt === undefined && shown(w.account.id))
      .map(({ asked: _asked, item: _item, carried: _carried, ...request }) => request)
  }

  /** What the accounts `shown` lets through asked for, those waiting and those declined within the week, as their pages show it. */
  asked(shown: (account: string) => boolean): ServerRequest[] {
    return this.#kept.waiting.filter((w) => shown(w.account.id) && !this.#lapsed(w)).map(asShown)
  }

  /** The account whose request `id` is, waiting or declined; undefined when there is no such request. */
  whose(id: string): string | undefined {
    return this.#kept.waiting.find((w) => w.id === id && !this.#lapsed(w))?.account.id
  }

  /** Request `id` while it waits: whose it is and what it asks; undefined when there is no such request. */
  find(id: string): Pick<Waiting, 'account' | 'asked' | 'item' | 'carried' | 'pickle' | 'file'> | undefined {
    return this.#kept.waiting.find((w): w is Waiting => w.id === id && w.declinedAt === undefined)
  }

  /**
   * Keeps `waiting` until the admin decides and answers its id; or, while one of the same person's asking for the same
   * `same` waits, answers that one's id: asking twice would have the admin decide one download twice.
   */
  #keep(waiting: Waiting, same: (w: Waiting) => boolean): Promise<string> {
    return this.#change((kept) => {
      const asked = kept.waiting.find((w): w is Waiting => w.declinedAt === undefined && w.account.id === waiting.account.id && same(w))
      const agent = workUnderWay.getStore()?.agent
      if (asked && this.#agents.get(asked) !== agent) this.#agents.delete(asked)
      if (!asked && agent) this.#agents.set(waiting, agent)
      return asked ? [kept, asked.id] : [{ ...kept, waiting: [...kept.waiting, waiting] }, waiting.id]
    })
  }

  /** Only one requester still wants this download. */
  agentOf(id: string): string | undefined {
    const request = this.#kept.waiting.find((w): w is Waiting => w.id === id && w.declinedAt === undefined)
    return request && this.#agents.get(request)
  }

  /** Check ownership in the queue's write order: another page may have asked while the stop was on its way. */
  withdraw(id: string, agent: string): Promise<boolean> {
    return this.#change((kept) => {
      if (this.agentOf(id) !== agent) return [kept, false]
      return [{ ...kept, waiting: kept.waiting.filter((w) => w.id !== id) }, true]
    })
  }

  /** Keeps `asked` for `account` until the admin decides (`#keep`); answers its id, which its download has once started. */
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
      offered: fileOffered(file),
      at: this.#now(),
      pickle: pickleFormat(file) !== undefined,
      asked,
    }
    return this.#keep(waiting, (w) => w.file === file)
  }

  /**
   * Keeps the item `item` of a backend's library, named `name` and of `size` bytes in the library of engine `engine`, for
   * `account` until the admin decides (`#keep`); answers its id. Its plugin downloads it from where it knows, so it has no
   * address to show, and its file, which the plugin names, is none a person chose.
   */
  addItem(
    account: Account,
    item: AskedItem,
    { name, size, engine }: { name: string; size?: number | undefined; engine: string },
  ): Promise<string> {
    const id = randomUUID()
    const waiting: Waiting = {
      id,
      account,
      name,
      ...(size === undefined ? {} : { size }),
      sources: [],
      engine,
      offered: itemOffered(item.backend, item.item),
      at: this.#now(),
      pickle: false,
      item,
    }
    return this.#keep(waiting, (w) => w.item?.backend === item.backend && w.item.item === item.item)
  }

  /**
   * Keeps model `carried`, named `name` and run by engine `engine`, which `account` brought, until the admin lets it run
   * or not; answers its id. One request stands for the model whoever brings it, as the admin decides on the model.
   */
  addCarried(account: Account, carried: AskedModel, { name, engine }: { name: string; engine: string }): Promise<string> {
    const same = (w: Waiting | Declined): w is Waiting =>
      w.declinedAt === undefined && w.carried?.backend === carried.backend && w.carried.model === carried.model
    const waiting: Waiting = {
      id: randomUUID(),
      account,
      name,
      sources: [],
      engine,
      offered: JSON.stringify(['workflow', carried.backend, carried.model]),
      at: this.#now(),
      pickle: false,
      workflow: true,
      carried,
    }
    return this.#change((kept) => {
      const asked = kept.waiting.find(same)
      return asked ? [kept, asked.id] : [{ ...kept, waiting: [...kept.waiting, waiting] }, waiting.id]
    })
  }

  /** Drops the request waiting for model `carried`, which the admin let run otherwise or removed. */
  dropCarried(carried: AskedModel): Promise<void> {
    return this.#change((kept) => {
      const left = kept.waiting.filter(
        (w) => w.declinedAt !== undefined || w.carried?.backend !== carried.backend || w.carried.model !== carried.model,
      )
      return [left.length === kept.waiting.length ? kept : { ...kept, waiting: left }, undefined]
    })
  }

  /** Marks request `id` declined, keeping only what its person's page shows; false when there is no such request waiting. */
  decline(id: string): Promise<boolean> {
    return this.#change((kept) => {
      const declined = (w: Waiting | Declined) => w.id === id && w.declinedAt === undefined
      if (!kept.waiting.some(declined)) return [kept, false]
      const waiting = kept.waiting.map((w) => (declined(w) ? { ...asShown(w), declinedAt: this.#now() } : w))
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

/** What a request's person's page shows of it (`asked`): no addresses, file or login. */
function asShown({ id, account, name, size, offered, at, pickle, declinedAt, workflow }: Waiting | Declined): ServerRequest {
  return {
    id,
    account,
    name,
    ...(size === undefined ? {} : { size }),
    ...(offered === undefined ? {} : { offered }),
    at,
    pickle,
    ...(declinedAt === undefined ? {} : { declinedAt }),
    ...(workflow ? { workflow } : {}),
  }
}
