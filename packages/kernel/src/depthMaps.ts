/**
 * The depth maps read from a project's pictures, which a layout that is a photo is followed by (`readsDepth`). Reading one
 * takes an engine seconds, so each picture is read once: its map is a file of assets/ like any picture's, and depth.json
 * beside project.json says which. Neither is in the document, as both can be made again.
 */
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { writeAtomic, type Project } from './project'
import { MEDIA_ID } from './shared/mediaId'
import { KernelError } from './shared/rpc'

const asset = z.string().regex(MEDIA_ID)

export class DepthMaps {
  readonly #project: Project
  readonly #file: string
  /** Each picture's map, both by their assets, as the file has them; read at the first use. */
  #maps: Promise<Map<string, string>> | undefined
  readonly #making = new Map<string, Promise<string>>()
  readonly #closing = new AbortController()
  #saving = Promise.resolve()

  constructor(project: Project) {
    this.#project = project
    this.#file = join(project.dir, 'depth.json')
  }

  /** The map of `picture`, when it was made and its file is still there. */
  async known(picture: string): Promise<string | undefined> {
    const map = (await this.#read()).get(picture)
    const path = map === undefined ? null : this.#project.assetPath(map)
    if (path === null) return undefined
    return stat(path).then(
      () => map,
      () => undefined,
    )
  }

  /** The map of `picture`: the one it has, or the one `make` stores, asked for once however many ask meanwhile. */
  of(picture: string, make: (signal: AbortSignal) => Promise<string>): Promise<string> {
    const making = this.#making.get(picture) ?? this.#make(picture, make).finally(() => this.#making.delete(picture))
    this.#making.set(picture, making)
    return making
  }

  async #make(picture: string, make: (signal: AbortSignal) => Promise<string>): Promise<string> {
    const known = await this.known(picture)
    if (known) return known
    const { signal } = this.#closing
    signal.throwIfAborted()
    const map = await make(signal)
    // The project may be open again, or its folder elsewhere, once this session of it has closed.
    signal.throwIfAborted()
    const maps = await this.#read()
    maps.set(picture, map)
    // One after another, each with all there are, so an older list never lands after a newer one.
    const saved = this.#saving.then(() => writeAtomic(this.#file, JSON.stringify(Object.fromEntries(maps))))
    this.#saving = saved.catch(() => undefined)
    await saved
    return map
  }

  /** The maps of `pictures`, which are used as long as those are. */
  async mapsOf(pictures: ReadonlySet<string>): Promise<string[]> {
    return [...(await this.#read())].flatMap(([picture, map]) => (pictures.has(picture) ? [map] : []))
  }

  /** Stops what is being read, and waits for it to end. */
  async close(): Promise<void> {
    this.#closing.abort(new KernelError('unavailable', '没有打开的项目'))
    await Promise.allSettled(this.#making.values())
  }

  /** A list that is missing or damaged is an empty one: its maps are read again. */
  #read(): Promise<Map<string, string>> {
    return (this.#maps ??= readFile(this.#file, 'utf8')
      .then((text) => new Map(Object.entries(z.record(asset, asset).parse(JSON.parse(text)))))
      .catch(() => new Map<string, string>()))
  }
}
