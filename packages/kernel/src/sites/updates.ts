/**
 * What the model sites say of the library's models: which model a file is, by its hash, which downloaded models
 * have a newer version there, and which model an example picture was made with. A hash leaves the machine only when the user asks which model a file is (`lookup`,
 * `identify`); the daily check sends what each model's site names it by, its `ref`, and nothing for a model that did
 * not come from a site. The newer versions found are kept in `site-updates.json` by model id.
 */
import { readFile } from 'node:fs/promises'
import type { ModelEntry, SiteLookup } from '@picreation/plugin-api'
import { writeAtomic } from '../project'
import { autoV2, type LibraryEntry, type ModelsState, type ModelUpdate } from '../shared/models'
import { KernelError } from '../shared/rpc'
import { lookupStep, type Found } from './kit'
import type { SiteReader } from './reader'
import type { SiteEntry, SiteRegistry } from './registry'

/** How often, in ms, the sites are asked for newer versions. */
const CHECK_MS = 24 * 60 * 60 * 1000
/** How long after the start, in ms, they are asked first, so the check does not slow the start down. */
const FIRST_CHECK_MS = 5 * 60 * 1000

export interface SiteUpdatesOptions {
  /** Where the newer versions found are kept. */
  file: string
  sites: Pick<SiteRegistry, 'sites'>
  library: { list(): ModelEntry[] }
  read: SiteReader
  /** Hears the newer versions whenever a check changed them. */
  changed(updates: Record<string, ModelUpdate>): void
  log(message: string): void
}

/**
 * Whether the library has the newer version: a model downloaded from that page of the site at that version, as another
 * model's versions may be named alike.
 */
const has = (models: LibraryEntry[], siteId: string | undefined, { version, page }: ModelUpdate) =>
  models.some((m) => m.source.siteId === siteId && m.source.page === page && m.source.version === version)

export class SiteUpdates {
  readonly #options: SiteUpdatesOptions
  #updates: Record<string, ModelUpdate> = {}
  #checking: Promise<void> | undefined
  #timer: NodeJS.Timeout | undefined
  #saving = Promise.resolve()
  #closed = false

  constructor(options: SiteUpdatesOptions) {
    this.#options = options
  }

  /** Reads the newer versions found before. */
  async load(): Promise<void> {
    try {
      this.#updates = JSON.parse(await readFile(this.#options.file, 'utf8')) as Record<string, ModelUpdate>
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  /** By model id, the newer version its site has. */
  current(): Record<string, ModelUpdate> {
    return this.#updates
  }

  /** Checks once a day, the first time a few minutes from now. */
  start(): void {
    const run = () =>
      void this.check().catch((error: unknown) => this.#options.log(`could not check for newer model versions: ${String(error)}`))
    this.#timer = setTimeout(() => {
      run()
      this.#timer = setInterval(run, CHECK_MS).unref()
    }, FIRST_CHECK_MS).unref()
  }

  /**
   * The library changed: a model gone, or whose newer version the library now has, is no longer marked. Gone means
   * missing once the library is not busy, as a scan under way lists only part of it.
   */
  modelsChanged({ models, busy }: ModelsState): void {
    const kept = Object.entries(this.#updates).filter(([id, update]) => {
      const model = models.find((m) => m.id === id)
      return model ? !has(models, model.source.siteId, update) : busy
    })
    if (kept.length === Object.keys(this.#updates).length) return
    this.#updates = Object.fromEntries(kept)
    void this.#save()
  }

  /**
   * Asks the site of each model downloaded from one whose rule has `updates` for its newest version, one model after
   * another so a big library does not flood a site. A model its site could not answer for keeps what it had, and the
   * check then fails naming the sites, so whoever asked for it learns that some models went unchecked.
   */
  check(): Promise<void> {
    this.#checking ??= this.#check().finally(() => (this.#checking = undefined))
    return this.#checking
  }

  /** The page of the model a file with these hashes is, on the first site that knows it; null when none does. */
  async lookup({ sha256, autov2 }: { sha256?: string | undefined; autov2?: string | undefined }): Promise<string | null> {
    const full = sha256?.toLowerCase()
    const short = autov2?.toLowerCase() ?? (full && autoV2(full))
    if (!short) throw new KernelError('invalid', '需要模型的 SHA-256 或 AutoV2 哈希')
    const given = { ...(full ? { sha256: full } : {}), autov2: short }
    for (const entry of await this.#options.sites.sites()) {
      const found = entry.rule.identify && (await this.#find(entry, entry.rule.identify, given))
      if (found) return found.page
    }
    return null
  }

  /**
   * The page of the model an example picture of site `site` was made with, by what the example names it by there;
   * null when the site has no `resolve` lookup or finds none.
   */
  async resolve(site: string, ref: Record<string, string>): Promise<string | null> {
    const entry = (await this.#options.sites.sites()).find((s) => s.rule.id === site)
    const found = entry?.rule.resolve && (await this.#find(entry, entry.rule.resolve, { ref }))
    return found ? found.page : null
  }

  /** `lookup` of the library's model `id`, by its hash. */
  async identify(id: string): Promise<string | null> {
    const model = this.#options.library.list().find((m) => m.id === id)
    if (!model) throw new KernelError('not-found', '模型库中没有这个模型')
    if (model.format === 'folder') throw new KernelError('refused', '模型文件夹没有哈希，不能按哈希识别')
    if (!model.sha256) throw new KernelError('unavailable', '这个模型的哈希还没有算出来，请稍后再试')
    return this.lookup({ sha256: model.sha256 })
  }

  /** Stops checking; a check under way asks no more sites and saves nothing. */
  async close(): Promise<void> {
    this.#closed = true
    clearTimeout(this.#timer)
    await this.#saving
  }

  async #check(): Promise<void> {
    const { sites, library, log, changed } = this.#options
    const entries = await sites.sites()
    const next: Record<string, ModelUpdate> = {}
    const failed: { site: string; reason: string }[] = []
    for (const model of library.list()) {
      const { siteId, ref } = model.source
      const entry = entries.find((s) => s.rule.id === siteId)
      const lookup = entry?.rule.updates
      if (!entry || !lookup || !ref) continue
      if (this.#closed) return
      let found: Found | null
      try {
        found = await this.#find(entry, lookup, { ref })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        log(`could not ask ${entry.rule.name} for a newer version of ${model.card.name}: ${reason}`)
        failed.push({ site: entry.rule.name, reason })
        const before = this.#updates[model.id]
        if (before) next[model.id] = before
        continue
      }
      const newest = found?.version && { version: found.version, page: found.page }
      if (newest && !has(library.list(), siteId, newest)) next[model.id] = newest
    }
    if (this.#closed) return
    if (JSON.stringify(next) !== JSON.stringify(this.#updates)) {
      this.#updates = next
      changed(next)
      await this.#save()
    }
    const [first] = failed
    if (!first) return
    const names = [...new Set(failed.map((f) => f.site))].join('、')
    throw new KernelError('unavailable', `没能向 ${names} 检查 ${failed.length} 个模型的新版本：${first.reason}`)
  }

  async #find(entry: SiteEntry, lookup: SiteLookup, given: Record<string, unknown>): Promise<Found | null> {
    const { read } = this.#options
    const headers = (await read.signIn(entry, undefined)) ?? {}
    const next = await read.drive(entry.rule, (answers) => lookupStep(entry.rule, lookup, given, answers), headers)
    return 'found' in next ? next.found : null
  }

  #save(): Promise<void> {
    if (this.#closed) return this.#saving
    const write = () => writeAtomic(this.#options.file, JSON.stringify(this.#updates))
    // Saves run one after another, each writing the newest marks; one that failed is logged and does not stop the next.
    this.#saving = this.#saving
      .then(write)
      .catch((error: unknown) => this.#options.log(`could not save ${this.#options.file}: ${String(error)}`))
    return this.#saving
  }
}
