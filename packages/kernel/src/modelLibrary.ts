/**
 * The app's model library: every model file and folder in the app's own models folder (what it downloaded) and in the
 * folders and files the user imported or shared from another tool, used where they are and never copied. A scan walks
 * the folders and opens only files that are new or changed: what each one is, and its SHA-256 once worked out, are kept
 * in library.json by path, size and time of change. Hashes are worked out in the background, smallest first; a model
 * folder's is that of its weight files (`folderIdentity`). The same bytes in two places are then listed once. Removing
 * deletes only what is in the app's own folder, unless the person asks for the files of the other folders too; without
 * that, a model of another folder is only no longer listed.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, type Dirent, type Stats } from 'node:fs'
import { cp, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path'
import type { ClassifierRule, ModelCard, ModelEntry, ModelFormat, ModelKind, ModelSource } from '@picreation/plugin-api'
import { z } from 'zod'
import type { Contributions } from './contributions'
import {
  classifyFile,
  classifyFolder,
  configuredComponents,
  familyOrder,
  kindByFolder,
  type Family,
  type FolderKinds,
  type Part,
} from './classify'
import { writeAtomic } from './project'
import {
  cardSchema,
  entryFor,
  kindSchema,
  MODEL_FORMATS,
  pathsOf,
  type FoundFolder,
  type LibraryEntry,
  type MachineCopy,
  type ModelFolder,
  type ModelsState,
  type ModelType,
} from './shared/models'
import { inWords } from './shared/reason'
import { KernelError } from './shared/rpc'
import { findToolFolders, folderKinds, usualPlaces } from './toolFolders'

/** What plugins say of a file or folder, as `register` and a download's `model` take it. */
export const toldSchema = z.object({ kind: kindSchema.optional(), architecture: z.string().min(1).optional(), card: cardSchema.optional() })
export const ruleSchema = z
  .object({
    kind: kindSchema,
    architecture: z.string().min(1).optional(),
    tensors: z.array(z.string().min(1)).min(1).optional(),
    folder: z.array(z.string().min(1)).min(1).optional(),
  })
  .refine((r) => r.tensors || r.folder, 'a rule needs tensors or a folder')

/** A model a remote machine's worker lists, as the library takes it in: known by its hash, with no path of the worker's. */
export type HeldModel = Pick<ModelEntry, 'kind' | 'architecture' | 'format' | 'size' | 'modified' | 'source' | 'card'> &
  MachineCopy & { sha256: string }

/** A file's SHA-256, while its size and time of change stay the same. */
interface Hashed {
  size: number
  modified: number
  sha256: string
}

interface Known {
  size: number
  modified: number
  kind: ModelKind
  architecture?: string
  format: ModelFormat
  sha256?: string
  /** The parts an image or video model's file is known not to hold. */
  lacks?: Part[]
  /** Of a GGUF or safetensors file: whether all of it is there (`Classified`); absent when kept before the library asked. */
  whole?: boolean
  /** Could not be read when last looked at, as with its disk away or in use elsewhere, so the next scan opens it again. */
  unread?: true
  /** When the library first listed the path, in ms since the epoch. */
  added?: number
}

/** What the person said of a model: what it is, which wins over what anyone else said, and whether it is a favourite. */
interface Marks extends ModelType {
  favourite?: true
  /** When a run last used it, in ms since the epoch. */
  used?: number
}

/** What the library keeps of a model besides its entry. */
export interface About extends Omit<Marks, 'kind' | 'architecture'> {
  lacks?: Part[]
  /** A model folder whose identity is still being worked out from its weights. */
  identifying?: true
  /**
   * A file cut short or that is no model file (`Classified`), a diffusers folder without weights its configs call for
   * (`lacksWeights`), neither of which loads as a model, or a bundle of configs that lacks a part.
   */
  incomplete?: true
  added?: number
  /** The type the person set, which the entry already shows. */
  type?: ModelType
}

interface Saved {
  /** Where downloads go, when the person moved them from the default folder. */
  dir?: string
  /**
   * Folders and single files used in place, with the tool a folder belongs to; `former` for a folder downloads went to
   * before they were moved, which holds what the app downloaded.
   */
  imports: { path: string; tool?: string; former?: true }[]
  /** What each file or folder is, by path, while its size and time of change stay the same. */
  known: Record<string, Known>
  /** The SHA-256 of each weight file of a model folder, by path, which the folder's identity is worked out from. */
  weights?: Record<string, Hashed>
  /** What plugins said a file is, by path; it wins over what the library worked out. */
  told: Record<string, { kind?: ModelKind; architecture?: string }>
  /** Cards by SHA-256, or by path for what has none yet. */
  cards: Record<string, Partial<ModelCard>>
  /** Where downloaded files came from, by path. */
  sources: Record<string, ModelSource>
  /** The person's marks, by SHA-256 or by path like cards, and by id for a platform's model, which has neither. */
  marks: Record<string, Marks>
  /** Paths in the folders used in place that the person removed, so they are not listed; importing them lists them again. */
  hidden: string[]
  /** The families `known` was worked out with, as a hash; with other families, folders and safetensors are read again. */
  families?: string
  /** The tools' folders of a kind `known` was worked out with, as a hash; with others, files of no family are read again. */
  folderKinds?: string
}

/** A file or folder model a scan came across. */
interface Seen {
  path: string
  folder: boolean
  size: number
  modified: number
  tool?: string
  /** A diffusers folder without weights it needs (`lacksWeights`), or a bundle that lacks a part (`#bundleShort`). */
  incomplete?: true
  /**
   * A diffusers folder of configs and no weights, such as the configs and tokenizer a plugin lends to single-file
   * models: no model of its own, so it is listed as `other`, of the family it was classified with.
   */
  bundle?: true
}

/**
 * A file, or a link that may lead to one, as every file of the Hugging Face cache's snapshots is a link into its blobs.
 * What a link leads to is read with `linkedStat`.
 */
const fileOrLink = (entry: Dirent) => entry.isFile() || entry.isSymbolicLink()
/** What `path` is, through any link; null for a file gone since it was listed, or a link that leads nowhere. */
const linkedStat = (path: string) => stat(path).catch(() => null)

/**
 * Whether `path` is a link or a folder holding one. Moving such a model breaks a relative link, as the cache's
 * `../../blobs/<sha>` are, and deleting it deletes only the links while the bytes stay where they lead.
 */
async function holdsLinks(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => null)
  if (!info?.isDirectory()) return info?.isSymbolicLink() ?? false
  return (await readdir(path, { recursive: true, withFileTypes: true })).some((e) => e.isSymbolicLink())
}

/**
 * Makes the folder `dir` if need be and writes a file in it, then removes the file: what a folder's mode says does not
 * tell on every system whether a file can be made there.
 */
async function writable(dir: string): Promise<void> {
  const probe = join(dir, `.picreation-${randomUUID()}`)
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(probe, '')
    await rm(probe)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    const why =
      code === 'EACCES' || code === 'EPERM' || code === 'EROFS'
        ? '没有写入它的权限'
        : code === 'EEXIST' || code === 'ENOTDIR'
          ? '它不是文件夹'
          : (inWords(error) ?? '不能在里面写文件')
    throw new KernelError('refused', `模型不能放在 ${dir}：${why}`, { cause: error })
  }
}

const linkedProblem = (path: string, doing: string) =>
  new KernelError(
    'refused',
    `${basename(path)} 是指向别处文件的链接（例如 Hugging Face 缓存里的模型），不能${doing}；请在它所属的工具里操作`,
  )

/** How deep a scan goes below each folder. */
const MAX_DEPTH = 6
/** Hashing a big folder takes minutes; its progress is passed on at most this often, in ms. */
const HASHED_EVERY_MS = 1000
/** File names that say nothing; such a file is named after its folder. */
const GENERIC = new Set(['model', 'diffusion_pytorch_model', 'pytorch_lora_weights', 'adapter_model', 'lora'])

const inside = (path: string, dir: string) => path === dir || path.startsWith(dir + sep)
const MISSING = '路径不存在，可能已被移动或删除'
/** What a system puts in a folder by itself, which leaves it as empty as it was. */
const LITTER = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])
const nameOf = (path: string) => {
  const stem = basename(path, extname(path))
  return GENERIC.has(stem) ? basename(dirname(path)) : stem
}

/** The weights of a model folder, as against its configs and tokenizer files, which its identity leaves out. */
const WEIGHT = /\.(safetensors|bin|gguf|pt|ckpt)$/i
/** A model in ONNX, and the weights beside it of one that keeps them in a file of their own. */
const ONNX = /\.onnx(_data)?$/i
/**
 * The files among `paths`, those of a model folder relative to it with `/`, that count in its identity: the weights in
 * its subfolders. A diffusers pipeline keeps its weights only in its component folders, while a site's single
 * checkpoint downloads beside them, as Hugging Face's `sd_xl_base_1.0.safetensors` does into the folder of the repo's
 * pipeline; counting the top level would make the identity depend on which of the two was downloaded. A model in ONNX
 * has no such folders, so where there are no weights its files count wherever they are; not in a pipeline, which is no
 * model without its weights, though its repo may hold a copy of a component in ONNX.
 */
function counted(paths: string[]): string[] {
  const weights = paths.filter((p) => p.includes('/') && WEIGHT.test(p))
  return weights.length || paths.includes('model_index.json') ? weights : paths.filter((p) => ONNX.test(p))
}

/**
 * Whether a diffusers folder, by the paths of its files relative to it with `/`, lacks weights it needs: it has none,
 * or a component folder holds a model's `config.json` and no weights, as a copy cut short or a download called off by
 * another tool leaves the configs that come first. Its tokenizer and scheduler have configs of other names and no
 * weights.
 */
function lacksWeights(paths: string[]): boolean {
  const weights = counted(paths)
  const components = paths.filter((p) => /^[^/]+\/config\.json$/.test(p)).map((p) => p.slice(0, p.indexOf('/') + 1))
  return !weights.length || components.some((c) => !weights.some((w) => w.startsWith(c)))
}

/**
 * A model folder's identity, the same wherever the folder is: the SHA-256 of one `<sha256>  <path>` line per file of
 * its weights (`counted`), as sha256sum writes them, each path relative to the folder with `/`, in the order of the
 * paths. It is worked out alike from the files and from a site's listing of them. Undefined when a weight's hash is not
 * known, or the folder has no such weights, which would make every such folder the same.
 */
export function folderIdentity(files: { path: string; sha256?: string | undefined }[]): string | undefined {
  const names = new Set(counted(files.map((f) => f.path)))
  const weights = files.filter((f) => names.has(f.path))
  if (!weights.length || weights.some((f) => f.sha256 === undefined)) return undefined
  // By code unit, not locale, so every machine orders them alike.
  const lines = weights.sort((a, b) => (a.path < b.path ? -1 : 1)).map((f) => `${f.sha256}  ${f.path}\n`)
  return createHash('sha256').update(lines.join('')).digest('hex')
}

const byName = (a: { card: ModelCard }, b: { card: ModelCard }) => a.card.name.localeCompare(b.card.name)

export class ModelLibrary {
  #dir: string
  /** The folder downloads go to until the person moves them, in the data folder, made whenever it is not there. */
  readonly #default: string
  readonly #file: string
  readonly #changed: (state: ModelsState) => void
  readonly #log: (message: string, error?: unknown) => void
  #saved: Saved = { imports: [], known: {}, told: {}, cards: {}, sources: {}, marks: {}, hidden: [] }
  #seen: Seen[] = []
  #missing = new Set<string>()
  /** The files the last scan found cut short, and the model folders without weights they need (`lacksWeights`), by path. */
  #incomplete = new Set<string>()
  #found: FoundFolder[] = []
  #rules: ClassifierRule[] = []
  readonly #contributions: Pick<Contributions, 'list'>
  readonly #pending: (folder: string) => boolean
  #loaded = false
  /** Settles once what is kept was read, which a download finished before must not be saved over. */
  readonly #read = Promise.withResolvers<void>()
  /** What the index listed of families and tool folders when last read. */
  #families
  #declared
  /** Files the next scan opens again: a plugin's rule may name what the app's table could not. */
  #reread = new Set<string>()
  /** SHA-256 of files the queue checked as it downloaded them, so they need not be read again. */
  readonly #hashes = new Map<string, string>()
  /** Files that could not be read to hash this session. */
  readonly #unhashable = new Set<string>()
  #entries: ModelEntry[] = []
  /** `#entries` without the files that are not whole. */
  #whole: ModelEntry[] = []
  /** What each remote machine holds, by machine id, as its worker last listed it. */
  readonly #held = new Map<string, HeldModel[]>()
  /** `#entries` with the machines holding each, and the models only remote machines hold. */
  #all: LibraryEntry[] = []
  #running: Promise<void> = Promise.resolve()
  #queued: Promise<void> | null = null
  /** Whether the next scan also looks for other tools' folders. */
  #tools = false
  #scanning = false
  #hashing: Promise<void> | null = null
  #timer: NodeJS.Timeout | undefined
  #saving = Promise.resolve()
  #closed = false
  readonly #folders: boolean

  constructor(
    file: string,
    dir: string,
    changed: (state: ModelsState) => void,
    /** Hears what went wrong, with the `error` when it is that a save failed. */
    log: (message: string, error?: unknown) => void,
    contributions: Pick<Contributions, 'list'>,
    /** Whether files of a model folder are still downloading; such a folder is left out until they are all there. */
    pending: (folder: string) => boolean = () => false,
    /**
     * With `folders: false`, a library of no folder of its own, as a kernel on a server's worker has: the worker holds
     * the models, and its pages are not told where on the server the kernel keeps its data.
     */
    { folders = true }: { folders?: boolean } = {},
  ) {
    this.#folders = folders
    this.#contributions = contributions
    this.#pending = pending
    this.#families = this.#familyOrder()
    this.#declared = this.#toolFolders()
    this.#file = file
    this.#dir = dir
    this.#default = dir
    this.#changed = changed
    this.#log = log
  }

  /** The app's own models folder, where downloads go: `dir` as constructed until the person moves it. */
  get dir(): string {
    return this.#dir
  }

  /** Reads what is kept, then looks through the folders, and for other tools' folders, in the background. */
  async load(): Promise<void> {
    try {
      this.#saved = { ...this.#saved, ...(JSON.parse(await readFile(this.#file, 'utf8')) as Partial<Saved>) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (this.#saved.dir) this.#dir = this.#saved.dir
    this.#loaded = true
    this.#read.resolve()
    void this.rescan(true).catch((error: unknown) => this.#log(`could not look through the model folders: ${String(error)}`))
  }

  state(): ModelsState {
    const count = (path: string) => this.#seen.filter((s) => inside(s.path, path)).length
    const scanned = this.#seen.length > 0 || !this.#scanning
    const folders = this.#folders ? [{ path: this.dir, own: true as const }, ...this.#saved.imports] : []
    return {
      models: this.#all,
      folders: folders.map((i): ModelFolder => ({
        ...i,
        ...(scanned ? { count: count(i.path) } : {}),
        ...(this.#missing.has(i.path) ? { problem: MISSING } : {}),
      })),
      found: this.#folders ? this.#found.filter((f) => !this.#saved.imports.some((i) => inside(f.path, i.path))) : [],
      busy: this.#scanning || this.#hashing !== null,
    }
  }

  /** The folders models are looked for in, without how many each holds, which `state` counts. */
  folders(): string[] {
    return this.#folders ? [this.dir, ...this.#saved.imports.map((i) => i.path)] : []
  }

  /**
   * The models on this machine, which its plugins can use. A file that is not whole is none of them, so it runs nothing
   * and counts nowhere as there; the person sees it among `state().models`, marked so (`About.incomplete`).
   */
  list(): ModelEntry[] {
    return this.#whole
  }

  /** An unreadable or incomplete file is not waiting for the hash queue. */
  hashing(entry: ModelEntry): boolean {
    return !entry.sha256 && !!this.#hashing && !this.#unhashable.has(entry.path) && !this.#incomplete.has(entry.path)
  }

  /**
   * What remote machine `machine` holds, as its worker lists it; `null` once it is no longer offered. A model of the
   * same hash as one here is that entry; one only machines hold is an entry of its own, which goes with the last
   * machine that has it among its models.
   */
  held(machine: string, models: HeldModel[] | null): void {
    if (models) this.#held.set(machine, models)
    else if (!this.#held.delete(machine)) return
    this.#merge()
    this.#emit()
  }

  /**
   * Looks through the folders again, opening only what is new or changed; with `tools`, also looks for other tools'
   * folders. A scan asked for while one runs runs once after it.
   */
  rescan(tools = false): Promise<void> {
    if (this.#closed) return this.#running
    this.#tools ||= tools
    if (this.#queued) return this.#queued
    const scan = () => {
      this.#queued = null
      const withTools = this.#tools
      this.#tools = false
      return this.#scan(withTools)
    }
    const queued = this.#running.then(scan, scan)
    this.#queued = queued
    // This chain only puts the scans in order; whoever asked for one hears how it went from `queued`.
    this.#running = queued.then(
      () => undefined,
      () => undefined,
    )
    return queued
  }

  /** Resolves once the scans asked for so far and the hashing after them are done. */
  async idle(): Promise<void> {
    await this.#running
    await this.#hashing
  }

  /**
   * Uses files or folders where they are; a folder is looked through now and on every start. Nothing is copied. Answers
   * how many models it brought in: those it lists from them now and did not before.
   */
  async import(paths: string[], tool?: string): Promise<number> {
    const from = (s: Seen) => paths.some((path) => inside(s.path, path))
    const before = new Set(this.#seen.filter(from).map((s) => s.path))
    for (const path of paths) {
      if (!isAbsolute(path)) throw new Error('导入的位置要用完整路径')
      if (!(await stat(path).catch(() => null))) throw new Error(`找不到 ${path}`)
      this.#saved.hidden = this.#saved.hidden.filter((h) => !inside(h, path))
      if (inside(path, this.dir) || this.#saved.imports.some((i) => inside(path, i.path))) continue
      const kind = tool ?? this.#found.find((f) => f.path === path)?.tool
      // A folder imported around ones imported before covers them.
      this.#saved.imports = [...this.#saved.imports.filter((i) => !inside(i.path, path)), { path, ...(kind ? { tool: kind } : {}) }]
    }
    await this.#save()
    await this.rescan()
    return this.#seen.filter((s) => from(s) && !before.has(s.path)).length
  }

  /** Stops using an imported folder or file; nothing is deleted. */
  async forget(path: string): Promise<void> {
    this.#saved.imports = this.#saved.imports.filter((i) => i.path !== path)
    await this.#save()
    await this.rescan()
  }

  /**
   * Sends new downloads to the folder `dir`, made if it is not there; it must take a file, and be new or empty unless
   * downloads went there before, as models already in a folder are what importing is for. What was downloaded before
   * stays where it is, listed with all the library knows of it: the folder it is in is used in place, as an import is,
   * and is the app's own again once chosen again. So is the folder left when `coming` says a download may still land
   * in it, one queued or failed for it, which `takesDownload` then still takes.
   */
  async downloadInto(dir: string, coming: (folder: string) => boolean): Promise<void> {
    if (dir === this.#dir) return
    if (dir !== this.#default && !this.#saved.imports.some((i) => i.former && i.path === dir)) {
      // A folder that cannot be read is refused below, saying why.
      const names = await readdir(dir).catch(() => [])
      if (names.some((n) => !LITTER.has(n)))
        throw new KernelError('refused', `${dir} 不是空文件夹：选一个空文件夹作下载位置，已有模型用「导入」`)
    }
    await writable(dir)
    const before = this.#dir
    const names = await readdir(before).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return []
    })
    const holds = names.length > 0 || coming(before)
    this.#saved.imports = [
      // A folder downloads went to before, chosen again or inside the one chosen, is the app's own again.
      ...this.#saved.imports.filter((i) => !inside(i.path, dir)),
      ...(holds && !inside(before, dir) ? [{ path: before, former: true as const }] : []),
    ]
    this.#dir = dir
    this.#saved.dir = dir
    await this.#save()
    await this.rescan()
  }

  /** Whether `file` is in the folder downloads go to, or one they went to before the person moved them. */
  takesDownload(file: string): boolean {
    return this.#downloadFolderOf(file) !== undefined
  }

  /**
   * Why nothing can be downloaded to `file` now, undefined when it can: the folder downloads go or went to that holds
   * it, which the person chose, is gone, as with the disk it was on. Making it again would put the download on the disk
   * it was mounted on; the default folder, in the data folder, is made whenever need be.
   */
  async unreachable(file: string): Promise<string | undefined> {
    const folder = this.#downloadFolderOf(file)
    if (folder === undefined || folder === this.#default) return undefined
    if ((await stat(folder).catch(() => null))?.isDirectory()) return undefined
    return `找不到下载位置 ${folder}：接上磁盘后重试，或在「模型库」中更改位置`
  }

  /**
   * The SHA-256 held for the file `path`, a model file's or a model folder's weight's, while it is still `size` bytes
   * changed at `modified`, the ones the hash was taken at; undefined when none is held for those.
   */
  hashed(path: string, { size, modified }: { size: number; modified: number }): string | undefined {
    const known = this.#saved.known[path]
    // A folder's is its identity, from its weights, never one file's bytes.
    const held = [known?.format === 'folder' ? undefined : known, this.#saved.weights?.[path]]
    return held.find((h) => h?.sha256 !== undefined && h.size === size && h.modified === modified)?.sha256
  }

  #downloadFolderOf(file: string): string | undefined {
    return [this.#dir, ...this.#saved.imports.filter((i) => i.former).map((i) => i.path)].find((f) => file.startsWith(f + sep))
  }

  /**
   * Removes models from the library: their files in the app's own folder are deleted, and in the folders used in place
   * only with `files`; without it a model there is no longer listed, and its files stay for the tool they belong to.
   * Deleting a link, or a folder of them, is refused: the bytes would stay where they lead.
   */
  async remove(ids: string[], files = false): Promise<void> {
    const entries = ids.map((id) => this.#entry(id))
    // Checked before anything goes, so a refusal leaves every model as it was.
    for (const path of entries.flatMap((e) => [e.path, ...e.copies]))
      if ((inside(path, this.dir) || files) && (await holdsLinks(path))) throw linkedProblem(path, '删除文件')
    for (const entry of entries) {
      for (const path of [entry.path, ...entry.copies]) {
        if (inside(path, this.dir) || files) {
          await rm(path, { recursive: true, force: true })
          const weights = this.#saved.weights ?? {}
          for (const weight of Object.keys(weights)) if (inside(weight, path)) delete weights[weight]
        }
        // A single file used in place is that import, which goes with it.
        if (this.#saved.imports.some((i) => i.path === path)) this.#saved.imports = this.#saved.imports.filter((i) => i.path !== path)
        else if (!inside(path, this.dir) && !files) this.#saved.hidden.push(path)
      }
    }
    await this.#save()
    await this.rescan()
  }

  /**
   * Moves models into `folder`, the app's own or one used in place: each one's file or folder where it is used from,
   * keeping its name and what the library knows of it. A name already taken there, or taken by two of the models, is
   * refused before anything moves, as is a link or a folder of them, which a move breaks; nothing moved is ever put
   * over another file.
   */
  async move(ids: string[], folder: string): Promise<void> {
    const imported = this.#saved.imports.some((i) => i.path === folder)
    if ((folder !== this.dir && !imported) || !(await stat(folder).catch(() => null))?.isDirectory())
      throw new KernelError('refused', '只能移到模型库的文件夹里')
    const moves = [...new Set(ids)]
      .map((id) => this.#entry(id))
      .map((e) => ({ from: e.path, to: join(folder, basename(e.path)) }))
      .filter(({ from, to }) => from !== to)
    const taken = new Set<string>()
    for (const { from, to } of moves) {
      if (await holdsLinks(from)) throw linkedProblem(from, '移动')
      // Two models of one name, such as model.safetensors of two folders, would end as one file.
      if (taken.has(to)) throw new KernelError('conflict', `有多个模型都叫 ${basename(to)}，不能移到同一个文件夹`)
      taken.add(to)
      if (await stat(to).catch(() => null)) throw new KernelError('conflict', `${folder} 里已经有 ${basename(to)}`)
    }
    try {
      for (const { from, to } of moves) {
        // rename puts a file over one of the same name, which may have come since the check above.
        if (await stat(to).catch(() => null)) throw new KernelError('conflict', `${folder} 里已经有 ${basename(to)}`)
        await rename(from, to).catch(async (error: unknown) => {
          // Another disk: rename cannot move across one, so the bytes are copied, keeping the times the library knows them by.
          if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
          await cp(from, to, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false })
          await rm(from, { recursive: true, force: true })
        })
        // A single file imported on its own is now in a library folder, which lists it.
        this.#saved.imports = this.#saved.imports.filter((i) => i.path !== from)
        for (const record of [this.#saved.known, this.#saved.told, this.#saved.sources, this.#saved.cards, this.#saved.marks]) {
          const kept = record[from]
          if (kept === undefined) continue
          ;(record as Record<string, unknown>)[to] = kept
          delete record[from]
        }
      }
    } finally {
      // What did move keeps what the library knew of it, though a later one failed.
      await this.#save()
      await this.rescan()
    }
  }

  /** Reads these models' files again for what they are, as after a plugin taught the library a new rule. */
  async refresh(ids: string[]): Promise<void> {
    for (const entry of ids.map((id) => this.#entry(id))) for (const path of [entry.path, ...entry.copies]) this.#reread.add(path)
    await this.rescan()
  }

  /**
   * What the library keeps of model `id` besides its entry. An id it does not list, such as a platform's model, has
   * only the marks kept under it.
   */
  about(id: string): About {
    const entry = this.#all.find((e) => e.id === id)
    const { kind, architecture, ...marks } = this.#saved.marks[entry ? this.#keyOf(entry) : id] ?? {}
    if (!entry) return marks
    const known = pathsOf(entry).map((p) => this.#saved.known[p])
    const added = Math.min(...known.map((k) => k?.added ?? Infinity))
    const lacks = entry.path === undefined ? undefined : this.#saved.known[entry.path]?.lacks
    const identifying = entry.format === 'folder' && !entry.sha256 && entry.path !== undefined && !this.#unhashable.has(entry.path)
    const short = entry.path !== undefined && this.#incomplete.has(entry.path)
    return {
      ...marks,
      ...(lacks ? { lacks } : {}),
      ...(identifying ? { identifying: true as const } : {}),
      ...(short ? { incomplete: true as const } : {}),
      ...(added < Infinity ? { added } : {}),
      ...(kind || architecture ? { type: { ...(kind ? { kind } : {}), ...(architecture ? { architecture } : {}) } } : {}),
    }
  }

  /** When platforms start sharing one identity, keep any star and the latest use across all its former ids. */
  renameCloudModels(current: (id: string) => string): void {
    const { marks } = this.#saved
    let changed = false
    for (const id in marks) {
      if (!id.startsWith('cloud:')) continue
      const now = current(id)
      if (now === id) continue
      const previous = marks[id]!
      const kept = (marks[now] ??= {})
      if (previous.favourite) kept.favourite = true
      if (previous.used !== undefined && (kept.used === undefined || kept.used < previous.used)) kept.used = previous.used
      delete marks[id]
      changed = true
    }
    if (changed) void this.#keep()
  }

  /** Marks models as favourites or not; the mark of an id the library does not list, a platform's model, is kept by that id. */
  async favourite(ids: string[], on: boolean): Promise<void> {
    for (const id of ids) {
      const entry = this.#all.find((e) => e.id === id)
      this.#mark(entry ? this.#keyOf(entry) : id, { favourite: on ? true : undefined })
    }
    await this.#save()
  }

  /** Sets what model `id` is, which wins over what the library worked out and what plugins said; an empty type clears it. */
  async setType(id: string, type: ModelType): Promise<void> {
    this.#mark(this.#keyOf(this.#entry(id)), { kind: type.kind, architecture: type.architecture })
    await this.#save()
    this.#build()
  }

  /** A run used these files, and these models of no file, a platform's, by id; the models were used now. */
  async used({ files, ids }: { files: string[]; ids: string[] }, at = Date.now()): Promise<void> {
    const entries = files.map((f) => entryFor(this.#entries, f)).filter((e) => e !== undefined)
    const keys = [...entries.map((e) => this.#keyOf(e)), ...ids]
    if (!keys.length) return
    for (const key of keys) this.#mark(key, { used: at })
    await this.#save()
  }

  /** Adds to a model's card; an empty value clears that field. */
  async setCard(id: string, card: Partial<ModelCard>): Promise<void> {
    const key = this.#keyOf(this.#entry(id))
    const merged: Partial<ModelCard> = { ...this.#saved.cards[key], ...card }
    for (const [field, value] of Object.entries(merged)) {
      if (value === '' || (Array.isArray(value) && value.length === 0)) delete merged[field as keyof ModelCard]
    }
    this.#saved.cards[key] = merged
    await this.#save()
    this.#build()
  }

  /**
   * What a plugin knows of a file or folder: listed in place when it is in none of the library's folders, and its kind,
   * family and card as the plugin says; and, from the kernel's model sites, where else it is found. Saying again what is
   * already known changes nothing.
   */
  async register(entry: {
    path: string
    kind?: ModelKind
    architecture?: string
    card?: Partial<ModelCard>
    source?: ModelSource
  }): Promise<void> {
    const before = JSON.stringify([this.#saved.told[entry.path], this.#saved.cards, this.#saved.sources[entry.path]])
    const told = { ...this.#saved.told[entry.path] }
    if (entry.kind) told.kind = entry.kind
    if (entry.architecture) told.architecture = entry.architecture
    if (told.kind || told.architecture) this.#saved.told[entry.path] = told
    const sha256 = this.#saved.known[entry.path]?.sha256
    if (entry.card) this.#saved.cards[sha256 ?? entry.path] = { ...this.#saved.cards[sha256 ?? entry.path], ...entry.card }
    if (entry.source) this.#saved.sources[entry.path] = { ...this.#saved.sources[entry.path], ...entry.source }
    const listed = this.#seen.some((s) => s.path === entry.path)
    if (!listed) await this.import([entry.path])
    else if (JSON.stringify([this.#saved.told[entry.path], this.#saved.cards, this.#saved.sources[entry.path]]) !== before) {
      await this.#save()
      this.#build()
    }
  }

  /** Adds a plugin's rule; folders, and files the app's table could not name, are looked at again, as the rule may name them. */
  classify(rule: ClassifierRule): void {
    if (this.#rules.some((r) => JSON.stringify(r) === JSON.stringify(rule))) return
    this.#rules.push(rule)
    for (const [path, known] of Object.entries(this.#saved.known)) {
      const unnamed = known.format === 'safetensors' && !known.architecture
      if ((rule.folder && known.format === 'folder') || (rule.tensors && unnamed)) this.#reread.add(path)
    }
    void this.rescan().catch((error: unknown) => this.#log(`could not look through the model folders: ${String(error)}`))
  }

  #entry(id: string): ModelEntry {
    const entry = this.#entries.find((e) => e.id === id)
    if (!entry) throw new KernelError('not-found', '模型库中没有这个模型')
    return entry
  }

  /** What a model's card and marks are kept by: its bytes once hashed, so they follow it to wherever it is. */
  #keyOf(entry: LibraryEntry): string {
    // One only remote machines hold is always hashed, as a worker lists no other.
    return entry.sha256 ?? entry.path ?? entry.id
  }

  /** Changes the marks kept under `key`; a field set to undefined is cleared. */
  #mark(key: string, change: Partial<Record<keyof Marks, unknown>>): void {
    const marks: Record<string, unknown> = { ...this.#saved.marks[key], ...change }
    for (const [field, value] of Object.entries(marks)) if (value === undefined) delete marks[field]
    if (Object.keys(marks).length) this.#saved.marks[key] = marks as Marks
    else delete this.#saved.marks[key]
  }

  #familyOrder() {
    return familyOrder(this.#contributions.list('modelFamilies', { enabled: true }).map(({ id, data }) => ({ id, ...data })))
  }

  #toolFolders() {
    return this.#contributions.list('toolFolders', { enabled: true }).map(({ id, data }) => ({ id, ...data }))
  }

  /**
   * The index was rebuilt. When its families changed, the next scan reads folders and safetensors files again; when its
   * tool folders did, the library looks for other tools' folders again.
   */
  declarationsChanged(): void {
    // Before load() there is nothing kept to compare with, and its own scan reads what is listed by then.
    const families = this.#familyOrder()
    if (JSON.stringify(families) !== JSON.stringify(this.#families)) {
      this.#families = families
      if (this.#loaded)
        void this.rescan().catch((error: unknown) => this.#log(`could not look through the model folders: ${String(error)}`))
    }
    const declared = this.#toolFolders()
    if (JSON.stringify(declared) !== JSON.stringify(this.#declared)) {
      this.#declared = declared
      if (this.#loaded)
        void this.rescan(true).catch((error: unknown) => this.#log(`could not look through the model folders: ${String(error)}`))
    }
  }

  /**
   * A download into the app's folder is done: what its asker said of it, and the hash the queue checked. What is said
   * of a file of a model `folder` is said of the folder, whose source is the page rather than any one file's address;
   * the file's hash is kept for the folder's identity, which is then known once its files are all there.
   */
  async downloaded(
    file: string,
    meta: { sha256?: string; kind?: ModelKind; architecture?: string; card?: Partial<ModelCard>; folder?: string } & Omit<
      ModelSource,
      'tool'
    >,
  ): Promise<void> {
    const { url, servedFrom, mirror, sha256, kind, architecture, card, site, page, siteId, ref, version, folder } = meta
    await this.#read.promise
    if (sha256 && folder) {
      const { size, mtimeMs } = await stat(file)
      ;(this.#saved.weights ??= {})[file] = { size, modified: mtimeMs, sha256 }
    } else if (sha256) this.#hashes.set(file, sha256)
    const at = folder ?? file
    this.#saved.sources[at] = {
      ...(url && !folder ? { url } : {}),
      ...(servedFrom && !folder ? { servedFrom } : {}),
      ...(mirror && !folder ? { mirror } : {}),
      ...(site ? { site } : {}),
      ...(page ? { page } : {}),
      ...(siteId ? { siteId } : {}),
      ...(ref ? { ref } : {}),
      ...(version ? { version } : {}),
    }
    if (kind || architecture) this.#saved.told[at] = { ...(kind ? { kind } : {}), ...(architecture ? { architecture } : {}) }
    // A folder's card is kept by its path until its identity is known, and then moves to it.
    const key = folder ? (this.#saved.known[folder]?.sha256 ?? folder) : (sha256 ?? file)
    if (card) this.#saved.cards[key] = { ...this.#saved.cards[key], ...card }
    await this.#save()
    await this.rescan()
  }

  /** Stops hashing and waits for the scan under way and the last save, so nothing is written after it resolves. */
  async close(): Promise<void> {
    this.#closed = true
    clearTimeout(this.#timer)
    await this.#running
    await this.#hashing
    // Whoever asked for the last save heard why it failed.
    await this.#saving.catch(() => undefined)
  }

  async #scan(tools: boolean): Promise<void> {
    this.#scanning = true
    this.#emit()
    // One list for the whole scan, though the index may change under it.
    const order = this.#families
    const folders = folderKinds(this.#declared)
    // What is asked to be read again while this scan runs may be what it already passed, so it is left to the next.
    const reread = this.#reread
    this.#reread = new Set()
    try {
      if (tools) {
        this.#found = await findToolFolders(usualPlaces(), this.#declared)
      }
      const seen: Seen[] = []
      const hidden = new Set(this.#saved.hidden)
      this.#missing = new Set()
      const roots: { path: string; tool?: string }[] = [{ path: this.dir }, ...this.#saved.imports]
      for (const root of roots) {
        const info = await stat(root.path).catch(() => null)
        if (!info) {
          // The default folder is made by the first download into it.
          if (root.path !== this.#default) this.#missing.add(root.path)
          continue
        }
        // The app's folder may be inside one downloads went to before; it is looked through with it, so seen once.
        if (roots.some((o) => root.path.startsWith(o.path + sep))) continue
        if (info.isDirectory()) await this.#visit(root.path, 0, root.tool, seen, order, hidden)
        else if (MODEL_FORMATS[extname(root.path).toLowerCase()])
          seen.push({ path: root.path, folder: false, size: info.size, modified: info.mtimeMs })
      }
      // A family or a tool's folder of a kind added or gone, with a plugin turned on or off or of a new version, may
      // name them otherwise: the families any folder or safetensors file; the folders only a file the families leave
      // without a family, as a file whose header names one is never told by its folder.
      const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
      const families = hash(order)
      if (this.#saved.families !== families) {
        for (const [path, kept] of Object.entries(this.#saved.known))
          if (kept.format === 'folder' || kept.format === 'safetensors') reread.add(path)
        this.#saved.families = families
      }
      const kinds = hash([...folders])
      if (this.#saved.folderKinds !== kinds) {
        for (const [path, kept] of Object.entries(this.#saved.known))
          if (kept.format !== 'folder' && kept.architecture === undefined) reread.add(path)
        this.#saved.folderKinds = kinds
      }
      const known: Record<string, Known> = {}
      for (const s of seen) {
        const kept = this.#saved.known[s.path]
        const same = kept && kept.size === s.size && kept.modified === s.modified
        // Kept by a version of the app that did not ask whether a file is whole, it is read once more.
        const unasked = kept?.whole === undefined && (kept?.format === 'gguf' || kept?.format === 'safetensors')
        if (same && !unasked && !kept.unread && !reread.has(s.path)) {
          known[s.path] = kept
          continue
        }
        const what = await this.#kindOf(s, order, folders, same ? kept : undefined)
        if (!what) continue
        // A downloaded folder's weights came with their hashes, so it is known without reading them.
        const sha256 = (same ? kept.sha256 : undefined) ?? (s.folder ? await this.#folderHash(s.path, false) : this.#hashes.get(s.path))
        if (sha256) this.#rekeyed(s.path, sha256)
        const added = kept?.added ?? Date.now()
        known[s.path] = { size: s.size, modified: s.modified, ...what, ...(sha256 ? { sha256 } : {}), added }
      }
      this.#saved.known = known
      this.#seen = seen.filter((s) => known[s.path])
      this.#incomplete = new Set(this.#seen.filter((s) => s.incomplete || known[s.path]?.whole === false).map((s) => s.path))
      await this.#keep()
    } catch (error) {
      for (const path of reread) this.#reread.add(path)
      throw error
    } finally {
      this.#scanning = false
    }
    this.#hashing ??= this.#hashAll().finally(() => {
      this.#hashing = null
      this.#build()
    })
    // The first catalogue publication must already know which files are waiting.
    this.#build()
  }

  /**
   * What the file or folder `s` is; null when it is no model, or gone since it was listed. One that cannot be read stays
   * listed as what it was `kept` as, if it was, and nothing is concluded from it.
   */
  async #kindOf(
    s: Seen,
    families: Family[],
    folders: FolderKinds,
    kept: Known | undefined,
  ): Promise<Omit<Known, keyof Hashed | 'added'> | null> {
    const format = s.folder ? 'folder' : MODEL_FORMATS[extname(s.path).toLowerCase()]!
    try {
      if (!s.folder) return await classifyFile(s.path, this.#rules, families, folders)
      const what = await classifyFolder(s.path, await readdir(s.path), this.#rules, families)
      return what && { ...what, format }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      this.#log(`could not read ${s.path}: ${String(error)}`)
      return { ...(kept ?? { kind: kindByFolder(s.path, folders) ?? 'other', format }), unread: true }
    }
  }

  /** Adds the model files under `dir`, or `dir` itself when it is one model of several files. */
  async #visit(dir: string, depth: number, tool: string | undefined, seen: Seen[], families: Family[], hidden: Set<string>): Promise<void> {
    // Half a model folder would be listed as a model that does not load, or as its parts.
    if (this.#pending(dir)) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return // a folder that went away or cannot be read has nothing to offer
    }
    if (
      await classifyFolder(
        dir,
        entries.map((e) => e.name),
        this.#rules,
        families,
      )
    ) {
      const files = await readdir(dir, { recursive: true, withFileTypes: true })
      const sizes = (await Promise.all(files.filter(fileOrLink).map((f) => linkedStat(join(f.parentPath, f.name))))).filter(
        (s): s is Stats => s?.isFile() ?? false,
      )
      // Hidden folders hold what tools leave behind, as for the folder's identity.
      const paths = files
        .filter(fileOrLink)
        .map((f) => relative(dir, join(f.parentPath, f.name)).split(sep))
        .filter((parts) => !parts.some((p) => p.startsWith('.')))
        .map((parts) => parts.join('/'))
      const diffusers = entries.some((e) => e.name === 'model_index.json')
      // One the app downloaded parts into is still a bundle with its index gone, which #bundleShort then finds short.
      const fetched = Object.keys(this.#saved.sources).some((file) => file.startsWith(dir + sep))
      const bundle = (diffusers || fetched) && !counted(paths).length
      const short = bundle ? await this.#bundleShort(dir, paths) : diffusers && lacksWeights(paths)
      seen.push({
        path: dir,
        folder: true,
        size: sizes.reduce((sum, s) => sum + s.size, 0),
        modified: Math.max(0, ...sizes.map((s) => s.mtimeMs)),
        ...(tool ? { tool } : {}),
        ...(bundle ? { bundle: true as const } : {}),
        ...(short ? { incomplete: true as const } : {}),
      })
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const path = join(dir, entry.name)
      if (hidden.has(path)) continue
      if (entry.isDirectory() && depth < MAX_DEPTH) await this.#visit(path, depth + 1, tool, seen, families, hidden)
      else if (fileOrLink(entry) && MODEL_FORMATS[extname(entry.name).toLowerCase()]) {
        const info = await linkedStat(path)
        if (info?.isFile()) seen.push({ path, folder: false, size: info.size, modified: info.mtimeMs, ...(tool ? { tool } : {}) })
      }
    }
  }

  /**
   * Whether the bundle `dir`, whose files are `paths` relative to it with `/`, lacks a part: a file the app downloaded
   * into it is gone, or a component its model_index.json names has no config.json.
   */
  async #bundleShort(dir: string, paths: string[]): Promise<boolean> {
    const listed = new Set(paths.map((p) => join(dir, ...p.split('/'))))
    if (Object.keys(this.#saved.sources).some((file) => file.startsWith(dir + sep) && !listed.has(file))) return true
    const components = await configuredComponents(dir)
    return !components || components.some((c) => !paths.includes(`${c}/config.json`))
  }

  /** Works out the files' and folders' hashes one at a time, smallest first, until all are known or the library closes. */
  async #hashAll(): Promise<void> {
    for (;;) {
      const next = this.#seen
        .filter((s) => !this.#saved.known[s.path]?.sha256 && !this.#unhashable.has(s.path))
        .sort((a, b) => a.size - b.size)[0]
      if (!next || this.#closed) return
      const sha256 = next.folder ? await this.#folderHash(next.path, true) : await this.#hash(next.path)
      if (!sha256) {
        if (!this.#closed) this.#unhashable.add(next.path)
        continue
      }
      const known = this.#saved.known[next.path]
      if (!known || known.size !== next.size || known.modified !== next.modified) continue
      known.sha256 = sha256
      this.#rekeyed(next.path, sha256)
      // The next look through the folders goes on from here, with room for the save by then.
      if (!(await this.#keep())) return
      this.#timer ??= setTimeout(() => {
        this.#timer = undefined
        this.#build()
      }, HASHED_EVERY_MS)
    }
  }

  /** The cards and marks kept by `path`, kept by its hash `sha256` now, which they then follow wherever the model is. */
  #rekeyed(path: string, sha256: string): void {
    for (const record of [this.#saved.cards, this.#saved.marks]) {
      const kept = record[path]
      if (!kept) continue
      record[sha256] = { ...kept, ...record[sha256] }
      delete record[path]
    }
  }

  /**
   * The model folder's identity (`folderIdentity`), from the hashes of its weights kept by path, size and time of
   * change, and, with `read`, from reading those not kept. Undefined without `read` while one is not kept; null when
   * one cannot be read, the library closed meanwhile, or the folder has no weights.
   */
  async #folderHash(dir: string, read: boolean): Promise<string | null | undefined> {
    const kept = (this.#saved.weights ??= {})
    const files = []
    let listed
    try {
      listed = await readdir(dir, { recursive: true, withFileTypes: true })
    } catch (error) {
      this.#log(`could not list ${dir} to hash it: ${String(error)}`)
      return null
    }
    // Hidden folders hold what tools leave behind, such as the Hugging Face CLI's download records.
    const paths = listed
      .filter(fileOrLink)
      .map((e) => relative(dir, join(e.parentPath, e.name)).split(sep))
      .filter((parts) => !parts.some((p) => p.startsWith('.')))
      .map((parts) => parts.join('/'))
    for (const name of counted(paths)) {
      const path = join(dir, ...name.split('/'))
      const info = await linkedStat(path)
      if (!info?.isFile()) return null
      const was = kept[path]
      let sha256 = was && was.size === info.size && was.modified === info.mtimeMs ? was.sha256 : undefined
      if (sha256 === undefined) {
        if (!read) return undefined
        const hashed = await this.#hash(path)
        if (hashed === null) return null
        sha256 = hashed
        kept[path] = { size: info.size, modified: info.mtimeMs, sha256 }
      }
      files.push({ path: name, sha256 })
    }
    return folderIdentity(files) ?? null
  }

  /** The file's SHA-256; null when it cannot be read, or the library closed meanwhile. */
  async #hash(path: string): Promise<string | null> {
    const hash = createHash('sha256')
    try {
      for await (const chunk of createReadStream(path)) {
        if (this.#closed) return null
        hash.update(chunk as Buffer)
      }
    } catch (error) {
      this.#log(`could not read ${path} to hash it: ${String(error)}`)
      return null
    }
    return hash.digest('hex')
  }

  /** The entries from what the last scan saw, the same bytes in several places as one; then tells listeners. */
  #build(): void {
    const { known, told, cards, sources, marks } = this.#saved
    const bySha = new Map<string, ModelEntry>()
    const entries: ModelEntry[] = []
    // The app's own copy first, so the one listed is the one removing deletes.
    const seen = [...this.#seen].sort((a, b) => Number(inside(b.path, this.dir)) - Number(inside(a.path, this.dir)))
    for (const s of seen) {
      const k = known[s.path]!
      const same = k.sha256 ? bySha.get(k.sha256) : undefined
      if (same) {
        same.copies.push(s.path)
        continue
      }
      const said = told[s.path]
      const set = marks[k.sha256 ?? s.path]
      const architecture = set?.architecture ?? said?.architecture ?? k.architecture
      const entry: ModelEntry = {
        id: k.sha256 ? `sha256:${k.sha256}` : `path:${s.path}`,
        ...(k.sha256 ? { sha256: k.sha256 } : {}),
        path: s.path,
        copies: [],
        kind: set?.kind ?? (s.bundle ? 'other' : (said?.kind ?? k.kind)),
        ...(architecture ? { architecture } : {}),
        format: k.format,
        size: s.size,
        modified: s.modified,
        downloaded: inside(s.path, this.dir),
        source: { ...(s.tool ? { tool: s.tool } : {}), ...sources[s.path] },
        card: { name: nameOf(s.path), ...cards[s.path], ...(k.sha256 ? cards[k.sha256] : {}) },
      }
      if (k.sha256) bySha.set(k.sha256, entry)
      entries.push(entry)
    }
    this.#entries = entries.sort(byName)
    this.#whole = this.#entries.filter((e) => known[e.path]?.whole !== false)
    this.#merge()
    this.#emit()
  }

  /** Puts together `#all`: the entries here, each with the machines that hold the same bytes, then those only machines hold. */
  #merge(): void {
    const machines = new Map<string, Record<string, MachineCopy>>()
    const elsewhere = new Map<string, Omit<HeldModel, keyof MachineCopy>>()
    for (const [machine, models] of this.#held) {
      for (const { present, checkedAt, ...model } of models) {
        const settings = model.card.settings
        machines.set(model.sha256, {
          ...machines.get(model.sha256),
          [machine]: { present, checkedAt, ...(present && settings && { settings }) },
        })
        if (!elsewhere.has(model.sha256)) elsewhere.set(model.sha256, model)
      }
    }
    const here = this.#entries.map((e) => {
      if (e.sha256 === undefined) return e
      elsewhere.delete(e.sha256)
      const held = machines.get(e.sha256)
      return held ? { ...e, machines: held } : e
    })
    const remote = [...elsewhere.values()].map(({ sha256, ...model }): LibraryEntry => ({
      id: `sha256:${sha256}`,
      sha256,
      copies: [],
      downloaded: false,
      ...model,
      machines: machines.get(sha256) ?? {},
    }))
    this.#all = remote.length ? [...here, ...remote].sort(byName) : here
  }

  #emit(): void {
    this.#changed(this.state())
  }

  /**
   * Saves what was found out about the files, and answers whether it is saved. Lost, it is only found out again, so what
   * went wrong is for the log and holds up nobody.
   */
  async #keep(): Promise<boolean> {
    try {
      await this.#save()
      return true
    } catch (error) {
      this.#log('could not save what is known about the model files', error)
      return false
    }
  }

  #save(): Promise<void> {
    // Closed: whatever was still under way keeps its changes in memory only, so the folder is left alone.
    if (this.#closed) return this.#saving
    const write = () => writeAtomic(this.#file, JSON.stringify(this.#saved))
    // Saves run one after another; one that failed was reported to its caller and does not stop the next.
    this.#saving = this.#saving.then(write, write)
    return this.#saving
  }
}
