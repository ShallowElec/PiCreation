/**
 * What the user allowed each plugin they installed: `<data>/trust.json`, `{[id]: {version, capabilities, at}}`, kept
 * apart from the preferences, which pages change. Only `grant` writes it, and only the admin channel's
 * `plugins.consent` calls that, after the user confirmed natively or in a terminal. Built-in plugins and `--plugins`
 * folders are trusted without a record: the plugin manager never asks this about them.
 */
import { readFile } from 'node:fs/promises'
import { addedCapabilities, capabilitiesSchema, capabilityLines, type CapabilityLine, type Manifest } from '@picreation/plugin-api'
import { z } from 'zod'
import { writeAtomic } from './project'

const recordsSchema = z.record(z.string(), z.strictObject({ version: z.string(), capabilities: capabilitiesSchema, at: z.number() }))

type Records = z.output<typeof recordsSchema>

export class Trust {
  readonly #file: string
  readonly #warn: (message: string) => void
  #records: Records | undefined

  /** `warn` hears why the file could not be read; every installed plugin then waits for consent again. */
  constructor(file: string, warn: (message: string) => void) {
    this.#file = file
    this.#warn = warn
  }

  /** Reads the records once; later calls keep what is in memory, which `grant` keeps in step with the file. */
  async load(): Promise<void> {
    if (this.#records) return
    let text: string
    try {
      text = await readFile(this.#file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      this.#records = {}
      return
    }
    try {
      this.#records = recordsSchema.parse(JSON.parse(text))
    } catch (error) {
      // Failing closed: a record that cannot be read allows nothing, and the user is asked again.
      this.#warn(
        `could not read ${this.#file}, so installed plugins wait for consent again: ${error instanceof Error ? error.message : String(error)}`,
      )
      this.#records = {}
    }
  }

  /**
   * What the user must allow before `manifest`'s plugin runs, or null when their consent stands: every capability
   * when nothing was allowed yet (empty for a plugin that declares none, which still runs code), and afterwards only
   * what the manifest adds to what was allowed. A narrower manifest keeps the consent.
   */
  needsConsent(manifest: Manifest): CapabilityLine[] | null {
    const record = this.#loaded()[manifest.id]
    const capabilities = manifest.capabilities ?? {}
    if (!record) return capabilityLines(capabilities)
    const added = capabilityLines(addedCapabilities(record.capabilities, capabilities))
    return added.length ? added : null
  }

  /** Whether the user allowed some version of plugin `id` before. */
  known(id: string): boolean {
    return id in this.#loaded()
  }

  /** Records that the user allowed `manifest`'s capabilities as they are now. */
  async grant(manifest: Manifest, at = Date.now()): Promise<void> {
    const next = { ...this.#loaded(), [manifest.id]: { version: manifest.version, capabilities: manifest.capabilities ?? {}, at } }
    await writeAtomic(this.#file, JSON.stringify(next, null, 2), 0o600)
    this.#records = next
  }

  #loaded(): Records {
    if (!this.#records) throw new Error('Trust.load must finish first')
    return this.#records
  }
}
