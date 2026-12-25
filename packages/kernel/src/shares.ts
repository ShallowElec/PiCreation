/**
 * Read-only share links. A share is a snapshot of some pictures (their names and the files they showed when shared)
 * with a key of its own: whoever has the link sees those pictures and can like them, and reaches nothing else of the
 * kernel. Viewers' likes and the number of visits live on the share, not in the project. Shares are kept per project
 * in the data folder, `shares/<hash of the project folder>.json`, and are served whatever project is open.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import { writeAtomic } from './project'
import { TRASH } from './projects'
import type { ShareInfo, ShareView } from './shared/delivery'
import { MEDIA_ID } from './shared/mediaId'
import { KernelError } from './shared/rpc'

const recordSchema = z.object({
  id: z.string(),
  key: z.string(),
  title: z.string(),
  created: z.number(),
  views: z.number(),
  pictures: z.array(z.object({ name: z.string(), asset: z.string().regex(MEDIA_ID), width: z.number(), height: z.number() })),
  /** By picture index, then by viewer id: the viewer's name, if they gave one, and when they liked it. */
  likes: z.record(z.string(), z.record(z.string(), z.object({ name: z.string().optional(), at: z.number() }))),
})
type Share = z.infer<typeof recordSchema>
const fileSchema = z.object({ project: z.string(), shares: z.array(recordSchema) })

/** A viewer is a random id their browser keeps; it only tells one viewer's like from another's. */
const VIEWER = /^[A-Za-z0-9_-]{8,64}$/

const token = (bytes: number) => randomBytes(bytes).toString('base64url')

export class Shares {
  readonly #dir: string
  readonly #changed: (project: string) => void
  /** By project folder. */
  readonly #projects = new Map<string, Share[]>()
  readonly #saving = new Map<string, Promise<void>>()

  /** `changed` hears the project whose shares changed: one made, revoked, viewed or liked. */
  constructor(dir: string, changed: (project: string) => void) {
    this.#dir = dir
    this.#changed = changed
  }

  /** Reads the shares kept so far. A damaged file is reported and left alone; its links stop working. */
  async load(): Promise<void> {
    await mkdir(this.#dir, { recursive: true })
    for (const file of await readdir(this.#dir)) {
      if (!file.endsWith('.json')) continue
      try {
        const kept = fileSchema.parse(JSON.parse(await readFile(join(this.#dir, file), 'utf8')))
        this.#projects.set(kept.project, kept.shares)
      } catch (error) {
        console.warn(`[shares] could not read ${file}:`, error)
      }
    }
  }

  #save(project: string): Promise<void> {
    const file = join(this.#dir, `${createHash('sha256').update(project).digest('hex').slice(0, 16)}.json`)
    const data = JSON.stringify({ project, shares: this.#projects.get(project) ?? [] }, null, 2)
    const saved = (this.#saving.get(project) ?? Promise.resolve()).then(() => writeAtomic(file, data))
    this.#saving.set(
      project,
      saved.catch(() => undefined),
    )
    this.#changed(project)
    return saved
  }

  /** Makes a share of `pictures` of the project in `project`. */
  async create(project: string, title: string, pictures: Share['pictures']): Promise<ShareInfo> {
    const share: Share = { id: token(9), key: token(24), title, created: Date.now(), views: 0, pictures, likes: {} }
    this.#projects.set(project, [...(this.#projects.get(project) ?? []), share])
    await this.#save(project)
    return info(share)
  }

  /** The project's shares, newest first. */
  list(project: string): ShareInfo[] {
    return (this.#projects.get(project) ?? []).map(info).reverse()
  }

  /**
   * Gives the project now in `to` the shares of the one that was in `from`, which moved there: their links show its
   * pictures from there, and its share card lists them.
   */
  async move(from: string, to: string): Promise<void> {
    const moving = this.#projects.get(from)
    if (!moving?.length) return
    // A move may be replayed after its destination was kept but its source was not yet cleared. The destination has
    // the newer viewers' activity in that case, so its copy of a share wins.
    const there = this.#projects.get(to) ?? []
    const known = new Set(there.map((share) => share.id))
    this.#projects.set(to, [...there, ...moving.filter((share) => !known.has(share.id))])
    this.#projects.delete(from)
    // Kept under `to` before they are gone from `from`, so a stop between the two loses none.
    await this.#save(to)
    await this.#save(from)
  }

  /** Ends every share of the project that was in `project`, which is gone for good. */
  async drop(project: string): Promise<void> {
    if (!this.#projects.get(project)?.length) return
    this.#projects.delete(project)
    await this.#save(project)
  }

  /** Ends a share: its link stops working at once. */
  async revoke(project: string, id: string): Promise<void> {
    const shares = this.#projects.get(project) ?? []
    if (!shares.some((s) => s.id === id)) throw new KernelError('not-found', '没有这个分享')
    this.#projects.set(
      project,
      shares.filter((s) => s.id !== id),
    )
    await this.#save(project)
  }

  /** The share `id` when `key` is its key; null for anything else, one revoked or of a project in the trash included. */
  open(id: string, key: string): Access | null {
    for (const [project, shares] of this.#projects) {
      const share = shares.find((s) => s.id === id)
      if (!share || basename(dirname(project)) === TRASH) continue
      const given = Buffer.from(key)
      const own = Buffer.from(share.key)
      if (given.length !== own.length || !timingSafeEqual(given, own)) return null
      return new Access(share, project, () => this.#save(project))
    }
    return null
  }
}

const info = (s: Share): ShareInfo => ({
  id: s.id,
  key: s.key,
  title: s.title,
  created: s.created,
  views: s.views,
  pictures: s.pictures.map((p, i) => ({
    name: p.name,
    asset: p.asset,
    likes: Object.values(s.likes[i] ?? {}).map((l) => (l.name ? { name: l.name } : {})),
  })),
})

/** What a share's key opens: its pictures, its view, and liking. */
export class Access {
  readonly #share: Share
  readonly #project: string
  readonly #save: () => Promise<void>

  constructor(share: Share, project: string, save: () => Promise<void>) {
    this.#share = share
    this.#project = project
    this.#save = save
  }

  /** What viewer `viewer` sees; `liked` says which pictures they liked. */
  view(viewer: string): ShareView {
    const s = this.#share
    return {
      title: s.title,
      created: s.created,
      pictures: s.pictures.map((p, i) => {
        const likes = s.likes[i] ?? {}
        return { name: p.name, width: p.width, height: p.height, likes: Object.keys(likes).length, liked: viewer in likes }
      }),
    }
  }

  /** Counts one visit to the share page. */
  visit(): Promise<void> {
    this.#share.views++
    return this.#save()
  }

  /** The file of picture `index` and its asset id, or null when the share has no such picture. */
  picture(index: number): { asset: string; path: string } | null {
    const p = this.#share.pictures[index]
    return p ? { asset: p.asset, path: join(this.#project, 'assets', p.asset) } : null
  }

  /** Records that `viewer` likes picture `index`, or no longer does; a name, when given, is kept with the like. */
  like(index: number, viewer: string, liked: boolean, name?: string): Promise<void> {
    if (!this.#share.pictures[index]) throw new Error('no such picture')
    if (!VIEWER.test(viewer)) throw new Error('a viewer id is 8–64 letters, digits, - or _')
    const likes = { ...this.#share.likes[index] }
    const trimmed = name?.trim().slice(0, 40)
    if (liked) likes[viewer] = { ...(trimmed ? { name: trimmed } : {}), at: Date.now() }
    else delete likes[viewer]
    this.#share.likes = { ...this.#share.likes, [index]: likes }
    return this.#save()
  }
}
