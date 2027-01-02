/** The models a plugin offers, each with all of its files as one download; see ModelLibrary.offers. */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type {
  DownloadInfo,
  Library,
  LibraryItem,
  ModelLibrary,
  ModelOffer,
  OfferedFile,
  PluginContext,
  RunError,
} from '@picreation/plugin-api'
import { worded } from '../shared/reason.ts'
import { validTerms } from './terms.ts'

/** What the offers read and act on: the plugin's own services. */
export interface OffersHost extends Pick<PluginContext, 'dataDir' | 'log'> {
  downloads: Pick<PluginContext['downloads'], 'enqueue' | 'list' | 'onProgress' | 'cancel'>
  models: Pick<ModelLibrary, 'dir' | 'list' | 'onChange'>
  python?: Pick<PluginContext['python'], 'ready' | 'onChange' | 'install'>
  check?(offer: ModelOffer): void
  /** Library.download returns void; keep the invoking call alive through setup even behind a wrapper library. */
  starting?(queued: Promise<void>): void
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
const active = (d: DownloadInfo) => d.state === 'queued' || d.state === 'running' || d.state === 'paused'
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
const sizeOf = (files: OfferedFile[]) => sum(files.map((f) => f.size))

interface Environment {
  ready: boolean
  revision: number
  checked?: Promise<void>
}

export function modelOffers(
  { models, downloads, dataDir, log, python, check, starting: track }: OffersHost,
  list: () => ModelOffer[],
): Library {
  const listeners = new Set<() => void>()
  const changed = () => listeners.forEach((listener) => listener())
  downloads.onProgress(changed)
  models.onChange(changed)
  /** Why an offer's download could not be queued, by the offer's id. */
  const refused = new Map<string, Pick<LibraryItem, 'problem' | 'detail'>>()
  const starting = new Map<string, AbortController>()
  const environments = new Map<string, Environment>()
  const environment = (id: string) => {
    const known = environments.get(id)
    if (known) return known
    if (!python) throw new Error('没有可用的 Python 运行环境')
    const state: Environment = { ready: false, revision: 0 }
    environments.set(id, state)
    const refresh = () => {
      const revision = ++state.revision
      state.checked = python
        .ready(id)
        .then(
          () => true,
          () => false,
        )
        .then((ready) => {
          if (state.revision !== revision || state.ready === ready) return
          state.ready = ready
          changed()
        })
    }
    python.onChange(id, refresh)
    refresh()
    return state
  }

  /** What was wrong with the offers, each said to the log once: they are read at every change. */
  const said = new Set<string>()
  const wrong = (what: string) => {
    if (!said.has(what)) log(`offers of models: ${what}`, 'warn')
    said.add(what)
  }

  const pathOf = (f: OfferedFile) => join(f.into === 'models' ? models.dir : dataDir, ...f.file.split('/'))
  const there = (f: OfferedFile, offer: ModelOffer) => {
    if (offer.setup && f.has) return f.has()
    const path = pathOf(f)
    return f.has?.() || models.list().some((m) => m.sha256 === f.sha256 || m.path === path || m.copies.includes(path))
  }
  /** The files of `offer` in the queue, and those of them that are its own download's: two offers may share a file. */
  const queued = (offer: ModelOffer, now = downloads.list()) => {
    const paths = new Set(offer.files.map(pathOf))
    const parts = now.filter((d) => paths.has(d.file) && d.state !== 'cancelled')
    return { parts, own: parts.filter((d) => !d.group || d.group.slice(0, d.group.lastIndexOf(':')) === offer.id) }
  }

  const standing = (offer: ModelOffer): Pick<LibraryItem, 'state' | 'progress' | 'paused' | 'problem' | 'detail' | 'size'> => {
    const { parts, own } = queued(offer)
    if (own.length && parts.some(active)) {
      const live = new Set(parts.filter(active).map((d) => d.group))
      const current = parts.filter((d) => live.has(d.group))
      const fetched = new Map(current.map((d) => [d.file, d.bytes]))
      const size = sizeOf(offer.files.filter((f) => fetched.has(pathOf(f))))
      const bytes = Math.min(size, sum([...fetched.values()]))
      const paused = own.some((d) => d.state === 'paused')
      const speed = current.some((d) => d.state === 'paused' || d.state === 'failed')
        ? 0
        : sum(current.map((d) => (d.state === 'running' ? (d.bytesPerSecond ?? 0) : 0)))
      return {
        state: 'downloading',
        size,
        ...(paused ? { paused: true } : {}),
        progress: {
          fraction: bytes / size,
          ...(speed > 0 && bytes < size ? { bytesPerSecond: speed, etaSeconds: (size - bytes) / speed } : {}),
        },
      }
    }
    const missing = offer.files.filter((f) => !there(f, offer))
    const ready = !offer.setup || environment(offer.setup.python).ready
    if (offer.setup && starting.has(offer.id)) return { state: 'downloading', size: sizeOf(missing) }
    if (ready && !missing.length) return { state: 'installed', size: sizeOf(offer.files.filter((f) => f.into === 'models')) }
    const { problem, detail } = refused.get(offer.id) ?? parts.find((d) => d.state === 'failed') ?? {}
    const size = sizeOf(missing)
    if (!problem) return { size, state: 'available' }
    // A finished file isn't missing. Only credit partial bytes of a failed file, not one rejected at verification.
    let kept = 0
    for (const file of missing) {
      const part = parts.find((d) => d.state === 'failed' && d.file === pathOf(file))
      if (part && part.bytes < file.size) kept += part.bytes
    }
    return { size, state: 'failed', problem, ...(detail && { detail }), ...(kept && { progress: { fraction: kept / size } }) }
  }

  /** `offer` as the library shows it; undefined for one that could not be shown or fetched. */
  const itemOf = (offer: ModelOffer): LibraryItem | undefined => {
    const { files, ...item } = offer
    if (!validTerms(item)) throw new Error('invalid model licence or setup')
    if (Array.isArray(files) && files.length > 0 && files.every((f) => f.size > 0 && Number.isFinite(f.size)))
      return { ...item, kind: 'model', ...standing(offer) }
    wrong(`${offer.id} names no files, or one without its size`)
    return undefined
  }

  /** The plugin's offers, each as the library shows it, without the bad ones; none where its list fails. */
  const offered = (): { offer: ModelOffer; item: LibraryItem }[] => {
    let listed: ModelOffer[]
    try {
      listed = [...list()]
    } catch (error) {
      wrong(`they could not be listed: ${messageOf(error)}`)
      return []
    }
    const ids = new Set<string>()
    return listed.flatMap((offer, i) => {
      try {
        const item = itemOf(offer)
        if (item && ids.has(offer.id)) wrong(`two have the id ${offer.id}, and the first counts`)
        if (!item || ids.has(offer.id)) return []
        ids.add(offer.id)
        return [{ offer, item }]
      } catch (error) {
        // A plugin's own code may list anything, and one that is no offer does not take the others with it.
        wrong(`number ${i + 1} of the list is no offer: ${messageOf(error)}`)
        return []
      }
    })
  }
  const find = (id: string) => offered().find(({ offer }) => offer.id === id)?.offer

  const enqueue = async (offer: ModelOffer, signal: AbortSignal) => {
    if (offer.setup) {
      const env = environment(offer.setup.python)
      if (!env.ready) {
        await python!.install(offer.setup.python)
        if (signal.aborted) return
        env.revision++
        env.ready = true
        const current = find(offer.id)
        if (!current) throw new Error('模型已不再提供')
        check?.(current)
        offer = current
      }
    }
    const now = downloads.list()
    const live = new Set(now.filter(active).map((d) => d.group))
    // Done as a part of a download still under way, a file goes when that one is cancelled, unless this one asks too.
    const held = new Set(now.filter((d) => d.state === 'done' && d.group && live.has(d.group)).map((d) => d.file))
    // Reusing the paused request matters: a second group would keep its files alive even after the person cancels.
    const paused = queued(offer, now).own.find((d) => d.state === 'paused')
    const group = { id: paused?.group ?? `${offer.id}:${randomUUID()}`, name: offer.name }
    for (const file of offer.files.filter((f) => !there(f, offer) || held.has(pathOf(f)))) {
      if (signal.aborted) return
      const { has: _, ...request } = file
      const id = await downloads.enqueue({ ...request, group })
      if (signal.aborted) downloads.cancel(id)
    }
  }

  return {
    state: () => ({ items: offered().map(({ item }) => item) }),
    onChange: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    download: (id) => {
      const offer = find(id)
      if (!offer || starting.has(id)) return
      check?.(offer)
      refused.delete(id)
      const abort = new AbortController()
      starting.set(id, abort)
      if (offer.setup) changed()
      const queued = enqueue(offer, abort.signal)
        .catch((error: unknown) => {
          if (abort.signal.aborted) return
          log(`download of ${id} failed: ${messageOf(error)}`, 'error')
          const { message, detail } = worded(error)
          // What the system said, which the kernel sends beside its sentence.
          const { said = detail } = error as Partial<RunError>
          refused.set(id, { problem: message, ...(said ? { detail: said } : {}) })
        })
        .finally(() => {
          if (starting.get(id) === abort) starting.delete(id)
          changed()
        })
      if (offer.setup) track?.(queued)
    },
    cancel: (id) => {
      starting.get(id)?.abort()
      if (starting.delete(id)) changed()
      const offer = find(id)
      if (!offer) return
      const { own } = queued(offer)
      // One file called off takes the rest of its download with it, also when only one shared with another is to come.
      const part = own.find(active) ?? own[0]
      if (part) downloads.cancel(part.id)
    },
    remove: () => Promise.reject(new Error('在「模型库」中删除模型')),
    refresh: async () => {
      const pending = offered().flatMap(({ offer }) => (offer.setup ? [environment(offer.setup.python).checked!] : []))
      if (pending.length) await Promise.all(pending)
      changed()
    },
  }
}
