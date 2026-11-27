/**
 * What the user allowed each plugin they installed: `<data>/trust.json`, `{[id]: {version, capabilities, host, at}}`,
 * kept apart from the preferences, which pages change. `host` says whether the user allowed host code, which is not a
 * capability but runs with the user's rights. Only `grant` adds a record, and only the admin channel's
 * `plugins.consent` calls that, after the user confirmed natively or in a terminal; `revoke` drops one when the plugin
 * is removed. Built-in plugins and `--plugins` folders are trusted without a record: the plugin manager never asks
 * this about them, only about a catalog copy that replaces a built-in one.
 */
import { readFile } from 'node:fs/promises'
import { addedCapabilities, capabilitiesSchema, capabilityLines, type CapabilityLine, type Manifest } from '@picreation/plugin-api'
import { z } from 'zod'
import { writeAtomic } from './project'

const recordsSchema = z.record(
  z.string(),
  z.strictObject({ version: z.string(), capabilities: capabilitiesSchema, host: z.boolean(), at: z.number() }),
)

type Records = z.output<typeof recordsSchema>

/** What the user is asked to allow: capabilities, and whether the plugin's host code is asked for. */
export interface Asked {
  capabilities: CapabilityLine[]
  host: boolean
}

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
   * and its host code when nothing was allowed yet (no capabilities for a plugin that declares none, which still
   * runs), and afterwards only what the manifest adds to what was allowed, host code among it. A narrower manifest
   * keeps the consent. `bundled` is the built-in plugin a newer copy from the catalog replaces: what it declares
   * counts as allowed until the user allows the copy.
   */
  needsConsent(manifest: Pick<Manifest, 'id' | 'capabilities' | 'host'>, bundled?: Pick<Manifest, 'capabilities' | 'host'>): Asked | null {
    const record =
      this.#loaded()[manifest.id] ?? (bundled && { capabilities: bundled.capabilities ?? {}, host: bundled.host !== undefined })
    const capabilities = manifest.capabilities ?? {}
    const host = manifest.host !== undefined
    if (!record) return { capabilities: capabilityLines(capabilities), host }
    const added = { capabilities: capabilityLines(addedCapabilities(record.capabilities, capabilities)), host: host && !record.host }
    return added.capabilities.length || added.host ? added : null
  }

  /** Whether the user allowed some version of plugin `id` before. */
  known(id: string): boolean {
    return id in this.#loaded()
  }

  /** Records that the user allowed `manifest`'s capabilities and host code as they are now. */
  async grant(manifest: Manifest, at = Date.now()): Promise<void> {
    const record = { version: manifest.version, capabilities: manifest.capabilities ?? {}, host: manifest.host !== undefined, at }
    await this.#write({ ...this.#loaded(), [manifest.id]: record })
  }

  /** Forgets what the user allowed plugin `id`, so a later install under that id, from whoever, is asked about anew. */
  async revoke(id: string): Promise<void> {
    if (!this.known(id)) return
    const { [id]: _, ...rest } = this.#loaded()
    await this.#write(rest)
  }

  async #write(next: Records): Promise<void> {
    await writeAtomic(this.#file, JSON.stringify(next, null, 2), 0o600)
    this.#records = next
  }

  #loaded(): Records {
    if (!this.#records) throw new Error('Trust.load must finish first')
    return this.#records
  }
}
