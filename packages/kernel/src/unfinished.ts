/**
 * What the kernel is still writing into a folder of the person's, such as an export or a project being unpacked. Each has
 * a hidden name of its own there, noted in the data folder until it is done, so that a kernel that was killed meanwhile
 * leaves no file that looks whole, and the next one takes away what it left there and nothing else.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { folderThere, namesIn } from './project'
import { messageOf } from './shared/reason'

const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const pathOf = (parent: string, id: string) => join(parent, `.picreation-${id}`)

export class Unfinished {
  readonly #notes: string
  readonly #warn: (message: string) => void
  readonly #now = new Set<string>()

  /** Notes are kept in the folder `notes`, which is this kernel's alone. */
  constructor(notes: string, warn: (message: string) => void) {
    this.#notes = notes
    this.#warn = warn
  }

  /**
   * Has `work` write at the path it is given, a new one in the folder `parent`, and move what it made to its place.
   * What is still at that path once it ends is removed.
   */
  async in<T>(parent: string, work: (path: string) => Promise<T>): Promise<T> {
    const id = randomUUID()
    this.#now.add(id)
    try {
      // On a full disk of the app's own an export to another disk still goes, which may be how room is made.
      await mkdir(this.#notes, { recursive: true })
        .then(() => writeFile(join(this.#notes, id), parent))
        .catch((error: unknown) => this.#warn(`could not note what is being written in ${parent}: ${messageOf(error)}`))
      return await work(pathOf(parent, id))
    } finally {
      await this.#remove(parent, id)
      this.#now.delete(id)
    }
  }

  /** Removes what a kernel before this one left; what is on a disk that is away now waits for a later start. */
  async clear(): Promise<void> {
    for (const id of await namesIn(this.#notes)) {
      if (!ID.test(id) || this.#now.has(id)) continue
      try {
        const parent = await readFile(join(this.#notes, id), 'utf8')
        if (await folderThere(parent)) await this.#remove(parent, id)
      } catch (error) {
        this.#warn(`could not clear what note ${id} is of: ${messageOf(error)}`)
      }
    }
  }

  async #remove(parent: string, id: string): Promise<void> {
    await rm(pathOf(parent, id), { recursive: true, force: true, maxRetries: 3 })
      .then(() => rm(join(this.#notes, id), { force: true }))
      .catch((error: unknown) => this.#warn(`could not remove ${pathOf(parent, id)}: ${messageOf(error)}`))
  }
}
