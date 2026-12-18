/**
 * The custom node packs of the ComfyUI PiCreation runs, pinned in `comfyui/nodes.lock.json` of the plugin's data
 * folder: a Comfy Registry pack at an exact version, which the Registry never changes, or, only while the setting
 * 节点包来源 allows GitHub, a repository there at a commit; each with the SHA-256 its archive had when first
 * downloaded, which every later download must match. A lock is a profile: its packs are unpacked into
 * `comfyui/nodes/<profile>/`, the folder ComfyUI is given for custom nodes, and their Python requirements go into an
 * environment the kernel derives from ComfyUI's, so a pack never changes the environment ComfyUI runs in and cannot
 * move one of its pins. The lock records the one before the last change, whose profile is kept to go back to, as is
 * the profile a running ComfyUI loaded, until it starts again. A pack's install script is never run: a pack that has one
 * is installed only when it is on the reviewed list (packSteps.ts), whose steps are done instead, and refused otherwise,
 * as is a requirement that is not a package of an index, since it cannot be pinned by hash.
 */
import { createHash, randomBytes } from 'node:crypto'
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { LogLevel, PluginContext } from '@picreation/plugin-api'
import { stepsOf } from './packSteps.ts'

export interface NodePack {
  /** The Registry's id of the pack, or the repository's name for one from GitHub; the folder it is unpacked into. */
  id: string
  name: string
  source: 'registry' | 'git'
  version?: string
  commit?: string
  /** Where its archive is downloaded from. */
  url: string
  sha256: string
  /** Its Python requirements, as its requirements.txt and pyproject.toml declare them. */
  requirements: string[]
}

export interface NodeLock {
  schemaVersion: 1
  /** The ComfyUI release the packs were installed for. */
  comfyui: string
  /** In the order of their ids, so that the same packs always make the same profile. */
  packs: NodePack[]
  /** The lock before the last add or remove, to go back to; its profile is kept. */
  previous?: NodeLock
}

/** A Comfy Registry pack as the Registry lists it, at the version to install. */
export interface Listed {
  id: string
  name: string
  version: string
  publisher?: string
}

/** A pack to add: a Registry pack at a version, or a GitHub repository (`owner/name`) at a full commit hash. */
export type PackRef = { source: 'registry'; id: string; version: string } | { source: 'git'; repository: string; commit: string }

/**
 * The setting saying where packs may come from: `github` adds GitHub to the Registry, whose packs are scanned before
 * they are listed.
 */
export const SOURCES = 'nodeSources'
const REGISTRY = 'https://api.comfy.org'
/** The profile without packs. */
const EMPTY = 'empty'

/**
 * The ComfyUI release the packs run with, and the requirements it has beyond ComfyUI's environment, which take the
 * place of that environment's pins of the same packages: none for the release the plugin's lock is for.
 */
export interface Release {
  tag: string
  requirements: string[]
}

/** The packages a list of requirements names. */
const named = (requirements: string[]) => [...new Set(requirements.map((r) => /^[A-Za-z0-9][\w.-]*/.exec(r)![0]))]

/** What the node packs need of the plugin's context. */
export type NodeServices = Pick<PluginContext, 'dataDir' | 'net' | 'archive' | 'python' | 'settings'> & {
  log(message: string, level: LogLevel): void
}

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
/** A name that is a folder of its own: not `.`, `..` or a path. */
const FOLDER = /^[A-Za-z0-9][\w.-]{0,99}$/

/** What is read of the Registry's answer for a pack (its `Node`). */
interface RegistryNode {
  id?: unknown
  name?: unknown
  status?: unknown
  publisher?: { id?: unknown; name?: unknown }
  latest_version?: { version?: unknown; status?: unknown; deprecated?: unknown }
}

const VERSION = /^[\w.+-]{1,64}$/
/**
 * A version as the Registry numbers them, the only kind its install endpoint takes; ComfyUI's editor records a commit
 * hash in its place for a pack installed from git or as nightly.
 */
const SEMVER = /^\d+\.\d+\.\d+$/

const isListed = (value: Partial<Listed> | null): value is Listed =>
  typeof value?.id === 'string' &&
  FOLDER.test(value.id) &&
  typeof value.name === 'string' &&
  typeof value.version === 'string' &&
  VERSION.test(value.version) &&
  (value.publisher === undefined || typeof value.publisher === 'string')

/**
 * `node` as listed, when it may be installed: neither it nor its newest version deleted, banned, flagged or pending, and
 * that version not deprecated; undefined otherwise.
 */
function listingOf(node: RegistryNode | null): Listed | undefined {
  const latest = node?.latest_version
  const { id, name, status, publisher } = node ?? {}
  if (typeof id !== 'string' || !FOLDER.test(id) || (status !== undefined && status !== 'NodeStatusActive')) return undefined
  if (typeof latest?.version !== 'string' || !VERSION.test(latest.version) || latest.deprecated === true) return undefined
  if (latest.status !== undefined && latest.status !== 'NodeVersionStatusActive') return undefined
  const by = typeof publisher?.name === 'string' && publisher.name ? publisher.name : publisher?.id
  return {
    id,
    name: typeof name === 'string' && name ? name : id,
    version: latest.version,
    ...(typeof by === 'string' ? { publisher: by } : {}),
  }
}

/** JSON with every object's keys in order, so that the same lock always has the same profile. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

/** The profile of a lock: the folder of its packs, and the name of their environment. */
const profileOf = ({ schemaVersion, comfyui, packs }: NodeLock) =>
  packs.length ? sha256(canonical({ schemaVersion, comfyui, packs })).slice(0, 12) : EMPTY

/** Whether `value` is a lock PiCreation can read, whose pack ids are folders of their own. */
const isLock = (value: Partial<NodeLock> | null | undefined): value is NodeLock =>
  value?.schemaVersion === 1 && Array.isArray(value.packs) && value.packs.every((pack) => FOLDER.test(pack.id))

async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Writes `text` beside `file` and renames it over it, so a crash mid-write leaves the old file whole. */
async function replace(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const next = `${file}.${randomBytes(4).toString('hex')}`
  await writeFile(next, text)
  await rename(next, file)
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )

/** The strings of `dependencies = [...]` under `[project]` in a pyproject.toml. */
function dependencies(pyproject: string): string[] {
  const head = /^\[project\]\s*$/m.exec(pyproject)
  if (!head) return []
  const rest = pyproject.slice(head.index + head[0].length)
  const section = rest.slice(0, /^\[/m.exec(rest)?.index ?? rest.length)
  const start = /^dependencies\s*=\s*\[/m.exec(section)
  if (!start) return []
  // Strings, comments and the closing bracket, in order: a bracket inside a string (`pkg[extra]`) does not close it.
  const token = /"((?:[^"\\]|\\.)*)"|'([^']*)'|#[^\n]*|(\])/g
  token.lastIndex = start.index + start[0].length
  const found: string[] = []
  for (let match = token.exec(section); match && !match[3]; match = token.exec(section)) {
    if (match[1] !== undefined) found.push(JSON.parse(`"${match[1]}"`) as string)
    else if (match[2] !== undefined) found.push(match[2])
  }
  return found
}

/**
 * The requirements the folder of `what` (a pack, a ComfyUI release) declares, refusing one that is not a package of an
 * index: a URL, a git or local source, an editable install or a pip option such as another index.
 */
export async function requirementsOf(dir: string, what: string): Promise<string[]> {
  const listed = (await readOptional(join(dir, 'requirements.txt')))?.split(/\r?\n/) ?? []
  const all = [
    ...listed.map((line) => line.replace(/(^|\s)#.*$/, '').trim()),
    ...dependencies((await readOptional(join(dir, 'pyproject.toml'))) ?? ''),
  ]
  const requirements = [...new Set(all.filter(Boolean))]
  const refused = requirements.find((r) => !/^[A-Za-z0-9]/.test(r) || /@|:\/\/|\s-/.test(r))
  if (refused) throw new Error(`${what}的依赖「${refused}」不是软件包索引上的版本，无法按校验值锁定，所以没有安装`)
  return requirements
}

/**
 * The CUDA major version the PyTorch of the environment of `python` is built for; undefined for a CPU or Metal build. It
 * is read from the `version.py` PyTorch's build writes, as importing PyTorch would load its CUDA libraries.
 */
async function torchCuda(python: string): Promise<string | undefined> {
  // A venv has its Python in bin/ and its packages in lib/python3.x/site-packages; on Windows in Scripts\ and Lib\site-packages.
  const venv = dirname(dirname(python))
  const sites =
    process.platform === 'win32'
      ? [join(venv, 'Lib', 'site-packages')]
      : (await readdir(join(venv, 'lib'))).filter((d) => d.startsWith('python')).map((d) => join(venv, 'lib', d, 'site-packages'))
  for (const site of sites) {
    const version = await readOptional(join(site, 'torch', 'version.py'))
    if (version !== undefined) return /^cuda\b[^=\n]*=\s*['"](\d+)\./m.exec(version)?.[1]
  }
  throw new Error('ComfyUI 的运行环境里没有 PyTorch')
}

/**
 * An environment derived for packs: `requirements` are added to ComfyUI's, and for each of `byCuda`, the package it
 * names for the CUDA major version of ComfyUI's PyTorch.
 */
interface Derivation {
  name: string
  requirements: string[]
  unpin: string[]
  byCuda: Record<string, string>[]
}

export class Nodes {
  readonly #services: NodeServices
  /** The Python environment the packs' environments are derived from. */
  readonly #env: string
  /** The release in use. */
  readonly #release: () => Release
  /** The profile the running ComfyUI loaded its packs from and the environment it runs in, if one runs. */
  readonly #running: () => { profile: string; env: string } | undefined
  #lock: NodeLock
  /** By node class, the Registry pack found for it before, as `comfyui/registry.json` keeps them; read once. */
  #found: Promise<Record<string, Listed>> | undefined
  /** The last write of that file; the next waits for it, so an older one never lands over a newer one. */
  #saving: Promise<void> = Promise.resolve()
  /** The last add or remove; the next waits for it, as both rebuild the profile from the lock. */
  #work: Promise<void> = Promise.resolve()

  constructor(services: NodeServices, env: string, release: () => Release, running: () => { profile: string; env: string } | undefined) {
    this.#services = services
    this.#env = env
    this.#release = release
    this.#running = running
    this.#lock = this.#empty()
  }

  get #root() {
    return join(this.#services.dataDir, 'comfyui', 'nodes')
  }

  get #lockFile() {
    return join(this.#services.dataDir, 'comfyui', 'nodes.lock.json')
  }

  #empty(): NodeLock {
    return { schemaVersion: 1, comfyui: this.#release().tag, packs: [] }
  }

  /** Reads the lock; none means no packs. */
  async start(): Promise<void> {
    const text = await readOptional(this.#lockFile)
    if (text === undefined) {
      this.#lock = this.#empty()
      return
    }
    const lock = JSON.parse(text) as Partial<NodeLock> | null
    if (!isLock(lock) || (lock.previous && !isLock(lock.previous)))
      throw new Error(`${this.#lockFile} 不是 PiCreation 能读的节点包锁定文件`)
    this.#lock = lock
  }

  /** The packs installed, and their profile. */
  state(): { packs: NodePack[]; profile: string } {
    return { packs: this.#lock.packs, profile: profileOf(this.#lock) }
  }

  /** The folder ComfyUI loads the installed packs from. */
  folder(): string {
    return join(this.#root, profileOf(this.#lock))
  }

  /**
   * The Python environment ComfyUI runs in with the installed packs and the release in use: ComfyUI's own while they
   * require nothing.
   */
  env(): string {
    const derived = this.#derivation(this.#lock, this.#release())
    return derived ? `${this.#env}+${derived.name}` : this.#env
  }

  /** That environment's Python; rejects in words for the user while it cannot be had. */
  async python(): Promise<string> {
    const derived = this.#derivation(this.#lock, this.#release())
    if (!derived) return this.#services.python.ready(this.#env)
    const env = this.env()
    try {
      return await this.#services.python.ready(env)
    } catch (error) {
      // The kernel drops a derived environment once ComfyUI's own is replaced, as it pins what that one had.
      this.#services.log(`the environment ${env} is derived again: ${message(error)}`, 'info')
    }
    await this.#derive(derived)
    return this.#services.python.ready(env)
  }

  /**
   * Derives the environment the installed packs run in with `release`, before it is put in use; rejects with why it
   * cannot be, uv's reason for requirements that conflict included.
   */
  prepare(release: Release): Promise<void> {
    return this.#serial(async () => {
      const derived = this.#derivation(this.#lock, release)
      if (derived) await this.#derive(derived)
    })
  }

  /** Installs `ref`, in place of the pack of the same id; rejects with why it was not installed, leaving the packs as they were. */
  add(ref: PackRef): Promise<void> {
    return this.#serial(async () => {
      const pack = await this.#resolve(ref)
      const same = this.#lock.packs.find((p) => p.id === pack.id)
      if (same && same.url === pack.url) return
      // One removed by the last change is checked against the SHA-256 recorded when it was first downloaded.
      const sha256 = this.#lock.previous?.packs.find((p) => p.url === pack.url)?.sha256 ?? ''
      await this.#build([...this.#lock.packs.filter((p) => p.id !== pack.id), { ...pack, sha256, requirements: [] }])
    })
  }

  /** Uninstalls the pack `id`; the profile with it stays, to go back to. */
  remove(id: string): Promise<void> {
    return this.#serial(async () => {
      if (this.#lock.packs.some((p) => p.id === id)) await this.#build(this.#lock.packs.filter((p) => p.id !== id))
    })
  }

  /**
   * The Registry pack that provides node class `type`, at its newest version; null when the Registry has none that may
   * be installed. A pack found is kept, so each class is looked up once; one not found is looked up again the next time,
   * as it may be published since.
   */
  async find(type: string): Promise<Listed | null> {
    const found = await (this.#found ??= this.#readFound())
    if (found[type]) return found[type]
    const answer = await this.#services.net.fetch(`${REGISTRY}/comfy-nodes/${encodeURIComponent(type)}/node`)
    if (answer.status === 404) return null
    if (answer.status !== 200) throw new Error(`Comfy Registry 返回 HTTP ${answer.status}`)
    const listed = listingOf(answer.json<RegistryNode | null>())
    if (!listed) return null
    found[type] = listed
    const file = join(this.#services.dataDir, 'comfyui', 'registry.json')
    this.#saving = this.#saving.then(() => replace(file, JSON.stringify(found)))
    await this.#saving
    return listed
  }

  /**
   * The Registry's pack `id` as it lists it now, to name it and its publisher before it is installed: at `recorded`, the
   * version a workflow was made with, when the Registry has that version and it is active and not deprecated, else at
   * its newest.
   */
  async listing(id: string, recorded?: string): Promise<Listed> {
    if (!FOLDER.test(id)) throw new Error(`「${id}」不是 Comfy Registry 上的节点包`)
    const answer = await this.#services.net.fetch(`${REGISTRY}/nodes/${id}`)
    if (answer.status !== 200) throw new Error(`Comfy Registry 上没有节点包「${id}」（HTTP ${answer.status}）`)
    const listed = listingOf(answer.json<RegistryNode | null>())
    if (!listed) throw new Error(`Comfy Registry 已不提供节点包「${id}」`)
    if (!recorded || recorded === listed.version || !SEMVER.test(recorded)) return listed
    const version = await this.#services.net.fetch(`${REGISTRY}/nodes/${id}/versions/${recorded}`)
    if (version.status === 404) return listed
    if (version.status !== 200) throw new Error(`Comfy Registry 返回 HTTP ${version.status}`)
    const { status, deprecated } = version.json<{ status?: unknown; deprecated?: unknown } | null>() ?? {}
    return status === 'NodeVersionStatusActive' && deprecated !== true ? { ...listed, version: recorded } : listed
  }

  /** The packs found before; a file that is not JSON is only logged, as what it held is looked up again. */
  async #readFound(): Promise<Record<string, Listed>> {
    const file = join(this.#services.dataDir, 'comfyui', 'registry.json')
    let saved: Record<string, Partial<Listed> | null> | null
    try {
      saved = JSON.parse((await readOptional(file)) ?? '{}') as typeof saved
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      this.#services.log(`${file} is not JSON, so its packs are looked up again: ${error.message}`, 'warn')
      return {}
    }
    return Object.fromEntries(Object.entries(saved ?? {}).filter((entry): entry is [string, Listed] => isListed(entry[1])))
  }

  #serial(work: () => Promise<void>): Promise<void> {
    const turn = this.#work.then(work)
    this.#work = turn.catch(() => undefined)
    return turn
  }

  /**
   * The environment derived for `lock`'s packs with `release`, named after the profile alone while the release requires
   * nothing of its own; undefined when neither requires anything.
   */
  #derivation(lock: NodeLock, release: Release): Derivation | undefined {
    const packs = lock.packs.flatMap((pack) => pack.requirements)
    const byCuda = lock.packs.flatMap((pack) => {
      const packages = stepsOf(pack)?.byCuda
      return packages ? [packages] : []
    })
    if (!packs.length && !release.requirements.length && !byCuda.length) return undefined
    const profile = profileOf(lock)
    return {
      name: release.requirements.length ? sha256(`${release.tag}\n${profile}`).slice(0, 12) : profile,
      requirements: [...new Set([...release.requirements, ...packs])],
      unpin: named(release.requirements),
      byCuda,
    }
  }

  /** Where `ref` is downloaded from, after checking it names a pack and may be installed. */
  async #resolve(ref: PackRef): Promise<Omit<NodePack, 'sha256' | 'requirements'>> {
    if (ref.source === 'git') {
      if (this.#services.settings.get(SOURCES) !== 'github')
        throw new Error(
          '只能安装 Comfy Registry 上的节点包：要从 GitHub 安装，请先在 ComfyUI 的设置中把「节点包来源」改为「也允许 GitHub」',
        )
      const [owner, name] = ref.repository.split('/')
      if (!owner || !name || !FOLDER.test(owner) || !FOLDER.test(name) || ref.repository.split('/').length !== 2)
        throw new Error(`「${ref.repository}」不是 GitHub 上的仓库名（所有者/仓库）`)
      if (!/^[0-9a-f]{40}$/.test(ref.commit)) throw new Error('从 GitHub 安装节点包要给出完整的提交哈希（40 位）')
      return { id: name, name, source: 'git', commit: ref.commit, url: `https://github.com/${owner}/${name}/archive/${ref.commit}.tar.gz` }
    }
    if (!FOLDER.test(ref.id) || !VERSION.test(ref.version))
      throw new Error(`「${ref.id}」${ref.version} 不是 Comfy Registry 上的节点包版本`)
    const answer = await this.#services.net.fetch(`${REGISTRY}/nodes/${ref.id}/install?version=${encodeURIComponent(ref.version)}`)
    if (answer.status !== 200) throw new Error(`Comfy Registry 上没有节点包「${ref.id}」的 ${ref.version} 版（HTTP ${answer.status}）`)
    const { downloadUrl } = answer.json<{ downloadUrl?: unknown }>()
    if (typeof downloadUrl !== 'string' || !downloadUrl.startsWith('https://'))
      throw new Error(`Comfy Registry 没有给出节点包「${ref.id}」${ref.version} 的下载地址`)
    return { id: ref.id, name: ref.id, source: 'registry', version: ref.version, url: downloadUrl }
  }

  /**
   * Unpacks `packs` into a new profile and derives their environment; only once both are done does the lock name them,
   * so a pack refused or a failed build leaves the packs in use as they were. A pack without a SHA-256 is new: it is
   * recorded from this download.
   */
  async #build(packs: NodePack[]): Promise<void> {
    const staging = join(this.#root, `.staging-${randomBytes(4).toString('hex')}`)
    const downloads = join(this.#root, '.downloads')
    try {
      await mkdir(staging, { recursive: true })
      const built: NodePack[] = []
      for (const pack of [...packs].sort((a, b) => (a.id < b.id ? -1 : 1)))
        built.push(await this.#unpack(pack, downloads, join(staging, pack.id)))
      const before: NodeLock = { schemaVersion: 1, comfyui: this.#lock.comfyui, packs: this.#lock.packs }
      const lock: NodeLock = { schemaVersion: 1, comfyui: this.#release().tag, packs: built, previous: before }
      const profile = profileOf(lock)
      const derived = this.#derivation(lock, this.#release())
      if (derived) await this.#derive(derived)
      // A profile made before was renamed into place whole, and a ComfyUI may be running from it.
      if (!(await exists(join(this.#root, profile)))) await rename(staging, join(this.#root, profile))
      // Written beside it and renamed over it, so a crash mid-write leaves the old lock whole.
      const next = `${this.#lockFile}.${randomBytes(4).toString('hex')}`
      await writeFile(next, `${JSON.stringify(lock, null, 2)}\n`)
      await rename(next, this.#lockFile)
      this.#lock = lock
      // The profile before stays for going back, the one ComfyUI runs from until it starts again; older ones go.
      const kept = new Set([profile, profileOf(before), this.#running()?.profile])
      for (const name of await readdir(this.#root))
        if (!name.startsWith('.') && !kept.has(name)) await rm(join(this.#root, name), { recursive: true, force: true })
    } finally {
      await rm(staging, { recursive: true, force: true })
      await rm(downloads, { recursive: true, force: true })
    }
  }

  /**
   * Builds `derivation`, with the package each reviewed install script installs for the CUDA the PyTorch of ComfyUI's
   * environment is built for. That is read on each build, as a replaced environment may have another CUDA, and the
   * kernel drops the derived ones when it is replaced.
   */
  async #derive({ name, requirements, unpin, byCuda }: Derivation): Promise<void> {
    const running = this.#running()?.env
    const keep = running?.startsWith(`${this.#env}+`) ? [running.slice(this.#env.length + 1)] : []
    const cuda = byCuda.length ? await torchCuda(await this.#services.python.ready(this.#env)) : undefined
    const forCuda = cuda ? byCuda.flatMap((packages) => packages[cuda] ?? []) : []
    const all = [...new Set([...requirements, ...forCuda])]
    const extra = { name, requirements: all, keep, ...(unpin.length ? { unpin } : {}) }
    const derived = await this.#services.python.derive(this.#env, extra)
    if ('conflict' in derived) throw new Error(`依赖与 ComfyUI 运行环境冲突，没有安装：${derived.conflict}`)
  }

  /** Downloads `pack` and unpacks it into `into`, checking what it holds; resolves with its SHA-256 and requirements. */
  async #unpack(pack: NodePack, downloads: string, into: string): Promise<NodePack> {
    const archive = join(downloads, `${pack.id}${pack.source === 'git' ? '.tar.gz' : '.zip'}`)
    await mkdir(downloads, { recursive: true })
    await this.#services.net.download(pack.url, archive, pack.sha256 ? { sha256: pack.sha256 } : {})
    const hash = sha256(await readFile(archive))
    if (pack.sha256 && hash !== pack.sha256)
      throw new Error(`节点包「${pack.name}」这次下载到的文件与第一次的不同（SHA-256 不符），所以没有安装`)
    const unpacked = `${into}.unpacked`
    await this.#services.archive.extract(archive, unpacked)
    await rm(archive)
    // GitHub's archives hold one folder named after the commit; the Registry's hold the pack itself.
    const top = await readdir(unpacked)
    const only = top.length === 1 ? join(unpacked, top[0]!) : undefined
    const root = only && (await stat(only)).isDirectory() ? only : unpacked
    const script = (await exists(join(root, 'install.py'))) ? await readFile(join(root, 'install.py')) : undefined
    const steps = script && stepsOf(pack)
    if (script && !steps) throw new Error(`不支持：${pack.name} 需要运行安装脚本，PiCreation 不运行安装脚本`)
    if (script && steps && sha256(script) !== steps.script) throw new Error(`不支持：${pack.name} 的安装脚本已改变，等待 PiCreation 审查`)
    const own = await requirementsOf(root, `节点包「${pack.name}」`)
    // The package a script installs by CUDA is left out, as that is chosen when the environment is derived.
    const requirements = steps?.requirements ? [...new Set([...own, ...steps.requirements])] : own
    await rename(root, into)
    await rm(unpacked, { recursive: true, force: true })
    return { ...pack, sha256: hash, requirements }
  }
}
