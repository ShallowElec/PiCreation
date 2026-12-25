// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- plugin tests reach this source without the kernel's tsconfig.
/// <reference path="./pem.d.ts" />

/**
 * The plugin catalog the repository publishes (`.github/scripts/plugins/pack.mjs`): each plugin's version and its
 * archive pinned by SHA-256, and the block list. It is signed with Ed25519 and checked against the
 * public key in `catalog-public-key.pem`, so a mirror cannot change a byte of it or of an archive it pins. A mirror can
 * still withhold a newer catalog, and with it a block, by serving the one in use; so the origin is asked first, and the
 * mirrors only when it cannot be reached. The last good copy is kept as `<data>/catalog.json` with its signature in
 * `catalog.json.sig`, so the block list holds at start and offline.
 */
import { createPublicKey, verify, type KeyObject } from 'node:crypto'
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { manifestSchema, satisfiesCaret } from '@picreation/plugin-api'
import { z } from 'zod'
import catalogPublicKey from './catalog-public-key.pem?raw'
import { sha256Of } from './download'
import type { Net } from './net/service'
import { writeAtomic } from './project'

/** Where the publish workflow puts the catalog: the rolling release `plugins`. */
export const CATALOG_URL = 'https://github.com/ShallowElec/PiCreation/releases/download/plugins/catalog.json'
const REFRESH_MS = 6 * 60 * 60 * 1000

const entrySchema = z.object({
  id: manifestSchema.shape.id,
  name: manifestSchema.shape.name,
  version: manifestSchema.shape.version,
  license: manifestSchema.shape.license,
  description: manifestSchema.shape.description,
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Absolute, or relative to the catalog's own address. */
  url: z.string().min(1),
})

const catalogSchema = z.object({
  schemaVersion: z.literal(1),
  generated: z.iso.datetime(),
  plugins: z.array(entrySchema),
  blocked: z.array(
    z.object({
      id: manifestSchema.shape.id,
      /** Every version, one version, or a caret range. */
      versions: z.string().regex(/^(\*|\^?\d+\.\d+\.\d+)$/),
      reason: z.string().min(1),
    }),
  ),
})

export type CatalogEntry = z.output<typeof entrySchema>
type Catalog = z.output<typeof catalogSchema>

export interface PluginCatalogOptions {
  /** Where the last good copy is kept, with its signature in `<file>.sig`. */
  file: string
  /** The catalog's URL, or the path of a catalog.json on this machine; its signature is beside it, `.sig` appended. */
  source: string
  /** The PEM public key catalogs are checked with; the one in catalog-public-key.pem unless a test passes its own. */
  publicKey?: string
  net: Pick<Net, 'fetch' | 'download'>
  log(level: 'warn' | 'error', message: string): void
  /** A newer catalog was taken, whose block list may stop plugins or let them run again. */
  changed(): void
}

/** Whether a block list entry's `versions`, `*`, a version or a caret range, covers `version`. */
function covers(versions: string, version: string): boolean {
  return versions === '*' || versions === version || (versions.startsWith('^') && satisfiesCaret(versions, version))
}

export class PluginCatalog {
  readonly #o: PluginCatalogOptions
  readonly #key: KeyObject
  /** The catalog's address; archive URLs are read relative to it. */
  readonly #base: URL
  #catalog: Catalog | null = null
  #timer: NodeJS.Timeout | undefined

  constructor(options: PluginCatalogOptions) {
    this.#o = options
    this.#key = createPublicKey(options.publicKey ?? catalogPublicKey)
    this.#base = /^[a-z][a-z0-9+.-]*:\/\//i.test(options.source) ? new URL(options.source) : pathToFileURL(resolve(options.source))
  }

  /** Reads the last good copy; one that is missing or no longer checks out leaves no catalog until a refresh. */
  async load(): Promise<void> {
    let bytes: Buffer
    let signature: string
    try {
      ;[bytes, signature] = await Promise.all([readFile(this.#o.file), readFile(`${this.#o.file}.sig`, 'utf8')])
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    try {
      this.#catalog = this.#checked(bytes, signature)
    } catch (error) {
      this.#o.log(
        'warn',
        `the saved plugin catalog ${this.#o.file} was not used: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  /** Reads the catalog now, then every 6 hours. */
  start(): void {
    // Nothing awaits these; a rejection left unhandled would end the kernel.
    const tick = () =>
      this.refresh().catch((error: unknown) =>
        this.#o.log('error', `could not refresh the plugin catalog: ${error instanceof Error ? error.message : String(error)}`),
      )
    void tick()
    this.#timer = setInterval(() => void tick(), REFRESH_MS).unref()
  }

  close(): void {
    clearInterval(this.#timer)
  }

  /**
   * Reads the catalog and takes it when it checks out and is newer than the one in use. Otherwise the one in use stays,
   * and the log says why: a warning when it could not be read, an error when what was read is not the publisher's.
   */
  async refresh(): Promise<void> {
    const url = this.#base.href
    let bytes: Buffer
    let signature: string
    try {
      ;[bytes, signature] = await this.#read()
    } catch (error) {
      this.#o.log('warn', `could not read the plugin catalog ${url}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    let next: Catalog
    try {
      next = this.#checked(bytes, signature)
    } catch (error) {
      this.#o.log('error', `the plugin catalog ${url} was refused: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (next.generated === this.#catalog?.generated) return
    try {
      await mkdir(dirname(this.#o.file), { recursive: true })
      await writeAtomic(`${this.#o.file}.sig`, signature)
      await writeAtomic(this.#o.file, bytes)
    } catch (error) {
      // Its block list applies all the same until the kernel stops; only the next start goes without it.
      this.#o.log(
        'error',
        `could not keep the plugin catalog in ${this.#o.file}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    this.#catalog = next
    this.#o.changed()
  }

  /** When the catalog in use was made; undefined while there is none. */
  generated(): string | undefined {
    return this.#catalog?.generated
  }

  entries(): CatalogEntry[] {
    return this.#catalog?.plugins ?? []
  }

  entry(id: string): CatalogEntry | undefined {
    return this.#catalog?.plugins.find((p) => p.id === id)
  }

  /** Why version `version` of plugin `id` is blocked, or undefined when it is not. */
  blocked(id: string, version: string): string | undefined {
    return this.#catalog?.blocked.find((b) => b.id === id && covers(b.versions, version))?.reason
  }

  /** Fetches `entry`'s archive to `target`, refusing, and keeping nothing of, bytes whose SHA-256 is not the catalog's. */
  async download(entry: CatalogEntry, target: string, signal = new AbortController().signal): Promise<void> {
    const url = new URL(entry.url, this.#base)
    if (url.protocol !== 'file:') {
      await this.#o.net.download({ urls: [url.href], size: entry.size, sha256: entry.sha256, target }, signal, () => {})
      return
    }
    await copyFile(fileURLToPath(url), target)
    if ((await sha256Of(target)) !== entry.sha256) {
      await rm(target, { force: true })
      throw new Error(`插件包 ${url.href} 的 SHA-256 与插件目录不符`)
    }
  }

  /** The catalog in `bytes` when `signature` is its publisher's and it is not older than the one in use; throws otherwise. */
  #checked(bytes: Buffer, signature: string): Catalog {
    if (!verify(null, bytes, this.#key, Buffer.from(signature.trim(), 'base64'))) throw new Error('its signature does not verify')
    const catalog = catalogSchema.parse(JSON.parse(bytes.toString('utf8')))
    // A mirror could replay an older catalog, signed all the same, from before a plugin was blocked.
    if (this.#catalog && Date.parse(catalog.generated) < Date.parse(this.#catalog.generated)) {
      throw new Error(`it was made ${catalog.generated}, before the one in use (${this.#catalog.generated})`)
    }
    return catalog
  }

  /** The catalog's bytes and its signature, from the origin, or from a mirror when the origin cannot be reached. */
  async #read(): Promise<[Buffer, string]> {
    const base = this.#base
    if (base.protocol === 'file:') {
      const file = fileURLToPath(base)
      return Promise.all([readFile(file), readFile(`${file}.sig`, 'utf8')])
    }
    try {
      return await this.#pair(false)
    } catch (origin) {
      try {
        return await this.#pair(true)
      } catch (mirrors) {
        const text = (e: unknown) => (e instanceof Error ? e.message : String(e))
        throw new Error(`${text(origin)}; through the mirrors: ${text(mirrors)}`, { cause: mirrors })
      }
    }
  }

  /**
   * The catalog and its signature, both from the origin or both through the mirrors. Net takes each from the first
   * source that answers, which is the same one unless it fails in between; a pair from two sources a publish apart does
   * not verify, and the next refresh asks again.
   */
  async #pair(mirrors: boolean): Promise<[Buffer, string]> {
    const fetched = async (url: string) => {
      const response = await this.#o.net.fetch(url, { mirrors })
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error(`HTTP ${response.status}`)
      }
      return Buffer.from(await response.arrayBuffer())
    }
    const url = this.#base.href
    return Promise.all([fetched(url), fetched(`${url}.sig`).then((b) => b.toString('utf8'))])
  }
}
