/**
 * What the owner of a server charges the people using its worker for an hour of its GPU, kept in `<data>/gpu-rate.json`:
 * their price, which their kernels weigh each run by and charge it at, not what the owner pays for the machine.
 */
import { readFile } from 'node:fs/promises'
import type { Cost } from '@picreation/plugin-api'
import { writeAtomic } from './project'
import { rateSchema } from './shared/calls/worker'

export class GpuRate {
  readonly #file: string
  readonly #changed: () => void
  #rate: Cost | null = null
  /** This process's changes, one after the other, so the file ends as the last one set. */
  #writing: Promise<unknown> = Promise.resolve()

  /** `changed` hears each change once it is kept, as the kernels on the server then price their runs anew. */
  constructor(file: string, changed: () => void) {
    this.#file = file
    this.#changed = changed
  }

  async load(): Promise<void> {
    const text = await readFile(this.#file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (text === null) return
    try {
      this.#rate = rateSchema.nullable().parse(JSON.parse(text))
    } catch (error) {
      throw new Error(`${this.#file} does not hold a GPU rate: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
  }

  /** The price of a GPU hour; null while the GPU is free. */
  get(): Cost | null {
    return this.#rate
  }

  set(rate: Cost | null): Promise<void> {
    const set = this.#writing.then(async () => {
      await writeAtomic(this.#file, JSON.stringify(rate), 0o600)
      this.#rate = rate
      this.#changed()
    })
    this.#writing = set.catch(() => undefined)
    return set
  }
}
