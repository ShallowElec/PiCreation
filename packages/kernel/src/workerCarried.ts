/**
 * The models people brought to a worker in a file of theirs, such as a dropped workflow (`importerRead`): who brought
 * each, whether the owner lets it run, and whether the owner removed it. Kept in `<data>/carried-models.json`. A member's runs
 * of graphs over the worker's node packs, some of which read or write any path, wait for the owner's approval unless
 * the owner lets anyone's run at once (`anyone`); and a model one person brought is listed to no one else's projects,
 * as its name and the values marked in it are theirs.
 */
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { writeAtomic } from './project'
import type { BackendInfo, BackendModel } from './shared/api'
import { KernelError } from './shared/rpc'
import { notApproved } from './shared/standing'
import type { WorkerCatalogue } from './worker'

const carriedSchema = z.object({
  accounts: z.array(z.string()),
  state: z.enum(['approved', 'waiting', 'declined']),
  removed: z.literal(true).optional(),
})
export type Carried = z.infer<typeof carriedSchema>

const keptSchema = z.object({ anyone: z.boolean(), models: z.record(z.string(), carriedSchema) })
type Kept = z.infer<typeof keptSchema>

const key = (backend: string, model: string) => `${backend}\0${model}`

/** A read under way of a file someone brings, by a plugin whose backends `ours` takes, and what was listed before it. */
interface Reading {
  ours(backend: string): boolean
  before: ReadonlySet<string>
}

export class CarriedModels {
  readonly #file: string
  readonly #changed: () => void
  #kept: Kept = { anyone: false, models: {} }
  /** This process's changes, one after the other, so none is lost to another made meanwhile. */
  #writing: Promise<unknown> = Promise.resolve()
  readonly #reads = new Set<Reading>()
  /** Models a failed read listed, by `key`, which no record names yet. */
  readonly #withheld = new Set<string>()

  /** `changed` hears each change once it is kept, as what each client is listed changes with it. */
  constructor(file: string, changed: () => void = () => undefined) {
    this.#file = file
    this.#changed = changed
  }

  async load(): Promise<void> {
    const text = await readFile(this.#file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (text !== null) this.#kept = keptSchema.parse(JSON.parse(text))
  }

  /** Saves what `change` makes of the record once the changes before it are saved; one that makes nothing new saves nothing. */
  #change<T>(change: (kept: Kept) => [Kept, T]): Promise<T> {
    const changed = this.#writing.then(async () => {
      const [kept, result] = change(this.#kept)
      if (kept === this.#kept) return result
      await writeAtomic(this.#file, JSON.stringify(kept))
      this.#kept = kept
      this.#changed()
      return result
    })
    this.#writing = changed.catch(() => undefined)
    return changed
  }

  /** Whether a member's model runs as soon as they bring it, rather than once the owner approves it. */
  get anyone(): boolean {
    return this.#kept.anyone
  }

  setAnyone(anyone: boolean): Promise<void> {
    return this.#change((kept) => (kept.anyone === anyone ? [kept, undefined] : [{ ...kept, anyone }, undefined]))
  }

  /** The record of model `model` of backend `backend`; undefined for one no one brought. */
  of(backend: string, model: string): Carried | undefined {
    return this.#kept.models[key(backend, model)]
  }

  /**
   * Whether model `model` of backend `backend` is someone's, unknown whose: listed by a read under way, or by one that
   * failed, and recorded by no one yet. Until it is, no kernel client is listed it or runs it, as everyone would be
   * listed it and could run it before its owner's approval.
   */
  pending(backend: string, model: string): boolean {
    const k = key(backend, model)
    if (this.#kept.models[k]) return false
    return this.#withheld.has(k) || [...this.#reads].some((read) => read.ours(backend) && !read.before.has(k))
  }

  /**
   * Starts a read of a file someone brings by a plugin whose backends `ours` takes, while the worker lists `listed`:
   * until it is `done`, each model of those backends listed since is `pending`, and once it `failed` with the worker
   * listing `now`, each of them listed then stays pending while this process runs. Answers whether a model was listed
   * before it, which one pending then was not, as another read had brought it.
   */
  reading(
    ours: (backend: string) => boolean,
    listed: { backend: string; id: string }[],
  ): {
    listedBefore(backend: string, model: string): boolean
    failed(now: { backend: string; id: string }[]): void
    done(): void
  } {
    const read: Reading = { ours, before: new Set(listed.filter((m) => !this.pending(m.backend, m.id)).map((m) => key(m.backend, m.id))) }
    this.#reads.add(read)
    return {
      listedBefore: (backend, model) => read.before.has(key(backend, model)),
      failed: (now) => {
        for (const k of now.filter((m) => read.ours(m.backend)).map((m) => key(m.backend, m.id)))
          if (!read.before.has(k) && !this.#kept.models[k]) this.#withheld.add(k)
      },
      done: () => {
        this.#reads.delete(read)
        // What it listed and no one brought is everyone's again, and listed to them.
        this.#changed()
      },
    }
  }

  /** Why a kernel client may not run model `model` of backend `backend`; undefined when it may. */
  refusal(backend: string, model: string): string | undefined {
    // In the words its card says it in.
    if (this.pending(backend, model)) return notApproved('waiting')
    const state = this.of(backend, model)?.state
    return state === 'waiting' || state === 'declined' ? notApproved(state) : undefined
  }

  /** Whether the owner removed model `model` of a backend `of` takes, which a project carrying it does not bring back. */
  removed(model: string, of: (backend: string) => boolean): boolean {
    return Object.entries(this.#kept.models).some(([k, carried]) => {
      const [backend = '', id] = k.split('\0')
      return id === model && carried.removed === true && of(backend)
    })
  }

  /**
   * Records that `account` brought model `model` of backend `backend`, and answers whether it may run: at once for
   * the `owner`, whose bringing it approves it, and for anyone while the owner lets anyone's run; else once the owner
   * approves it. One brought again after the owner removed it, or `dropped` again after the owner declined it, asks
   * anew; read again for a project that carries it, it stays as the owner decided.
   */
  brought(
    backend: string,
    model: string,
    account: string,
    { dropped, owner }: { dropped: boolean; owner: boolean },
  ): Promise<Carried['state']> {
    // Decided on the record as the changes before leave it, so two people bringing it at once are both kept.
    return this.#change((kept) => {
      const was = kept.models[key(backend, model)]
      const anew = !was || was.removed === true || (dropped && was.state === 'declined')
      const state = owner ? 'approved' : anew ? (kept.anyone ? 'approved' : 'waiting') : was.state
      const accounts = was?.accounts.includes(account) ? was.accounts : [...(was?.accounts ?? []), account]
      if (was && !was.removed && was.state === state && accounts === was.accounts) return [kept, state]
      return [{ ...kept, models: { ...kept.models, [key(backend, model)]: { accounts, state } } }, state]
    })
  }

  /** The owner's decision on model `model` of backend `backend`; refused for one no one brought, or removed. */
  decide(backend: string, model: string, state: 'approved' | 'declined'): Promise<void> {
    return this.#update(backend, model, (was) => {
      if (!was || was.removed) throw new KernelError('not-found', '这个工作流已被移除')
      return { ...was, state }
    })
  }

  /** The owner removed model `model` of backend `backend` from the worker; a project that carries it does not bring it back. */
  remove(backend: string, model: string): Promise<void> {
    return this.#update(backend, model, (was) => was && { ...was, removed: true })
  }

  /** Replaces the record of model `model` of backend `backend` with what `change` makes of it as it stands; none for undefined. */
  #update(backend: string, model: string, change: (was: Carried | undefined) => Carried | undefined): Promise<void> {
    return this.#change((kept) => {
      const was = kept.models[key(backend, model)]
      const now = change(was)
      if (now === undefined || JSON.stringify(now) === JSON.stringify(was)) return [kept, undefined]
      return [{ ...kept, models: { ...kept.models, [key(backend, model)]: now } }, undefined]
    })
  }
}

/** Who a listing is for: the admin, or a kernel client and whether it may name an account. */
export interface Viewer {
  admin: boolean
  names(account: string): boolean
}

type ModelField = NonNullable<BackendModel['fields']>[number]

/** `field` without its default, which is the value marked in the file of the person who first brought its model. */
const withoutDefault = ({ field: { default: _default, ...field }, ...rest }: ModelField): ModelField => ({ ...rest, field })

/**
 * `info` as `viewer` is listed it: each model people brought with those of them `viewer` may name (`carriedBy`) and,
 * until the owner approves it, `approval`. A kernel client is listed only those brought by an account it may name, and
 * none pending, in its models, its backends' library rows and their counts; and no field or sampling defaults, as
 * those are values in the first one's file.
 */
export function carriedTo(info: WorkerCatalogue, carried: Pick<CarriedModels, 'of' | 'pending'>, viewer: Viewer): BackendInfo {
  if (viewer.admin) {
    const models = info.models.map((m): BackendModel => {
      const record = carried.of(m.backend, m.id)
      return record ? { ...m, carriedBy: record.accounts, ...(record.state === 'approved' ? {} : { approval: record.state }) } : m
    })
    return { ...info, models }
  }
  // Brought by no one it may name; a model pending is too, but not the library's rows of a read's other ids, such as its packs.
  const unnamed = (backend: string, id: string) => carried.of(backend, id)?.accounts.some((a) => viewer.names(a)) === false
  const hidden = new Set(
    info.models.filter((m) => unnamed(m.backend, m.id) || carried.pending(m.backend, m.id)).map((m) => key(m.backend, m.id)),
  )
  const models = info.models.flatMap((m): BackendModel[] => {
    const record = carried.of(m.backend, m.id)
    if (hidden.has(key(m.backend, m.id))) return []
    if (!record) return [m]
    const { samplingDefaults: _sampling, ...model } = m
    const fields = m.fields ? { fields: m.fields.map(withoutDefault) } : {}
    const carriedBy = record.accounts.filter((a) => viewer.names(a))
    return [{ ...model, carriedBy, ...(record.state === 'approved' ? {} : { approval: record.state }), ...fields }]
  })
  const backends = info.backends.map((b) => {
    const unlisted = info.models.filter((m) => m.backend === b.id && hidden.has(key(m.backend, m.id))).length
    const shown = (id: string) => !hidden.has(key(b.id, id)) && !unnamed(b.id, id)
    return {
      ...b,
      ...(b.modelCount === undefined ? {} : { modelCount: b.modelCount - unlisted }),
      ...(b.library ? { library: { ...b.library, items: b.library.items.filter((item) => shown(item.id)) } } : {}),
    }
  })
  // Only the admin may test a name against files that have not been listed yet.
  const { hashTargets: _targets, ...publicInfo } = info
  return { ...publicInfo, backends, models }
}
