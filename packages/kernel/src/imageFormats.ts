/**
 * The kernel's side of the `exporters` and `importers` contributions: writing a picture's recipe into its file through
 * the first exporter of a plugin turned on that takes the file's type, giving it as text other tools read for the
 * clipboard, and reading it back through the importers that take it (the built-in ones are `plugins/formats-basic`).
 * Writers and readers run in their plugin's process and exchange files by path; the kernel only picks them and puts a
 * written file in place. A file brought in without a picture, such as a workflow, is read the same way, from a copy the
 * kernel writes for each importer. On a server, the importers of the plugins only its worker runs, such as an engine's
 * workflow reader, take their turn in the same order, reading the file on the worker (`RemoteImporter`).
 */
import { copyFile, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { ExportMeta } from '@picreation/plugin-api'
import type { Contributions } from './contributions'
import { fileSays, labelFile } from './label/file'
import type { RequestFolders } from './requestFolders'
import type { Contribution } from './shared/api'
import type { Account, ServerImporter } from './shared/calls/worker'
import { KernelError } from './shared/rpc'

/**
 * An importer of a plugin that runs elsewhere, such as on a server's worker, which reads a copy of `file` there, named
 * `name`, for `account`, the person it is read for.
 */
export interface RemoteImporter extends ServerImporter {
  read(file: string, name: string, mime: string, account: Account): Promise<unknown>
}

/**
 * How an importer is asked to read `file`, named `name`, instead of where it runs, such as on a remote machine's worker
 * that lacks the model the file names.
 */
export type ImporterVia = (importer: { plugin: string; id: string }, file: string, name: string, mime: string) => Promise<unknown>

/**
 * Which importers `read` asks and how: those of `plugin` alone, `via` another way, for `account`. The importers elsewhere
 * are asked only for a person named, or `via`: what they read they keep, which only someone who may change the project
 * may cause. With `rejects`, a read that no importer answered, where one failed, rejects with the first failure instead
 * of answering null, for a caller that tries again later rather than does without a recipe. With `keepsNothing`, only
 * those that declare they keep nothing of what they read are asked, for a file nobody has brought in to make from.
 */
export interface ReadOptions {
  plugin?: string
  account?: Account
  via?: ImporterVia
  rejects?: boolean
  keepsNothing?: boolean
}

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
  /** The importers of plugins that run elsewhere, as on a server's worker; none when left out. */
  remote?(): RemoteImporter[]
}

/** An importer `#first` asks, with how it reads a file when it runs elsewhere. */
interface Asked {
  plugin: string
  id: string
  name: string
  order: number
  /** Whether it may keep or list something of the file; true unless it declares otherwise. */
  keeps: boolean
  remote?: RemoteImporter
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
   * recipe still imports; the log says why. With `plugin`, only that plugin's importers are asked; `account` is whom
   * an importer elsewhere reads it for, and `via` how each is asked instead (`ReadOptions`).
   */
  read<T>(
    file: string,
    mime: string,
    use: (found: unknown, plugin: string) => T | null,
    options: ReadOptions = {},
  ): Promise<{ value: T; by: string } | null> {
    return this.#first(mime, use, (_, ask) => ask(file), options)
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
    options: ReadOptions = {},
  ): Promise<{ value: T; by: string } | null> {
    const named = this.#named(name)
    return this.#first(mime, use, (by, ask) => this.#copied(by, named, (file) => writeFile(file, text), ask), options)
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
   * `read`'s turn through the importers here and elsewhere, in their order, each asked to read the file `reading` gives
   * it with `ask` (`ReadOptions`).
   */
  async #first<T>(
    mime: string,
    use: (found: unknown, plugin: string) => T | null,
    reading: (plugin: string, ask: (file: string) => Promise<unknown>) => Promise<unknown>,
    { plugin: of, account, via, rejects, keepsNothing }: ReadOptions,
  ): Promise<{ value: T; by: string } | null> {
    const here: Asked[] = this.#d.contributions
      .list('importers', { enabled: true })
      .filter((i) => i.data.mime.includes(mime))
      .map((i) => ({ plugin: i.plugin, id: i.id, name: i.data.name, order: i.data.order ?? Infinity, keeps: i.data.keeps ?? true }))
    const elsewhere: Asked[] = (account || via ? (this.#d.remote?.() ?? []) : [])
      .filter((i) => i.mime.includes(mime))
      .map((i) => ({ plugin: i.plugin, id: i.id, name: i.name, order: i.order ?? Infinity, keeps: true, remote: i }))
    const importers = [...here, ...elsewhere]
      .filter((i) => (of === undefined || i.plugin === of) && !(keepsNothing && i.keeps))
      .sort((a, b) => a.order - b.order || 0)
    const failures: unknown[] = []
    for (const importer of importers) {
      const ask = (file: string) =>
        via
          ? via(importer, file, basename(file), mime)
          : importer.remote && account
            ? importer.remote.read(file, basename(file), mime, account)
            : this.#d.invoke(importer.plugin, `importer:${importer.id}`, 'read', [file, mime])
      try {
        const found = await reading(importer.plugin, ask)
        const used = found === null ? null : use(found, importer.plugin)
        if (used !== null) return { value: used, by: importer.name }
      } catch (error) {
        this.#d.warn(`importer ${importer.id} of ${importer.plugin} failed: ${error instanceof Error ? error.message : String(error)}`)
        failures.push(error)
      }
    }
    if (rejects && failures.length) throw failures[0]
    return null
  }

  /**
   * The recipe in `meta` as text other tools read, such as A1111's `parameters`: the first text the exporters of the
   * plugins turned on give, asked in their order; null when none gives one, as an exporter without text gives none. One
   * that fails is passed over, as a copy of the settings still goes without its text; the log says why.
   */
  async text(meta: ExportMeta): Promise<string | null> {
    for (const exporter of this.#d.contributions.list('exporters', { enabled: true })) {
      try {
        const text = await this.#d.invoke(exporter.plugin, `exporter:${exporter.id}`, 'text', [meta])
        if (text !== null && typeof text !== 'string') throw new Error('its text is not a string')
        if (text) return text
      } catch (error) {
        this.#d.warn(
          `exporter ${exporter.id} of ${exporter.plugin} gave no text: ${error instanceof Error ? error.message : String(error)}`,
        )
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
   * picture there, and `take` takes what the exporter wrote before the folder goes. An AI label the exporter lost is put
   * back first, as any plugin may bring an exporter.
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
      const { label } = await fileSays(picture)
      if (label === undefined || (await fileSays(written)).label !== undefined) return await take(written)
      const labelled = join(dir, 'labelled')
      await labelFile(written, labelled, label)
      return await take(labelled)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
}
