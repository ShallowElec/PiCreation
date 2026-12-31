/**
 * What the person's projects made, listed in their 素材库 where it lies: every result of every card, as each project was
 * last saved. None is kept here before the person asks for it. The projects are looked through whenever a page shows the
 * library, and one is read again only once its file was written since. Its pictures, videos and sounds stay in its
 * `assets/`, and are read there like all others.
 */
import { lstat, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import type { NodeRecord } from '@picreation/core'
import type { MediaKind } from '@picreation/plugin-api'
import { migrate, type RawProject } from '../formats'
import { ASSETS, readProjectFile, writeAtomic, type Project } from '../project'
import { projectKey } from '../projects'
import type { ProjectSummary } from '../shared/api'
import { cardTitle, ran, readImage, type GenerationRecord, type Recipe } from '../shared/image'
import { kindOf, type MediaAsset } from '../shared/media'
import type { ProjectCard } from '../shared/materials'
import { messageOf } from '../shared/reason'
import { dropUnused, enterFile, type FileBytes } from './entries'
import type { MaterialsIndex } from './indexFile'
import { indexedRecipe } from './queries'
import { folded, keptOf } from './text'
import { formatAt } from './sniff'

/** How many cards are read, and results entered or forgotten, before the kernel sees to anything else. */
const BATCH = 100

/** A project as the project list tells of it. */
export type ListedProject = Pick<ProjectSummary, 'key' | 'dir' | 'name' | 'modified' | 'owner' | 'missing' | 'problem'>

/** A result that a run made, with the card it is on. */
interface Made {
  media: MediaAsset
  made: GenerationRecord
  liked: boolean
  /** As the library knows it: its project, card and asset. */
  id: string
  node: string
  /** The card's name. */
  name: string
}

/** One about to be entered: its file, and when it was made. */
interface Found {
  result: Made
  file: FileBytes & { kind: MediaKind }
  added: number
}

interface ProjectResultsOptions {
  /** The index; throws when the library is not open. */
  index(): MaterialsIndex
  /** The projects the person sees: their own, and those others share with them. */
  projects(): Promise<ListedProject[]>
  /** The file for the projects that were moved while the index could not hear of it. */
  moves: string
  /** Hears that the projects were looked through, and that there may be files to read. */
  changed(): void
  /** Hears which files, by hash, nothing points to any more. */
  dropped(hashes: string[]): void
  warn(message: string): void
}

const isGone = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')

const projectResultId = (key: string, node: string, asset: string): string => `${key}/${node}/${asset}`

/** The library indexes active assets only. Inspecting a card must not restore a file from the trash. */
export function materialResult(project: Project, node: string, asset: string): string | undefined {
  if (project.peekAsset(asset) === join(project.dir, ASSETS, asset)) return projectResultId(projectKey(project.dir), node, asset)
}

/** What the runs of a project made, as its cards tell of it, of that whose files are there. */
async function resultsOf({ key, dir }: ListedProject): Promise<Made[]> {
  const file = migrate(JSON.parse(await readProjectFile(dir)) as RawProject)
  const { nodes } = file['document'] as { nodes: Record<string, NodeRecord> }
  const assets = new Set(await readdir(join(dir, ASSETS)))
  const found: Made[] = []
  for (const [n, [node, card]] of Object.entries(nodes).entries()) {
    // Checked card by card, as checking a very large project in one go takes half a second.
    if (n % BATCH === 0) await nextTurn()
    const p = readImage(card)
    const name = p ? cardTitle({ nodes }, p) : ''
    for (const result of p?.results ?? [])
      if (ran(result) && assets.has(result.asset))
        found.push({
          media: result,
          made: result.made,
          liked: result.liked ?? false,
          id: projectResultId(key, node, result.asset),
          node,
          name,
        })
  }
  return found
}

export class ProjectResults {
  readonly #o: ProjectResultsOptions
  #isOpen = false
  /** The projects that were moved, from where and to where, of which the index has not heard. */
  readonly #moved: [from: string, to: string][] = []
  /** Settles when those of an earlier start are among them. */
  #recalled: Promise<void> | undefined
  /** Settles when their file says what was last known of them. */
  #noted: Promise<void> = Promise.resolve()
  /** Where each project was found since the library was opened, by its id. */
  readonly #dirs = new Map<string, string>()
  /** Settles when the projects were looked through as often as was asked. */
  #looking: Promise<void> = Promise.resolve()
  /** Whether a look was asked for that has not begun, and whether one goes on. */
  #asked = false
  #at = false

  constructor(options: ProjectResultsOptions) {
    this.#o = options
  }

  /** Goes on with an index that was just opened: where its projects are now, only looking through them tells. */
  async open(): Promise<void> {
    this.#o.index().run('UPDATE project SET there = 0')
    await this.#recall()
    this.#isOpen = true
    await this.#follow()
  }

  close(): void {
    this.#isOpen = false
  }

  /**
   * Hears that the project in the folder `from` is now in `to`, by which it has another id. Settles once what was kept of
   * it leads there, or, while the library is not open, once that is noted: it is seen to when that opens, now or in
   * another start of the app.
   */
  move(from: string, to: string): Promise<void> {
    this.#moved.push([from, to])
    // Not while it is being looked through: what is read of it goes by the id it had when that began.
    this.#looking = this.#looking
      .then(() => this.#follow())
      .catch((error: unknown) => this.#o.warn(`could not follow a project from ${from} to ${to} in the library: ${messageOf(error)}`))
    return this.#looking
  }

  /** Takes up the moves that an earlier start of the app noted. One that cannot be read keeps nothing from opening. */
  #recall(): Promise<void> {
    return (this.#recalled ??= readFile(this.#o.moves, 'utf8')
      .then((noted) => void this.#moved.unshift(...(JSON.parse(noted) as [string, string][])))
      .catch((error: unknown) => {
        if (!isGone(error)) this.#o.warn(`could not read ${this.#o.moves}: ${messageOf(error)}`)
      }))
  }

  /** Has the materials that came from the projects moved lead to where they are, or notes what the index cannot hear now. */
  async #follow(): Promise<void> {
    try {
      if (this.#isOpen) this.#tell()
    } finally {
      await this.#note()
    }
  }

  /** Keeps in the file what the index has not heard of, as the app may end before it does. */
  #note(): Promise<void> {
    this.#noted = this.#noted
      .then(async () => {
        await this.#recall()
        if (this.#moved.length === 0) return rm(this.#o.moves, { force: true })
        await mkdir(dirname(this.#o.moves), { recursive: true })
        await writeAtomic(this.#o.moves, JSON.stringify(this.#moved))
      })
      .catch((error: unknown) => this.#o.warn(`could not note which projects were moved: ${messageOf(error)}`))
    return this.#noted
  }

  /** Tells the index of the projects moved: what came from them, and what is listed of them, goes by the new ids. */
  #tell(): void {
    const index = this.#o.index()
    // One that cannot be written now, as the disk is full, is tried again with the next look.
    for (let next; (next = this.#moved[0]); this.#moved.shift()) {
      const [before, id] = next.map(projectKey) as [string, string]
      index.transaction(() => {
        index.run('UPDATE source SET project = ? WHERE project = ?', id, before)
        // One that was already found where it is has all its results, and those it had here go with the next look.
        const moved = index.get<{ key: number }>('UPDATE OR IGNORE project SET id = ? WHERE id = ? RETURNING key', id, before)
        if (moved) index.run("UPDATE result SET id = ? || substr(id, instr(id, '/')) WHERE project = ?", id, moved.key)
      })
      this.#dirs.delete(before)
      this.#dirs.set(id, next[1])
      this.#o.changed()
    }
  }

  /** Whether the projects are being looked through, or about to be. */
  get isLooking(): boolean {
    return this.#asked || this.#at
  }

  /** Reads what the projects made anew, of those whose files were written since. Settles once that is done, or failed. */
  look(): Promise<void> {
    if (!this.#asked) {
      this.#asked = true
      this.#looking = this.#looking
        .then(() => this.#lookNow())
        .catch((error: unknown) => {
          if (this.#isOpen) this.#o.warn(`could not look through the projects for what they made: ${messageOf(error)}`)
        })
    }
    return this.#looking
  }

  /** Where the file `hash` lies in a project that is there; null when it is in none any more. */
  async where(hash: string): Promise<string | null> {
    const rows = this.#o.index().all<{ project: string; asset: string }>(
      `SELECT DISTINCT project.id AS project, result.asset FROM result JOIN file ON file.key = result.file
        JOIN project ON project.key = result.project WHERE file.hash = ? AND project.there`,
      hash,
    )
    for (const { project, asset } of rows) {
      const path = join(this.#dirs.get(project)!, ASSETS, asset)
      const isThere = await lstat(path).then(
        () => true,
        (error: unknown) => !isGone(error),
      )
      if (isThere) return path
      // The project was moved or deleted, or put this one into its trash: it is read again before its files are.
      this.#o.index().run('UPDATE project SET modified = 0, there = 0 WHERE id = ?', project)
      void this.look()
    }
    return null
  }

  /** The file of the result `id`, and what its card says of it; null when no project has it. */
  async find(id: string): Promise<{ path: string; title: string; recipe: Recipe; project: ProjectCard } | null> {
    const find = () =>
      this.#o.index().get<{ title: string; recipe: string; asset: string; key: string; name: string; node: string }>(
        `SELECT result.name AS title, recipe, asset, project.id AS key, project.name, node FROM result
          JOIN project ON project.key = result.project WHERE result.id = ? AND project.there`,
        id,
      )
    let found = find()
    if (!found) {
      // It may have been made a moment ago.
      await this.look()
      found = find()
    }
    if (!found) return null
    const { title, recipe, asset, ...project } = found
    return { path: join(this.#dirs.get(project.key)!, ASSETS, asset), title, recipe: indexedRecipe(recipe), project }
  }

  async #lookNow(): Promise<void> {
    this.#asked = false
    this.#at = true
    try {
      await this.#follow()
      if (!this.#isOpen) return
      const own = (await this.#o.projects()).filter((p) => p.owner === undefined && !p.missing && p.problem === undefined)
      for (const project of own) {
        if (!this.#isOpen) return
        this.#dirs.set(project.key, project.dir)
        try {
          await this.#read(project)
        } catch (error) {
          if (this.#isOpen) this.#o.warn(`could not read ${project.dir} for what it made: ${messageOf(error)}`)
        }
      }
      // Only now, so that what is in one that was moved is not read again.
      await this.#leave(own.map((project) => project.key))
    } finally {
      this.#at = false
    }
    this.#o.changed()
  }

  /** Reads what a project made, if its file was written since it was last read. */
  async #read(listed: ListedProject): Promise<void> {
    const { key: id, dir, name, modified } = listed
    const index = this.#o.index()
    const { key: project, modified: read } = index.get<{ key: number; modified: number }>(
      `INSERT INTO project (id, name, modified, there) VALUES (?, ?, 0, 1)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, there = 1 RETURNING key, modified`,
      id,
      name,
    )!
    if (read === modified) return
    const results = await resultsOf(listed)
    for (let from = 0; from < results.length; from += BATCH) {
      const batch: Found[] = []
      for (const result of results.slice(from, from + BATCH)) batch.push(await this.#lookAt(result, dir))
      index.transaction(() => batch.forEach((found) => this.#enter(project, found)))
      await nextTurn()
    }
    const ids = JSON.stringify(results.map((result) => result.id))
    await this.#drop('project = ? AND id NOT IN (SELECT value FROM json_each(?))', project, ids)
    // Last, so that one that was not read to its end is read again.
    index.run('UPDATE project SET modified = ? WHERE key = ?', modified, project)
    this.#o.changed()
  }

  /** Tells of the file of `result`, opened only when the library does not know it. */
  async #lookAt(result: Made, dir: string): Promise<Found> {
    const { asset, width, height, duration } = result.media
    const path = join(dir, ASSETS, asset)
    const hash = asset.slice(0, 64)
    const kind = kindOf(result.media)
    const { format, bytes } = this.#o.index().get<FileBytes>('SELECT format, bytes FROM file WHERE hash = ?', hash) ?? {
      format: (await formatAt(path)) ?? extname(asset).slice(1),
      bytes: (await stat(path)).size,
    }
    // The size of a sound is that of the strip its card shows.
    const shape = kind === 'audio' ? {} : { width, height }
    return {
      result,
      file: { hash, format, bytes, kind, ...shape, ...(duration === undefined ? {} : { duration }) },
      added: result.made.at ?? Math.round((await stat(path)).mtimeMs),
    }
  }

  #enter(project: number, { result, file, added }: Found): void {
    const index = this.#o.index()
    const {
      id,
      node,
      media: { asset },
      name,
      made,
      liked,
    } = result
    const { recipe, seed = null, provenance } = made
    const changed = index.get<{ key: number }>(
      `INSERT INTO result (id, project, node, asset, kind, file, name, by_name, recipe, model, seed, liked, added)
        VALUES ($id, $project, $node, $asset, $kind, $file, $name, sort_key($name), $recipe, $model, $seed, $liked, $added)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, by_name = excluded.by_name, recipe = excluded.recipe,
          model = excluded.model, seed = excluded.seed, liked = excluded.liked, added = excluded.added
        WHERE (name, recipe, model, seed, liked, added)
          IS NOT (excluded.name, excluded.recipe, excluded.model, excluded.seed, excluded.liked, excluded.added)
        RETURNING key`,
      {
        id,
        project,
        node,
        asset,
        kind: file.kind,
        file: enterFile(index, file, added).key,
        name,
        recipe: JSON.stringify(recipe),
        model: provenance?.models.find((used) => used.kind === 'model')?.name ?? null,
        seed,
        liked: Number(liked),
        added,
      },
    )
    if (!changed) return
    const models = provenance?.models.map((used) => used.name) ?? [recipe.model]
    const text = folded([name, keptOf(recipe.prompt), ...models, String(seed ?? '')].filter(Boolean).join('\n'))
    index.run('INSERT OR REPLACE INTO result_text (rowid, text) VALUES (?, ?)', changed.key, text)
  }

  /** Forgets the projects other than `ids`. */
  async #leave(ids: string[]): Promise<void> {
    const index = this.#o.index()
    const gone = index.all<{ key: number; id: string }>(
      'SELECT key, id FROM project WHERE id NOT IN (SELECT value FROM json_each(?))',
      JSON.stringify(ids),
    )
    for (const { key, id } of gone) {
      await this.#drop('project = ?', key)
      index.run('DELETE FROM project WHERE key = ?', key)
      this.#dirs.delete(id)
    }
  }

  /** Forgets the results that `where`, a condition with its parameters, tells. */
  async #drop(where: string, ...params: (string | number)[]): Promise<void> {
    const index = this.#o.index()
    const results = index.all<{ key: number; file: number }>(`SELECT key, file FROM result WHERE ${where}`, ...params)
    for (let from = 0; from < results.length; from += BATCH) {
      const some = results.slice(from, from + BATCH)
      const keys = JSON.stringify(some.map((result) => result.key))
      index.transaction(() => {
        index.run('DELETE FROM result_text WHERE rowid IN (SELECT value FROM json_each(?))', keys)
        index.run('DELETE FROM result WHERE key IN (SELECT value FROM json_each(?))', keys)
        const files = some.map((result) => result.file)
        this.#o.dropped(dropUnused(index, files))
      })
      await nextTurn()
    }
  }
}
