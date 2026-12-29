/**
 * A whole project as one file, `.picreation`: a zip of a manifest, project.json as saved with its models named as
 * anything given to others names them (`pathFreeChanges`), its ledger when there is one, and the assets the document
 * uses, stored. Nothing else of the project goes in, neither its shares, kept runs, trash nor older project files, and
 * nothing of the app's (preferences, plugin settings, credentials), so opening a bundle can never set a path, a program
 * to run or a secret. Unpacking checks every entry against the manifest and every asset against its hash before the
 * project appears, and never lands on a folder that is there.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import type { ModelEntry } from '@picreation/plugin-api'
import { explainIssues } from '@picreation/plugin-api/issues'
import { z } from 'zod'
import { referencedAssets } from './assetUsage'
import { extract } from './extract'
import { LEDGER } from './ledger'
import { FORMAT, type RawProject } from './formats'
import { MESH_BYTES } from './mesh'
import { parseProjectFile, projectMesh, sourceProblem, unusable } from './project'
import type { BackendInfo, Contribution, NeededModel, Offers } from './shared/api'
import { cleanName } from './shared/delivery'
import { pathFreeChanges, type StepFields } from './shared/exported'
import { IMAGE, offersFor, readImage, type ImageParams, type Recipe } from './shared/image'
import { ASSET_ID, MESH_ID } from './shared/mediaId'
import { autoV2, entryFor, entryOf, pathFree, pathIn, refHash, type FileFacts } from './shared/models'
import { SOURCE_BYTES, SOURCE_TOO_LARGE } from './shared/calls/assets'
import { BUNDLE_EXTENSION } from './shared/calls/bundle'
import { APP, pluginOf } from './shared/nodeTypes'
import { KernelError } from './shared/rpc'
import { ZipWriter } from './zip'

/** The largest bundle: what a zip without zip64 holds. */
export const BUNDLE_LIMIT = 0xffffffff

const MANIFEST = 'picreation-project.json'
const PROJECT = 'project.json'
/** The largest ledger a bundle holds: what the project spent is kept beside the document, not in it, and travels with it. */
const LEDGER_LIMIT = 16 * 1024 * 1024
/** The largest manifest or project.json a bundle may hold: as large as a call's body, which carries a whole document. */
const DOCUMENT_LIMIT = 32 * 1024 * 1024
/** How long an upload is kept when it is never imported, such as when its page closed first. */
const UPLOAD_KEPT_MS = 24 * 60 * 60 * 1000

const neededSchema = z.object({
  ref: z.string(),
  name: z.string(),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  autov2: z.string().optional(),
  alternates: z.array(z.string()).optional(),
  kind: z.string().optional(),
  // Only web addresses: the report offers them for downloading.
  sources: z.array(z.url({ protocol: /^https?$/ })),
  present: z.boolean(),
}) satisfies z.ZodType<NeededModel>

const manifestSchema = z.object({
  bundle: z.literal(1),
  /** The app version and the project format that wrote it. */
  app: z.string(),
  format: z.int().positive(),
  name: z.string(),
  /** In ms since the epoch. */
  exportedAt: z.number(),
  assets: z.array(z.object({ id: z.string().regex(ASSET_ID), bytes: z.int().min(0) })),
  models: z.array(neededSchema),
  plugins: z.array(z.object({ id: z.string(), version: z.string() })),
})
export type BundleManifest = z.infer<typeof manifestSchema>

const gone = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
const refused = (message: string) => new KernelError('refused', message)

type RefKind = 'model' | 'lora' | 'vae'
interface Ref {
  ref: string
  kind: RefKind
  /** The model of the recipe that names it, whose backend offers its LoRAs and VAEs. */
  model: string
  /** The pictures that name it, which may know its file's hash. */
  pictures: FileFacts[]
}

/** The models, LoRAs and VAEs named by the pictures' recipes and the recipes their results were made from, once each. */
export function refsOf(document: ProjectDocument): Ref[] {
  const refs = new Map<string, Ref>()
  for (const node of Object.values(document.nodes)) {
    const p = readImage(node)
    for (const recipe of p ? [p.recipe, ...p.results.map((r) => r.made?.recipe)] : []) {
      if (!recipe) continue
      const add = (ref: string, kind: RefKind) => {
        // '' is the model's own VAE.
        if (!ref) return
        const known = refs.get(ref) ?? { ref, kind, model: recipe.model, pictures: [] }
        if (p && !known.pictures.includes(p)) known.pictures.push(p)
        refs.set(ref, known)
      }
      add(recipe.model, 'model')
      for (const lora of recipe.loras) add(lora.id, 'lora')
      add(recipe.vae, 'vae')
    }
  }
  return [...refs.values()]
}

/**
 * Whether this machine has `model`: a file of its hash, or one of its alternates, in the library, or, when its hash is
 * not known, a backend offering it.
 */
export function hasModel(model: Pick<NeededModel, 'ref' | 'sha256' | 'alternates'>, info: BackendInfo, library: ModelEntry[]): boolean {
  if (library.some((e) => model.alternates?.includes(e.id))) return true
  if (model.sha256) return library.some((e) => e.sha256 === model.sha256)
  // A remote machine's backend offers what that machine has.
  const here = new Set(info.backends.filter((b) => b.machine === undefined).map((b) => b.id))
  const offered = (o: Offers) => [...o.loras, ...o.vaes].some((c) => c.id === model.ref)
  return (
    info.models.some((m) => here.has(m.backend) && m.id === model.ref) || info.backends.some((b) => here.has(b.id) && offered(b.offers))
  )
}

/**
 * What the document's recipes need, told from the backends' choices, the model library's entries for their files and
 * what the pictures that name them know. The manifest goes to whoever the bundle is given to, so it names each by its
 * hash, else by its file's name, never by a path (`pathFree`); whether this machine has it is told from the id itself.
 */
export function neededModels(document: ProjectDocument, info: BackendInfo, library: ModelEntry[]): NeededModel[] {
  return refsOf(document).map(({ ref: id, kind, model, pictures }) => {
    const offers = offersFor(info, model)
    const choice =
      kind === 'model' ? info.models.find((m) => m.id === id) : (kind === 'lora' ? offers.loras : offers.vaes).find((c) => c.id === id)
    const held = pathIn(id)
    // A server's choices name their file by its hash alone, as its members get no paths. A file no backend offers now
    // may still be in the library.
    const entry = (choice && entryOf(choice, library)) ?? (held && entryFor(library, held.path))
    const sources = [entry?.source.url, entry?.source.page].filter((u): u is string => u !== undefined && /^https?:\/\//.test(u))
    const facts: FileFacts = {
      recipe: null,
      results: pictures.flatMap((p) => [...(p.recipe ? [{ made: { recipe: p.recipe } }] : []), ...p.results]),
    }
    const ref = held && entry?.sha256 ? `sha256:${entry.sha256}` : pathFree(kind, id, facts)
    const sha256 = entry?.sha256 ?? refHash(ref)
    const needed = {
      ref,
      name: entry?.card.name ?? choice?.name ?? (sha256 && held ? pathFree(kind, id, { recipe: null, results: [] }) : ref),
      ...(sha256 ? { sha256, autov2: autoV2(sha256) } : {}),
      kind: entry?.kind ?? kind,
      sources: [...new Set(sources)],
    }
    // Whether this machine has it is told as before the picture's hash was known: a backend here offering the id is enough.
    const here = { ref: id, ...(entry?.sha256 ? { sha256: entry.sha256 } : {}) }
    return { ...needed, present: hasModel(here, info, library) }
  })
}

type Declared = Pick<Contribution, 'plugin' | 'version' | 'id'>

/** The plugins whose node types the document holds or whose backends run its recipes' models; the app is none. */
export function usedPlugins(
  document: ProjectDocument,
  info: BackendInfo,
  declared: { nodeTypes: Declared[]; backends: Declared[] },
): { id: string; version: string }[] {
  const used = new Map<string, string>()
  const note = (entry: Declared | undefined) => {
    if (entry && entry.plugin !== APP) used.set(entry.plugin, entry.version)
  }
  for (const node of Object.values(document.nodes)) note(declared.nodeTypes.find((e) => e.plugin === pluginOf(node.type)))
  for (const { ref, kind } of refsOf(document)) {
    const backend = kind === 'model' ? info.models.find((m) => m.id === ref)?.backend : undefined
    note(declared.backends.find((e) => e.id === backend))
  }
  return [...used].map(([id, version]) => ({ id, version }))
}

/** A bundle's contents, read when it is asked for: the files it copies from are read as it is written. */
export interface Bundle {
  manifest: BundleManifest
  project: Uint8Array
  ledger: Uint8Array | null
  assets: { id: string; path: string }[]
}

/** The size of the file at `path`; null when there is none. */
const sizeOf = (path: string) =>
  stat(path).then(
    (s) => s.size,
    (error: unknown) => {
      if (gone(error)) return null
      throw error
    },
  )

/** The ledger of the project in `dir`, whole lines only; null when it has none. */
async function readLedger(dir: string): Promise<Uint8Array | null> {
  const size = await sizeOf(join(dir, LEDGER))
  if (size === null) return null
  if (size > LEDGER_LIMIT) throw refused('花费记录超过 16 MB，项目文件装不下')
  const bytes = await readFile(join(dir, LEDGER))
  // Runs and agents append as they spend, so the last line may be half written; it goes in the next export.
  return bytes.subarray(0, bytes.lastIndexOf(0x0a) + 1)
}

/** An unreadable card must not silently bypass the model checks by giving an invalid mesh id or placement. */
function mentionsMesh(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  if ('mesh' in value || ('kind' in value && (value.kind === 'scene3d' || value.kind === 'model3d'))) return true
  if ('asset' in value && typeof value.asset === 'string' && MESH_ID.test(value.asset)) return true
  return Object.values(value).some(mentionsMesh)
}

/** Grouped outputs and editable scenes travel as a whole, including sources used only in a previous run. */
function bundleImage(node: NodeRecord, files: Set<string>): ImageParams | null {
  const p = readImage(node)
  if (!p) {
    if (node.type === IMAGE && mentionsMesh(node.params)) throw refused('三维素材记录损坏，请检查模型和预览')
    return null
  }
  const include = (media: Pick<ImageParams['results'][number], 'asset' | 'poster' | 'mesh'>) => {
    files.add(media.asset)
    if (media.poster) files.add(media.poster)
    if (media.mesh) files.add(media.mesh)
  }
  const scene = (recipe: Recipe | null | undefined) => {
    const studio = recipe?.creation?.studio
    if (studio?.spec.kind !== 'scene3d' && studio?.spec.kind !== 'model3d') return false
    for (const media of studio.media) include(media)
    return true
  }
  scene(p.recipe)
  for (const result of p.results) {
    if (scene(result.made?.recipe) && !result.mesh) throw refused('三维成品缺少模型，请重新生成后再导出项目')
    if (!result.extras && !result.mesh) continue
    include(result)
    for (const extra of result.extras ?? []) include(extra)
  }
  return p
}

async function bundleMesh(path: string, id: string): Promise<Buffer> {
  try {
    return (await projectMesh(path, id)).bytes
  } catch (error) {
    if (error instanceof KernelError && error.code === 'invalid') throw refused(error.message)
    throw error
  }
}

/**
 * What a bundle of the project in `dir` holds, read now from its saved project.json, so that must be saved first.
 * `assetPath` finds each asset, as every reader of an asset does. The bundle goes to whoever it is given to, so no
 * picture in it names a model by a path; `fields` gives the settings of each step kind, to tell which name a model.
 */
export async function bundleOf(o: {
  dir: string
  app: string
  assetPath(id: string): string | null
  models: NeededModel[]
  plugins: { id: string; version: string }[]
  fields: StepFields
}): Promise<Bundle> {
  // Opening a project brings its file up to the current format and saves it, so what is saved is one.
  const file = JSON.parse(await readFile(join(o.dir, PROJECT), 'utf8')) as { name: string; document: ProjectDocument }
  const grouped = new Set<string>()
  const nodes = Object.entries(file.document.nodes).map(([id, node]) => {
    const p = bundleImage(node, grouped)
    return [id, p ? { ...node, params: { ...node.params, ...pathFreeChanges(p, o.fields) } } : node] as const
  })
  const project = Buffer.from(JSON.stringify({ ...file, document: { ...file.document, nodes: Object.fromEntries(nodes) } }, null, 2))
  const assets: { id: string; path: string; bytes: number }[] = []
  for (const id of [...referencedAssets([file.document])].sort()) {
    if (MESH_ID.test(id) && !grouped.has(id)) continue
    const path = o.assetPath(id)
    const bytes = path === null ? null : await sizeOf(path)
    if (bytes === null && grouped.has(id)) throw refused('创作工具的成品或附加素材丢失，请恢复素材后再导出项目')
    if (path !== null && bytes !== null) assets.push({ id, path, bytes })
  }
  return projectBundle({ app: o.app, name: file.name, models: o.models, plugins: o.plugins }, project, assets, await readLedger(o.dir))
}

/** Only the file identities and sizes travel in the manifest, never the paths used to read them. */
export function projectBundle(
  { app, name, models, plugins }: Pick<BundleManifest, 'app' | 'name' | 'models' | 'plugins'>,
  project: Uint8Array,
  assets: { id: string; path: string; bytes: number }[],
  ledger: Uint8Array | null,
): Bundle {
  const manifest: BundleManifest = {
    bundle: 1,
    app,
    format: FORMAT,
    name,
    exportedAt: Date.now(),
    assets: assets.map(({ id, bytes }) => ({ id, bytes })),
    models,
    plugins,
  }
  return { manifest, project, ledger, assets: assets.map(({ id, path }) => ({ id, path })) }
}

/** Writes `bundle` as a zip, piece by piece; `write` resolves when it can take the next piece. */
export async function writeBundle(bundle: Bundle, write: (chunk: Uint8Array) => Promise<void>): Promise<void> {
  // Recognition results can take more space than the pictures. Never write a bundle we cannot open again.
  atMost(PROJECT, DOCUMENT_LIMIT)(bundle.project.byteLength)
  const manifest = Buffer.from(JSON.stringify(bundle.manifest, null, 2))
  atMost(MANIFEST, DOCUMENT_LIMIT)(manifest.byteLength)
  const zip = new ZipWriter(write)
  await zip.add(MANIFEST, manifest, true)
  await zip.add(PROJECT, bundle.project, true)
  if (bundle.ledger) await zip.add(LEDGER, bundle.ledger, true)
  for (const { id, path } of bundle.assets) {
    // Downloads can start well after the manifest was made. Only write the bytes whose hash and contents we checked.
    if (MESH_ID.test(id)) await zip.add(`assets/${id}`, await bundleMesh(path, id))
    else await zip.addFile(`assets/${id}`, path)
  }
  await zip.finish()
}

/** Writes `bundle` at `temp`, then moves it to the new file `path` beside that, never over one. */
export async function saveBundle(bundle: Bundle, temp: string, path: string): Promise<void> {
  const handle = await open(temp, 'wx')
  try {
    // writeFile, unlike write, goes on until the whole piece is written.
    await writeBundle(bundle, (chunk) => handle.writeFile(chunk))
    await handle.sync()
  } finally {
    await handle.close()
  }
  await publishArchive(temp, path)
}

export async function publishArchive(temp: string, path: string): Promise<void> {
  // A rename would replace a file that took the name meanwhile, and not every disk has links, which would not.
  await (await open(path, 'wx')).close()
  try {
    await rename(temp, path)
  } catch (error) {
    await rm(path, { force: true })
    throw error
  }
}

/** The size of entry `name` unpacked at `path`, which must be a plain file: a link could lead anywhere. Null when absent. */
async function entrySize(path: string, name: string): Promise<number | null> {
  const info = await lstat(path).catch((error: unknown) => {
    if (gone(error)) return null
    throw error
  })
  if (info && !info.isFile()) throw refused(`项目文件里的 ${name} 不是普通文件`)
  return info?.size ?? null
}

async function readManifest(path: string): Promise<BundleManifest> {
  if ((await entrySize(path, MANIFEST)) === null) throw refused(`这不是 PiCreation 项目文件：里面没有 ${MANIFEST}`)
  let json: unknown
  try {
    json = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    throw refused(`项目文件的 ${MANIFEST} 不是 JSON`)
  }
  const parsed = manifestSchema.safeParse(json)
  if (!parsed.success) throw refused(`项目文件的 ${MANIFEST} 不对：${explainIssues({ issues: parsed.error.issues.slice(0, 1) })}`)
  return parsed.data
}

/** The size of a regular asset whose bytes match its name. Refuses missing or damaged files. */
export async function checkAsset(path: string, id: string): Promise<number> {
  const size = await entrySize(path, `assets/${id}`)
  if (size === null) throw refused(`项目文件里缺少 assets/${id}`)
  if (MESH_ID.test(id)) {
    await bundleMesh(path, id)
    return size
  }
  const hash = createHash('sha256')
  let first = true
  for await (const piece of createReadStream(path)) {
    const bytes = piece as Buffer
    if (first && bytes.toString('latin1', 0, 4) === 'glTF') throw refused('三维模型不能当作图片、视频或声音')
    first = false
    hash.update(bytes)
  }
  if (hash.digest('hex') !== id.slice(0, 64)) throw refused(`项目文件里的 assets/${id} 已损坏：内容和名字对不上`)
  // A workflow's JSON is read as one later, so it is held to what a dropped one is.
  const problem = id.endsWith('.json') ? sourceProblem(await readFile(path, 'utf8')) : null
  if (problem) throw refused(problem)
  return size
}

/** Refuses a ledger with a line that is not JSON. */
async function checkLedger(path: string): Promise<void> {
  if ((await entrySize(path, LEDGER)) === null) return
  const lines = (await readFile(path, 'utf8')).split('\n')
  if (lines.at(-1) === '') lines.pop()
  lines.forEach((line, i) => {
    try {
      JSON.parse(line)
    } catch {
      throw refused(`项目文件里的花费记录第 ${i + 1} 行不是 JSON`)
    }
  })
}

/** Checks of an entry's size, made before any of it is written: a few deflated megabytes can unpack to gigabytes. */
type SizeCheck = (size: number) => true
const atMost =
  (path: string, limit: number): SizeCheck =>
  (size) => {
    if (size > limit) throw refused(`项目文件里的 ${path} 超过 ${limit / 1024 / 1024} MB`)
    return true
  }
const exactly =
  (path: string, bytes: number): SizeCheck =>
  (size) => {
    if (size !== bytes) throw refused(`项目文件里 ${path} 的大小和清单上的不一样`)
    return true
  }

/** Unpacks `archive` into `into`; what is wrong with the archive is refused, while a fault of the disk is the kernel's. */
async function unpackChecked(archive: string, into: string, only: (path: string, size: number) => boolean): Promise<void> {
  try {
    await extract(archive, into, { only })
  } catch (error) {
    // A system call's error, such as a full disk, is not the bundle's.
    if (error instanceof KernelError || (error instanceof Error && 'syscall' in error)) throw error
    throw unusable(error)
  }
}

/**
 * Unpacks the bundle `archive` into a new folder of `projects`, named by `freeName` after the project, and returns it
 * with the project's name, which is the folder's where the project's own was taken, document and the bundle's manifest.
 * Everything is checked in `temp` first, a hidden folder of `projects` that is not there yet and that the caller removes
 * when anything fails (`Unfinished`), so a refused bundle leaves nothing behind.
 */
export async function unpackBundle(
  archive: string,
  temp: string,
  projects: string,
  freeName: (base: string) => Promise<string>,
): Promise<{ dir: string; name: string; document: ProjectDocument; manifest: BundleManifest }> {
  const manifestFits = atMost(MANIFEST, DOCUMENT_LIMIT)
  await unpackChecked(archive, temp, (path, size) => path === MANIFEST && manifestFits(size))
  const manifest = await readManifest(join(temp, MANIFEST))
  const listed = new Map<string, SizeCheck>([
    [MANIFEST, manifestFits],
    [PROJECT, atMost(PROJECT, DOCUMENT_LIMIT)],
    [LEDGER, atMost(LEDGER, LEDGER_LIMIT)],
  ])
  // Check files read whole before extracting any of them.
  for (const { id, bytes } of manifest.assets) {
    const path = `assets/${id}`
    if (listed.has(path)) throw refused('项目文件的清单有重复的素材')
    if (id.endsWith('.json') && bytes > SOURCE_BYTES) throw refused(SOURCE_TOO_LARGE)
    if (MESH_ID.test(id)) atMost('三维模型', MESH_BYTES)(bytes)
    listed.set(path, exactly(path, bytes))
  }
  await unpackChecked(archive, temp, (path, size) => {
    const fits = listed.get(path)
    if (!fits) throw refused(`项目文件里有清单上没有的文件：${path}`)
    return fits(size)
  })
  for (const { id } of manifest.assets) await checkAsset(join(temp, 'assets', id), id)
  await checkLedger(join(temp, LEDGER))
  if ((await entrySize(join(temp, PROJECT), PROJECT)) === null) throw refused(`项目文件里缺少 ${PROJECT}`)
  const text = await readFile(join(temp, PROJECT), 'utf8')
  let file: ReturnType<typeof parseProjectFile>
  try {
    file = parseProjectFile(JSON.parse(text) as RawProject)
  } catch (error) {
    // Nothing but the bundle's contents can make these fail, a newer format among them.
    throw unusable(error)
  }
  const grouped = new Set<string>()
  for (const node of Object.values(file.document.nodes)) bundleImage(node, grouped)
  for (const id of grouped) {
    if (!listed.has(`assets/${id}`)) throw refused('项目文件的清单缺少创作工具的成品或附加素材，请重新导出项目')
  }
  if (manifest.assets.some(({ id }) => MESH_ID.test(id) && !grouped.has(id))) throw refused('三维模型没有对应的项目预览')
  await rm(join(temp, MANIFEST))
  const asked = cleanName(manifest.name)
  const free = await freeName(asked)
  // A name taken already is taken by the project too, as its folder's: two of one name would not tell apart.
  const name = free === asked ? file.name : free
  if (name !== file.name) await writeFile(join(temp, PROJECT), JSON.stringify({ ...(JSON.parse(text) as RawProject), name }, null, 2))
  const dir = join(projects, free)
  await rename(temp, dir)
  return { dir, name, document: file.document, manifest }
}

/** Where upload `id` is kept in `folder`. */
export const uploadPath = (folder: string, id: string): string => join(folder, `${id}.${BUNDLE_EXTENSION}`)

/** Keeps an uploaded bundle in `folder` and returns its id. Uploads left there for a day are removed first. */
export async function receiveUpload(folder: string, body: AsyncIterable<Uint8Array>): Promise<string> {
  await mkdir(folder, { recursive: true })
  const now = Date.now()
  for (const name of await readdir(folder)) {
    const old = await stat(join(folder, name)).then(
      (s) => now - s.mtimeMs > UPLOAD_KEPT_MS,
      // Imported, and so removed, since it was listed.
      (error: unknown) => {
        if (gone(error)) return false
        throw error
      },
    )
    if (old) await rm(join(folder, name), { force: true })
  }
  const id = randomUUID()
  const path = uploadPath(folder, id)
  try {
    // Opened first: a stream that fails before its file is open makes it after the removal below.
    const file = await open(path, 'wx')
    await pipeline(body, file.createWriteStream())
  } catch (error) {
    await rm(path, { force: true })
    throw error
  }
  return id
}
