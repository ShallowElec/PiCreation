/**
 * The kernel's side of the `exporters` and `importers` contributions: writing a picture's recipe into its file through
 * the first exporter of a plugin turned on that takes the file's type, and reading it back through the importers that
 * take it (the built-in ones are `plugins/formats-basic`). Writers and readers run in their plugin's process and
 * exchange files by path; the kernel only picks them and puts a written file in place. A file brought in without a
 * picture, such as a workflow, is read the same way, from a copy the kernel writes for each importer.
 */
import { copyFile, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { ExportMeta } from '@picreation/plugin-api'
import type { Contributions } from './contributions'
import type { RequestFolders } from './requestFolders'
import type { Contribution } from './shared/api'
import { KernelError } from './shared/rpc'

/**
 * `name`, as a page sent it, as the name of a file the kernel writes on any system it runs on: without its folders, so it
 * stays in the folder it is written to, with `_` for what Windows refuses in a name, and from its end, which holds its
 * type, short enough for any file system.
 */
function fileName(name: string): string {
  // Characters are swapped before folders are cut, and the cut spans lines, so none of them can hide a folder from it.
  const swapped = [...name].map((c) => ('<>:"|?*'.includes(c) || c.charCodeAt(0) < 32 ? '_' : c)).join('')
  const chars = [...swapped.replace(/^[\s\S]*[\\/]/, '')]
  while (Buffer.byteLength(chars.join('')) > 200) chars.shift()
  const named = chars.join('')
  return named === '' || named === '.' || named === '..' ? 'imported' : named
}

export interface ImageFormatsDeps {
  contributions: Pick<Contributions, 'list'>
  /** Calls `method` of a target that plugin `plugin` registered in its process. */
  invoke(plugin: string, target: string, method: string, args: unknown[]): Promise<unknown>
  warn(message: string): void
  /** Where an exporter's or importer's call gets its folder, in its plugin's folder of calls under `root`. */
  requests: Pick<RequestFolders, 'folder' | 'root'>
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
   * type. The exporter writes the file it makes beside a copy, which replaces the picture only once whole, so a writer
   * that fails midway leaves the picture as it was. The file must be on the file system of the folders of calls, as
   * the outputs of a backend are.
   */
  async embedFile(file: string, mime: string, meta: ExportMeta): Promise<void> {
    const exporter = this.#exporterFor(mime)
    if (exporter)
      await this.#through(
        exporter,
        mime,
        meta,
        (picture) => copyFile(file, picture),
        (written) => rename(written, file),
      )
  }

  /**
   * What `use` makes of the first answer it takes from the importers for `mime`, asked in their order, with the id of
   * the plugin that answered, and the `name` that plugin gives the importer; null when none has one. `use` throws for
   * an answer that is not well formed. An importer that fails or answers so is passed over, since a picture without its
   * recipe still imports; the log says why. With `plugin`, only that plugin's importers are asked.
   */
  read<T>(
    file: string,
    mime: string,
    use: (found: unknown, plugin: string) => T | null,
    plugin?: string,
  ): Promise<{ value: T; by: string } | null> {
    return this.#first(mime, use, (_, ask) => ask(file), plugin)
  }

  /**
   * `read` for `text`, a file brought in without a picture, such as a workflow, which came named `name`: each importer
   * reads a copy in a folder of its plugin's calls, under that name, which may be all that tells what the file is.
   */
  async readText<T>(
    text: string,
    name: string,
    mime: string,
    use: (found: unknown, plugin: string) => T | null,
    plugin?: string,
  ): Promise<{ value: T; by: string } | null> {
    const named = this.#named(name)
    return this.#first(mime, use, (by, ask) => this.#copied(by, named, (file) => writeFile(file, text), ask), plugin)
  }

  /**
   * What importer `importer` of plugin `plugin` answers for `file`, of type `mime`, read from a copy named `name` as
   * `readText` names one, such as a file a worker's client sent to its store; rejects as the importer does.
   */
  async readCopy(plugin: string, importer: string, file: string, name: string, mime: string): Promise<unknown> {
    return this.#copied(
      plugin,
      this.#named(name),
      (copy) => copyFile(file, copy),
      (copy) => this.#d.invoke(plugin, `importer:${importer}`, 'read', [copy, mime]),
    )
  }

  /** `name` as a file a call's folder holds (`fileName`); refused should it still name a folder. */
  #named(name: string): string {
    const named = fileName(name)
    const root = resolve(this.#d.requests.root)
    // What a page names is never written outside the call's folder, should fileName ever let a folder through.
    if (dirname(resolve(root, named)) !== root) throw new KernelError('invalid', `not a file name: ${JSON.stringify(name)}`)
    return named
  }

  /** What `ask` answers of the file `put` writes as `named` in a folder of plugin `plugin`'s calls, which goes after. */
  async #copied(plugin: string, named: string, put: (file: string) => Promise<void>, ask: (file: string) => Promise<unknown>) {
    const dir = await this.#d.requests.folder(plugin, 'import')
    try {
      const file = join(dir, named)
      await put(file)
      return await ask(file)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  /**
   * `read`'s turn through the importers, of plugin `of` alone when given, each asked to read the file `reading` gives it
   * with `ask`.
   */
  async #first<T>(
    mime: string,
    use: (found: unknown, plugin: string) => T | null,
    reading: (plugin: string, ask: (file: string) => Promise<unknown>) => Promise<unknown>,
    of?: string,
  ): Promise<{ value: T; by: string } | null> {
    const importers = this.#d.contributions
      .list('importers', { enabled: true })
      .filter((i) => i.data.mime.includes(mime) && (of === undefined || i.plugin === of))
      .sort((a, b) => (a.data.order ?? Infinity) - (b.data.order ?? Infinity) || 0)
    for (const importer of importers) {
      try {
        const found = await reading(importer.plugin, (file) =>
          this.#d.invoke(importer.plugin, `importer:${importer.id}`, 'read', [file, mime]),
        )
        const used = found === null ? null : use(found, importer.plugin)
        if (used !== null) return { value: used, by: importer.data.name }
      } catch (error) {
        this.#d.warn(`importer ${importer.id} of ${importer.plugin} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return null
  }

  /** `bytes`, a picture of type `mime`, with `meta` inside; the same bytes when no exporter takes the type. */
  async embed(bytes: Uint8Array, mime: string, meta: ExportMeta): Promise<Uint8Array> {
    const exporter = this.#exporterFor(mime)
    if (!exporter) return bytes
    return this.#through(
      exporter,
      mime,
      meta,
      (picture) => writeFile(picture, bytes),
      (written) => readFile(written),
    )
  }

  /**
   * Runs `exporter` in a folder of its plugin's calls, as its plugin may read and write no other: `put` writes the
   * picture there, and `take` takes what the exporter wrote before the folder goes.
   */
  async #through<T>(
    exporter: Contribution<'exporters'>,
    mime: string,
    meta: ExportMeta,
    put: (picture: string) => Promise<void>,
    take: (written: string) => Promise<T>,
  ): Promise<T> {
    const dir = await this.#d.requests.folder(exporter.plugin, 'embed')
    try {
      const picture = join(dir, 'picture')
      const written = join(dir, 'embedded')
      await put(picture)
      await this.#d.invoke(exporter.plugin, `exporter:${exporter.id}`, 'embed', [picture, written, mime, meta])
      return await take(written)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
}
