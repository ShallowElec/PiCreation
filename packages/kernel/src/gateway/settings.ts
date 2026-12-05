/**
 * How the server runs, as its owner sets it in 成员 › 服务器, in `<root>/server.json`: what the owner saved there wins
 * over what `serve` was started with, which is the default until they do. The gateway is its only writer.
 */
import { readFile } from 'node:fs/promises'
import { writeAtomic } from '../project'
import type { ServerSettings } from '../shared/gateway'

export class Settings {
  readonly #file: string
  #settings: ServerSettings

  /** `defaults` are what `serve` was started with. */
  constructor(file: string, defaults: ServerSettings) {
    this.#file = file
    this.#settings = defaults
  }

  async load(): Promise<void> {
    const text = await readFile(this.#file, 'utf8').catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    })
    if (text !== null) this.#settings = { ...this.#settings, ...(JSON.parse(text) as Partial<ServerSettings>) }
  }

  get(): ServerSettings {
    return this.#settings
  }

  async save(settings: ServerSettings): Promise<void> {
    await writeAtomic(this.#file, JSON.stringify(settings, null, 2), 0o600)
    this.#settings = settings
  }
}
