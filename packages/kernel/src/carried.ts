/**
 * The models a project carries the file of (`Recipe.source`), such as a dropped workflow, made available where they run:
 * a backend of the plugin that read the file, which does not list the model, has that plugin's importers read the file
 * from the project again, as a project opened on another computer, or a card pasted from one, needs. The importer is
 * the only code that understands the file, and keeping the model it names is its plugin's. A backend of a remote
 * machine, or of a server's worker, has the file read there (`importerRead`) while the machine is connected, and as
 * soon as it connects: nothing here connects, wakes or starts a machine.
 *
 * A model removed from a backend's library stays removed: the project that carries it does not bring it back, until the
 * file is brought in again. That is recorded per backend in `<data>/carried.json`.
 */
import { readFile } from 'node:fs/promises'
import type { Change, ProjectDocument } from '@picreation/core'
import { importedModel } from './embedded'
import type { ImageFormats, ImporterVia } from './imageFormats'
import { writeAtomic } from './project'
import type { Account } from './shared/calls/worker'
import { ASSET_TYPES, readImage, type Recipe } from './shared/image'

type Source = NonNullable<Recipe['source']>

interface Kept {
  /**
   * By `<backend>\0<model>`. Every model removed from a library is recorded, a checkpoint's too, as no project here says
   * which models some project elsewhere carries; only a drop of its file takes a record away, so the file grows by one
   * short entry for each model removed and not brought in again.
   */
  models: Record<string, { removed?: true }>
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const keyOf = (backend: string, model: string) => `${backend}\0${model}`

/** The sources the cards of `doc` name, each once, with the name of the first card that names it. */
function sourcesIn(doc: ProjectDocument): { source: Source; name: string }[] {
  const found = new Map<string, { source: Source; name: string }>()
  for (const node of Object.values(doc.nodes)) {
    const p = readImage(node)
    const source = p?.recipe?.source
    if (!p || !source) continue
    const key = `${source.plugin}\0${source.model}\0${source.asset}`
    if (!found.has(key)) found.set(key, { source, name: p.name })
  }
  return [...found.values()]
}

/** The models the cards of `doc` carry the file of, which everyone in the project is offered (`Backends.carriedIn`). */
export const sourceModels = (doc: ProjectDocument): Set<string> => new Set(sourcesIn(doc).map(({ source }) => source.model))

const sourceOf = (node: Change['after']) =>
  node && 'params' in node ? JSON.stringify((node.params['recipe'] as { source?: unknown } | null | undefined)?.source) : undefined

/** Whether `change` gives a node a source it did not name before, as a paste, a drop or an undo of a delete does. */
export const bringsSource = (change: Change): boolean => changesSource(change) && sourceOf(change.after) !== undefined

/** Whether `change` gives a node a source, takes it away or changes it. */
export const changesSource = ({ table, before, after }: Change): boolean => table === 'nodes' && sourceOf(after) !== sourceOf(before)

export interface CarriedDeps {
  /** The open project's document and where its files are; null while none is open. */
  open(): { document: ProjectDocument; assetPath(asset: string): string | null } | null
  /** The backends of plugin `plugin`, this computer's and its remote machines', each with the machine it runs on, if one. */
  backendsOf(plugin: string): { id: string; machine?: string }[]
  /**
   * What backend `backend` last said it offers, in its own ids, a new object each time it says so; undefined before it
   * first did, as while its plugin starts, when it may well have the model.
   */
  reported(backend: string): { models: readonly { id: string }[] } | undefined
  /**
   * How importers read a file on machine `machine` for a project that carries model `model`, for `by`, the person whose
   * request led to it, if one did; null while it cannot, as while the machine is not connected, or for no one's request
   * on a server's worker, which records whom a file was read for.
   */
  on(machine: string, model: string, by: Account | undefined): ImporterVia | null
  formats: Pick<ImageFormats, 'read' | 'readText'>
  warn(message: string): void
}

export class Carried {
  readonly #file: string
  readonly #d: CarriedDeps
  #kept: Kept = { models: {} }
  /** Changes to the record, one after the other, so none is lost to another made meanwhile. */
  #writing: Promise<unknown> = Promise.resolve()
  /**
   * The pass under way, and those asked for after it, one per person whose request led to it (none for no one's), which
   * every ask for that person meanwhile shares.
   */
  #running: Promise<void> = Promise.resolve()
  readonly #next = new Map<string | undefined, Promise<void>>()
  /**
   * The files read for a backend since the kernel started, by backend, model and file: one read whose model the backend
   * still does not list is not read again on each change of what it offers.
   */
  readonly #tried = new Set<string>()
  /**
   * The reads that failed, as while the plugin's process restarted or the machine went, by the same key, with what the
   * backend had said it offers then: each is tried again once the backend says it anew, as it does once it is back, and
   * not on every change of its library, such as each tick of a download.
   */
  readonly #failed = new Map<string, unknown>()
  constructor(file: string, deps: CarriedDeps) {
    this.#file = file
    this.#d = deps
  }

  async load(): Promise<void> {
    const text = await readFile(this.#file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (text !== null) this.#kept = JSON.parse(text) as Kept
  }

  /**
   * Records that model `model` was removed from backend `backend`'s library, before it is, so the open project does not
   * read it back in as soon as the backend stops listing it. Answers how to take the record back, should the removal fail.
   */
  async remove(backend: string, model: string): Promise<() => Promise<void>> {
    const key = keyOf(backend, model)
    let was: Kept['models'][string] | undefined
    await this.#change((models) => {
      was = models[key]
      return { ...models, [key]: { removed: true } }
    })
    return () => this.#change(({ [key]: _removed, ...models }) => (was ? { ...models, [key]: was } : models))
  }

  /** Model `model`'s file was brought in again: projects that carry it bring it back wherever it was removed. */
  restore(model: string): Promise<void> {
    return this.#change((models) =>
      Object.fromEntries(Object.entries(models).filter(([key]) => key.slice(key.indexOf('\0') + 1) !== model)),
    )
  }

  #change(change: (models: Kept['models']) => Kept['models']): Promise<void> {
    const done = this.#writing.then(async () => {
      const kept = { models: change(this.#kept.models) }
      if (JSON.stringify(kept) === JSON.stringify(this.#kept)) return
      await writeAtomic(this.#file, JSON.stringify(kept))
      this.#kept = kept
    })
    // The next change waits for this one however it went; this one's caller hears how.
    this.#writing = done.catch(() => undefined)
    return done
  }

  /**
   * Has each backend that does not list a model the open project carries read it from the project's file, unless it
   * was removed there; resolves once done. `by` is the person whose request, such as opening the project or pasting a
   * card, led to it, whom a machine reads the file for; asks for the same person while a pass runs share their next one.
   */
  ensure(by?: Account): Promise<void> {
    const asked = this.#next.get(by?.id)
    if (asked) return asked
    const next = this.#running
      .then(() => {
        this.#next.delete(by?.id)
        return this.#pass(by)
      })
      // A pass that fails leaves the models as they were, and the next ask tries again.
      .catch((error: unknown) => this.#d.warn(`could not read carried files again: ${messageOf(error)}`))
    this.#next.set(by?.id, next)
    this.#running = next
    return next
  }

  async #pass(by: Account | undefined): Promise<void> {
    const open = this.#d.open()
    if (!open) return
    for (const { source, name } of sourcesIn(open.document))
      for (const { id: backend, machine } of this.#d.backendsOf(source.plugin)) {
        const tried = `${keyOf(backend, source.model)}\0${source.asset}`
        if (this.#tried.has(tried) || this.#kept.models[keyOf(backend, source.model)]?.removed) continue
        const offered = this.#d.reported(backend)
        if (!offered || offered.models.some((m) => m.id === source.model)) continue
        if (this.#failed.get(tried) === offered) continue
        const via = machine === undefined ? undefined : this.#d.on(machine, source.model, by)
        // Not tried yet: the pass after the machine connects reads it there.
        if (via === null) continue
        const file = open.assetPath(source.asset)
        // A file cleared from the project leaves its card without its model, as a missing model file does.
        if (!file) continue
        try {
          const named = await this.#read(source, file, name, via)
          this.#tried.add(tried)
          this.#failed.delete(tried)
          if (named !== source.model)
            this.#d.warn(`${source.plugin} read ${source.asset} as ${named ?? 'nothing'}, not as ${source.model} that cards name`)
        } catch (error) {
          this.#failed.set(tried, offered)
          this.#d.warn(`could not read ${source.asset} again for ${backend}: ${messageOf(error)}`)
        }
      }
  }

  /**
   * The model the importers of the source's plugin, alone, name for its `file`: a workflow's JSON is read under the name
   * of the card it made, which is the name the file came with unless the card was renamed since, as the importer may
   * name the model after it. A machine's importers read it `via` the machine, and name the model as offered here.
   */
  async #read(source: Source, file: string, card: string, via: ImporterVia | undefined): Promise<string | null> {
    const mime = ASSET_TYPES[source.asset.slice(source.asset.lastIndexOf('.')) as keyof typeof ASSET_TYPES]
    const named = (answer: unknown) => importedModel(answer) ?? null
    // An importer that fails is told apart from one that read the file as no model, so the read is tried again (`#failed`).
    const options = { plugin: source.plugin, rejects: true, ...(via ? { via } : {}) }
    const read =
      mime === 'application/json'
        ? await this.#d.formats.readText(await readFile(file, 'utf8'), `${card}.json`, mime, named, options)
        : await this.#d.formats.read(file, mime, named, options)
    return read?.value ?? null
  }
}
