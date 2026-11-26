/**
 * The kernel's side of the `exporters` contributions: writing a picture's recipe into its file through the first
 * exporter of a plugin turned on that takes the file's type (the built-in ones are `plugins/formats-basic`). The writers
 * run in their plugin's process and exchange files by path; the kernel only picks one and puts its file in place.
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExportMeta } from '@picreation/plugin-api'
import type { Contributions } from './contributions'

export interface ImageFormatsDeps {
  contributions: Pick<Contributions, 'list'>
  /** Calls `method` of a target that plugin `plugin` registered in its process. */
  invoke(plugin: string, target: string, method: string, args: unknown[]): Promise<unknown>
}

export class ImageFormats {
  readonly #d: ImageFormatsDeps

  constructor(deps: ImageFormatsDeps) {
    this.#d = deps
  }

  #exporterFor(mime: string) {
    return this.#d.contributions.list('exporters', { enabled: true }).find((e) => e.data.mime.includes(mime))
  }

  /**
   * Rewrites the picture in `file`, of type `mime`, with `meta` inside; leaves it as it is when no exporter takes the
   * type. The exporter writes a file beside it, which replaces it only once whole, so a writer that fails midway leaves
   * the picture as it was.
   */
  async embedFile(file: string, mime: string, meta: ExportMeta): Promise<void> {
    const exporter = this.#exporterFor(mime)
    if (!exporter) return
    const to = `${file}.${randomUUID()}.tmp`
    try {
      await this.#d.invoke(exporter.plugin, `exporter:${exporter.id}`, 'embed', [file, to, mime, meta])
      await rename(to, file)
    } finally {
      await rm(to, { force: true })
    }
  }

  /** `bytes`, a picture of type `mime`, with `meta` inside; the same bytes when no exporter takes the type. */
  async embed(bytes: Uint8Array, mime: string, meta: ExportMeta): Promise<Uint8Array> {
    if (!this.#exporterFor(mime)) return bytes
    const dir = await mkdtemp(join(tmpdir(), 'picreation-embed-'))
    try {
      const file = join(dir, 'picture')
      await writeFile(file, bytes)
      await this.embedFile(file, mime, meta)
      return await readFile(file)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
}
