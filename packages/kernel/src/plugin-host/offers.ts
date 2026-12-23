/** The models a plugin offers, each with all of its files as one download; see ModelLibrary.offers. */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { DownloadInfo, Library, LibraryItem, ModelLibrary, ModelOffer, OfferedFile, PluginContext } from '@picreation/plugin-api'

/** What the offers read and act on: the plugin's own services. */
export interface OffersHost extends Pick<PluginContext, 'dataDir' | 'log'> {
  downloads: Pick<PluginContext['downloads'], 'enqueue' | 'list' | 'onProgress' | 'cancel'>
  models: Pick<ModelLibrary, 'dir' | 'list' | 'onChange'>
}

const active = (d: DownloadInfo) => d.state === 'queued' || d.state === 'running' || d.state === 'paused'
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
const sizeOf = (files: OfferedFile[]) => sum(files.map((f) => f.size))

export function modelOffers({ models, downloads, dataDir, log }: OffersHost, list: () => ModelOffer[]): Library {
  const listeners = new Set<() => void>()
  const changed = () => listeners.forEach((listener) => listener())
  downloads.onProgress(changed)
  models.onChange(changed)
  /** Why an offer's download could not be queued, by the offer's id. */
  const refused = new Map<string, string>()

  /** What was wrong with the offers, each said to the log once: they are read at every change. */
  const said = new Set<string>()
  const wrong = (what: string) => {
    if (!said.has(what)) log(`offers of models: ${what}`, 'warn')
    said.add(what)
  }
  /** The plugin's offers without those that could not be shown or fetched; none where its list fails. */
  const offered = (): ModelOffer[] => {
    const ids = new Set<string>()
    try {
      return list().filter(({ id, files }) => {
        const sized = Array.isArray(files) && files.length > 0 && files.every((f) => f.size > 0 && Number.isFinite(f.size))
        const taken = ids.has(id)
        if (!sized) wrong(`${id} names no files, or one without its size`)
        else if (taken) wrong(`two have the id ${id}, and the first counts`)
        else ids.add(id)
        return sized && !taken
      })
    } catch (error) {
      wrong(`they could not be listed: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }

  const pathOf = (f: OfferedFile) => join(f.into === 'models' ? models.dir : dataDir, ...f.file.split('/'))
  const there = (f: OfferedFile) => {
    const path = pathOf(f)
    return f.has?.() || models.list().some((m) => m.sha256 === f.sha256 || m.path === path || m.copies.includes(path))
  }
  /** The files of `offer` in the queue, and those of them that are its own download's: two offers may share a file. */
  const queued = (offer: ModelOffer) => {
    const paths = new Set(offer.files.map(pathOf))
    const parts = downloads.list().filter((d) => paths.has(d.file) && d.state !== 'cancelled')
    return { parts, own: parts.filter((d) => !d.group || d.group.slice(0, d.group.lastIndexOf(':')) === offer.id) }
  }

  const standing = (offer: ModelOffer): Pick<LibraryItem, 'state' | 'progress' | 'problem' | 'size'> => {
    const { parts, own } = queued(offer)
    if (own.length && parts.some(active)) {
      const live = new Set(parts.filter(active).map((d) => d.group))
      const fetched = new Map(parts.filter((d) => live.has(d.group)).map((d) => [d.file, d.bytes]))
      const size = sizeOf(offer.files.filter((f) => fetched.has(pathOf(f))))
      return { state: 'downloading', size, progress: { fraction: Math.min(1, sum([...fetched.values()]) / size) } }
    }
    const missing = offer.files.filter((f) => !there(f))
    if (!missing.length) return { state: 'installed', size: sizeOf(offer.files.filter((f) => f.into === 'models')) }
    const problem = refused.get(offer.id) ?? parts.find((d) => d.state === 'failed')?.problem
    return { size: sizeOf(missing), ...(problem ? { state: 'failed', problem } : { state: 'available' }) }
  }

  const enqueue = async (offer: ModelOffer) => {
    const now = downloads.list()
    const live = new Set(now.filter(active).map((d) => d.group))
    // Done as a part of a download still under way, a file goes when that one is cancelled, unless this one asks too.
    const held = new Set(now.filter((d) => d.state === 'done' && d.group && live.has(d.group)).map((d) => d.file))
    // A group of its own each time: a cancel deletes what its group finished, and the queue may still list the last one's.
    const group = { id: `${offer.id}:${randomUUID()}`, name: offer.name }
    for (const file of offer.files.filter((f) => !there(f) || held.has(pathOf(f)))) {
      const { has: _, ...request } = file
      await downloads.enqueue({ ...request, group })
    }
  }

  return {
    state: () => ({
      items: offered().map((offer) => {
        const { files: _, ...item } = offer
        return { ...item, kind: 'model', ...standing(offer) }
      }),
    }),
    onChange: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    download: (id) => {
      const offer = offered().find((o) => o.id === id)
      if (!offer) return
      refused.delete(id)
      void enqueue(offer)
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          log(`download of ${id} failed: ${message}`, 'error')
          refused.set(id, message)
        })
        .finally(changed)
    },
    cancel: (id) => {
      const offer = offered().find((o) => o.id === id)
      if (!offer) return
      const { own } = queued(offer)
      // One file called off takes the rest of its download with it, also when only one shared with another is to come.
      const part = own.find(active) ?? own[0]
      if (part) downloads.cancel(part.id)
    },
    remove: () => Promise.reject(new Error('在「模型库」中删除模型')),
    refresh: () => Promise.resolve(),
  }
}
