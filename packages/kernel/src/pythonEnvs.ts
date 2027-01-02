/**
 * The Python environments plugins run their servers in, all built here from each plugin's own lock. `uv sync --frozen`
 * would fetch from the URLs in uv.lock and ignore every mirror, so the lock is exported to requirements with its hashes
 * and installed one package index at a time, from the indexes Net ranks for it: every file is checked against the
 * lock's hash whichever index serves it and only wheels are installed, never built, so a mirror can only be slow or
 * missing, never change what is installed.
 *
 * Each combination of lock, PyTorch build and Python gets a directory of its own under envs/<plugin>/, which is never
 * changed once its marker (picreation.json) is written: a directory without one is an install that did not finish.
 * envs/<plugin>/<id>.json names the active one and the one before it, kept for rollback; older ones are deleted.
 * Every uv call shares one cache (uv links from it, so a second environment with PyTorch costs little disk) and the
 * interpreter for its declared Python minor, and reads none of the user's uv settings.
 *
 * A plugin can derive an environment from one of its own with more requirements, such as ComfyUI's node packs: a
 * project of the base's exact pins and the requirements is locked into <base>+<name>/ and built like any other, so the
 * base is never changed and a requirement that would move one of its pins is refused with uv's reason. A derived
 * environment lives only as long as the base environment it was locked from; the two derived last are kept, and those
 * the plugin says a server of its still runs from.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { GpuDevice } from '@picreation/plugin-api'
import type { Contributions } from './contributions'
import { followInstall, WorkCancelled, workUnderWay } from './downloadWork'
import { untilStopped } from './film/jobs'
import { torchBuild } from './gpu/torch'
import { installFailure, UvError } from './installFailure'
import type { EnvInfo } from './shared/api'
import { messageOf, type Worded } from './shared/reason'
import { KernelError } from './shared/rpc'

export interface EnvSpec {
  /** Lower-case letters, digits and dashes; it names folders. */
  id: string
  backend?: string
  name: string
  note?: string
  /** About how many bytes building it downloads, as its plugin declares. */
  bytes?: number
  /** The folder inside the plugin with pyproject.toml and uv.lock. */
  project: string
  /** The Python the lock is installed for, e.g. '3.12'. */
  python: string
  /** The project offers PyTorch builds as extras (cu130, cu128, cu126, cpu); the one this machine runs is installed. */
  torch: boolean
}

/** Starts a program with exactly these variables; tests start a fake uv instead. */
export type Spawner = (command: string, args: string[], env: Record<string, string>) => ChildProcess

export interface EnvDeps {
  /** Where the environments live. */
  root: string
  /** uv's cache, shared by every environment and on the same disk as `root`, so uv links files instead of copying. */
  cache: string
  /** The app's Python (the `python` component) for a major and minor version such as '3.12', and its full version. */
  python(minor: string, signal: AbortSignal): Promise<{ path: string; version: string }>
  /** The `uv` component. */
  uv(): Promise<string>
  net: {
    /** The proxy variables. */
    env(): Promise<Record<string, string>>
    /** The index URLs to try for a canonical one, the canonical last. */
    mirrors(canonicalIndex: string): Promise<string[]>
  }
  gpu: { devices(): Promise<GpuDevice[]> }
  spawn?: Spawner
  changed(list: EnvInfo[]): void
  /** A line for the app's log: an environment a plugin declares that cannot be used, or one that did not install. */
  warn(message: string): void
}

interface Marker {
  key: string
  /** SHA-256 of the uv.lock it was made from. */
  lock: string
  extra: string | null
  /** The major and minor version of the Python it was made from, e.g. '3.12'. */
  python: string
  /** That Python's real path, which the environment cannot run without. */
  interpreter: string
}

interface Pointer {
  active?: string
  previous?: string
  /** The user rolled back to `active`: it stays in use even when the plugin's lock has moved on since. */
  chosen?: boolean
  /** The ids of the environments derived from `active`, the newest first. */
  derived?: string[]
}

interface Job {
  /** The directory being built, once known. */
  dir?: string
  child: ChildProcess | null
  /** Cancelling ends a wait for uv or Python too, leaving shared downloads to run for the other callers. */
  stop: AbortController
  fraction: number
  phase: string
  done: Promise<Outcome>
}

type Outcome = 'ready' | 'failed' | 'cancelled'

interface Env {
  plugin: string
  spec: EnvSpec
  /** The environment this one is derived from; the base's own folder holds its project. */
  base?: Env
  project: string
  /** SHA-256 of the plugin's uv.lock as last read. */
  lock: string
  pointer: Pointer
  /** The markers of the directories `pointer` names that are complete. */
  markers: Map<string, Marker>
  /** Those of the directories in `markers` whose Python was gone when they were last looked at. */
  lost: Set<string>
  job?: Job
  /** Why the last install failed. */
  problem?: Worded
  /** Settles when the last install, repair, remove or rollback asked for has ended: they run one at a time, in order. */
  queue: Promise<unknown>
  /** How many of those have not ended. */
  pending: number
  /** The install asked for and not ended yet, which a second caller waits for instead of asking again. */
  installing?: Promise<Outcome>
  /** Once shared, stopping the model download that requested the install no longer owns the build. */
  share?: () => void
}

const MARKER = 'picreation.json'
/** The index uv resolves from unless a package's pin names another. */
const PYPI = 'https://pypi.org/simple'
/** How many derived environments of a base are kept besides those still run from: the new one and the one before. */
const DERIVED_KEPT = 2
const UNITS: Record<string, number> = { B: 1, KiB: 2 ** 10, MiB: 2 ** 20, GiB: 2 ** 30 }

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
/** Why a build asked for failed, for its caller, which would otherwise take it for done. */
const unbuilt = ({ spec, problem }: Env) =>
  new KernelError('unavailable', `运行环境「${spec.name}」没有装好：${problem?.message}`, { detail: problem?.detail })
const isEnvDir = (id: string, name: string) => name.startsWith(`${id}-`) && /^[0-9a-f]{12}$/.test(name.slice(id.length + 1))
const pythonIn = (dir: string) => (process.platform === 'win32' ? join(dir, 'Scripts', 'python.exe') : join(dir, 'bin', 'python'))

const defaultSpawn: Spawner = (command, args, env) => spawn(command, args, { env, windowsHide: true })

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return null
    throw error
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return false
    throw error
  }
}

/** The names in a folder; none when it does not exist yet. */
async function entries(folder: string): Promise<string[]> {
  try {
    return await readdir(folder)
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return []
    throw error
  }
}

/** Written whole or not at all, so a crash never leaves a marker that half says an environment is complete. */
async function writeJson(file: string, value: unknown): Promise<void> {
  await writeFile(`${file}.tmp`, JSON.stringify(value))
  await rename(`${file}.tmp`, file)
}

/**
 * Follows uv's output for the share of one `uv pip install` done: uv names each large package as it starts
 * downloading, with its size, and again when it is in. Downloads are most of the time an install takes.
 */
class SyncProgress {
  readonly #sizes = new Map<string, number>()
  #done = 0
  #installed = false

  line(line: string): void {
    const started = /^Downloading (\S+) \(([\d.]+)(B|KiB|MiB|GiB)\)$/.exec(line)
    if (started) this.#sizes.set(started[1]!, Number(started[2]) * UNITS[started[3]!]!)
    const finished = /^\s+Downloading (\S+)$/.exec(line)
    if (finished) this.#done += this.#sizes.get(finished[1]!) ?? 0
    if (/^(Installed|Audited) \d+ package/.test(line)) this.#installed = true
  }

  get fraction(): number {
    if (this.#installed) return 1
    const total = [...this.#sizes.values()].reduce((sum, size) => sum + size, 0)
    return total ? 0.95 * (this.#done / total) : 0
  }
}

/** The extras of `[project.optional-dependencies]` in a pyproject.toml. */
function extrasOf(pyproject: string): string[] {
  const extras: string[] = []
  let inside = false
  for (const line of pyproject.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) inside = /^\s*\[project\.optional-dependencies\]\s*$/.test(line)
    else if (inside) {
      const key = /^\s*([A-Za-z0-9][\w.-]*)\s*=/.exec(line)?.[1]
      if (key) extras.push(key)
    }
  }
  return extras
}

const normalize = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '-')

/**
 * The index each package of a uv.lock comes from, by `name==version`: the same name can be locked twice, e.g. PyTorch's
 * CUDA build from its own index and the plain one from PyPI. The project itself, git and path sources have none.
 */
function registries(lock: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const block of lock.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const name = /^name = "(.+)"$/m.exec(block)?.[1]
    const version = /^version = "(.+)"$/m.exec(block)?.[1]
    const registry = /^source = \{ registry = "(.+?)" \}$/m.exec(block)?.[1]
    if (name && version && registry) found.set(`${normalize(name)}==${version}`, registry)
  }
  return found
}

/** The exported requirements, each with its hashes, grouped by the index its package is locked to. */
function partition(exported: string, locked: Map<string, string>): Map<string, string[]> {
  const groups = new Map<string, string[]>()
  // A requirement spans several lines joined by backslashes: the pin, then one line per hash.
  for (const line of exported.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    const requirement = line.trim().replace(/\s+/g, ' ')
    if (!requirement || requirement.startsWith('#')) continue
    const pin = /^([A-Za-z0-9][\w.-]*)==([^\s;]+)/.exec(requirement)
    const registry = pin && locked.get(`${normalize(pin[1]!)}==${pin[2]}`)
    if (!registry) throw new Error(`${requirement.split(/[\s;]/)[0]} 不是从软件包索引锁定的，无法按校验值安装`)
    const group = groups.get(registry)
    if (group) group.push(requirement)
    else groups.set(registry, [requirement])
  }
  return groups
}

/** A pin of an export without its hashes: the derived lock records them anew, from whichever index serves the file. */
const pinOf = (requirement: string) => requirement.replace(/\s+--hash=\S+/g, '').trim()

/** TOML's basic strings take JSON's escapes. */
const toml = (value: string) => JSON.stringify(value)

/**
 * The pyproject.toml of an environment derived from a base whose pins, by the index each is locked to, are `pinned`:
 * those pins exactly, so nothing added can move one, and `requirements`. A pin from an index other than PyPI is taken
 * only from that index, as PyPI has another build under the same name (PyTorch's CUDA builds). `url` is the address
 * to resolve each index from.
 */
function derivedProject(python: string, pinned: Map<string, string[]>, requirements: string[], url: (index: string) => string): string {
  const others = [...pinned.keys()].filter((index) => index !== PYPI)
  const sources = new Map<string, string[]>()
  for (const [i, index] of others.entries())
    for (const pin of pinned.get(index)!) {
      const name = normalize(/^[A-Za-z0-9][\w.-]*/.exec(pin)![0])
      const marker = /;\s*(.+)$/.exec(pin)?.[1]
      sources.set(name, [...(sources.get(name) ?? []), `{ index = "index-${i + 1}"${marker ? `, marker = ${toml(marker)}` : ''} }`])
    }
  const lines = [
    '# Made by PiCreation: the pins of the environment this one is derived from, and the requirements added to them.',
    '[project]',
    'name = "picreation-derived"',
    'version = "0"',
    `requires-python = "==${python}.*"`,
    'dependencies = [',
    ...[...[...pinned.values()].flat(), ...requirements].map((requirement) => `  ${toml(requirement)},`),
    ']',
    '',
    '[tool.uv]',
    'package = false',
    // For this machine only, where it is built: the base's pins are this machine's, so other platforms would fail.
    `environments = [${toml(`sys_platform == '${process.platform}'`)}]`,
    '',
    '[tool.uv.sources]',
    ...[...sources].map(([name, list]) => `${toml(name)} = [${list.join(', ')}]`),
    '',
    '[[tool.uv.index]]',
    'name = "pypi"',
    `url = ${toml(url(PYPI))}`,
    'default = true',
    ...others.flatMap((index, i) => ['', '[[tool.uv.index]]', `name = "index-${i + 1}"`, `url = ${toml(url(index))}`, 'explicit = true']),
  ]
  return `${lines.join('\n')}\n`
}

/** What `derive` gives: the packages the requirements add to the base's, or why they cannot be added. */
export type Derived = { added: { name: string; version: string }[] } | { conflict: string }

/** Why `info`'s environment gives a plugin no Python, in words for the user that say where to fix it. */
export function unready({ name, state, problem }: EnvInfo): string {
  if (state === 'installing') return `运行环境「${name}」正在安装，装好后才能使用`
  if (state === 'outdated') return `运行环境「${name}」已过期：在「引擎与平台」中更新「${name}」`
  if (state === 'failed') return `运行环境「${name}」没有装好（${problem}）：在「引擎与平台」中修复「${name}」`
  return `未安装运行环境：在「引擎与平台」中安装「${name}」`
}

export class PythonEnvs {
  readonly #deps: EnvDeps
  readonly #spawn: Spawner
  readonly #envs = new Map<string, Env>()
  /** The environments derived from those in `#envs`, by `<plugin>/<base>+<name>`; settings do not list them. */
  readonly #derived = new Map<string, Env>()
  /** The last `read`; the next waits for it, so two never declare at once. */
  #reading: Promise<void> = Promise.resolve()
  /** The app is quitting: no install, repair, remove or rollback starts any more. */
  #closed = false

  constructor(deps: EnvDeps) {
    this.#deps = deps
    this.#spawn = deps.spawn ?? defaultSpawn
  }

  /**
   * Registers a plugin's environments (`pluginDir` is the plugin's folder) and reads what is installed, deleting the
   * directories of installs that did not finish; resolves once their states are known.
   */
  async declare(plugin: string, specs: EnvSpec[], pluginDir: string): Promise<void> {
    for (const spec of specs) {
      if (!/^[a-z0-9-]+$/.test(spec.id)) throw new Error(`运行环境的 id「${spec.id}」只能用小写字母、数字和连字符`)
      const key = `${plugin}/${spec.id}`
      // A running install keeps working on the same record when its plugin declares again.
      const env: Env = this.#envs.get(key) ?? {
        plugin,
        spec,
        project: '',
        lock: '',
        pointer: {},
        markers: new Map(),
        lost: new Set(),
        queue: Promise.resolve(),
        pending: 0,
      }
      env.spec = spec
      env.project = join(pluginDir, spec.project)
      this.#envs.set(key, env)
      // Work under way knows best which directories there are; a new lock is all a second look could add.
      if (env.pending) env.lock = await this.#lockOf(env)
      else {
        // In the queue, so an install asked for meanwhile does not start a directory this look takes as unfinished.
        const scan = env.queue.then(() => this.#scan(env))
        env.queue = scan.catch(() => undefined)
        await scan
      }
    }
    this.#emit()
  }

  /**
   * Declares the environments of every plugin found, turned on or off, so that a turned-off plugin's can still be
   * removed. One whose project is not in its plugin's folder, through links too, or has no lock is left out and logged;
   * the others are declared all the same. One no plugin declares any more is forgotten, unless work on it is under way.
   */
  read(index: Pick<Contributions, 'list' | 'fileOf'>): Promise<void> {
    const declared = index.list('pythonEnvs')
    const reading = this.#reading.then(async () => {
      const kept = new Set<string>()
      for (const { plugin, id, data } of declared) {
        try {
          const project = await index.fileOf(plugin, data.project)
          if (project === undefined) throw new Error(`${data.project} is not a folder inside the plugin's folder`)
          // `fileOf` resolved the project already, so it is the folder the spec's project is relative to.
          await this.declare(plugin, [{ id, ...data, project: '.' }], project)
          kept.add(`${plugin}/${id}`)
        } catch (error) {
          this.#deps.warn(`left out Python environment ${plugin}/${id}: ${messageOf(error)}`)
        }
      }
      for (const [key, env] of this.#envs) if (!kept.has(key) && !env.pending) this.#envs.delete(key)
      for (const [key, { plugin, base }] of this.#derived)
        if (this.#envs.get(`${plugin}/${base!.spec.id}`) !== base) this.#derived.delete(key)
      this.#emit()
    })
    // The next read waits for this one however it ends; how it ended reaches this one's caller.
    this.#reading = reading.catch(() => undefined)
    return reading
  }

  /**
   * Resolves once the last `read` has declared what it read: a plugin that starts as its declarations are indexed asks
   * for its environment before they are.
   */
  settled(): Promise<void> {
    return this.#reading
  }

  async #lockOf(env: Env): Promise<string> {
    return sha256(await readFile(join(env.project, 'uv.lock')))
  }

  async #scan(env: Env): Promise<void> {
    const folder = this.#folder(env)
    const lock = await this.#lockOf(env)
    const pointer = (await readJson<Pointer>(this.#pointerFile(env))) ?? {}
    const markers = new Map<string, Marker>()
    const lost = new Set<string>()
    for (const name of await entries(folder)) {
      if (!isEnvDir(env.spec.id, name)) continue
      const marker = await readJson<Marker>(join(folder, name, MARKER))
      if (!marker) await rm(join(folder, name), { recursive: true, force: true })
      else if (name === pointer.active || name === pointer.previous) {
        markers.set(name, marker)
        if (!(await exists(marker.interpreter))) lost.add(name)
      }
    }
    // All at once after the last wait: a plugin asking for its Python meanwhile is given the one it had, not none.
    Object.assign(env, { lock, pointer, markers, lost })
    if (env.base) return
    for (const id of pointer.derived ?? []) {
      const derived = this.#derivedOf(env, id)
      if (await exists(join(derived.project, 'uv.lock'))) await this.#scan(derived)
    }
    await this.#prune(env)
  }

  /** The record of environment `id` derived from `base`, made when there is none. */
  #derivedOf(base: Env, id: string): Env {
    const key = `${base.plugin}/${id}`
    const known = this.#derived.get(key)
    if (known) return known
    const { name, note, python } = base.spec
    const env: Env = {
      plugin: base.plugin,
      spec: { id, name, ...(note ? { note } : {}), project: '.', python, torch: false },
      base,
      project: join(this.#folder(base), id),
      lock: '',
      pointer: {},
      markers: new Map(),
      lost: new Set(),
      queue: Promise.resolve(),
      pending: 0,
    }
    this.#derived.set(key, env)
    return env
  }

  /**
   * Deletes the environments derived from `base` that its pointer no longer keeps, with their projects: one derived
   * from an environment that is no longer the active one pins what that one had.
   */
  async #prune(base: Env): Promise<void> {
    const kept = new Set(base.pointer.derived ?? [])
    for (const [key, env] of this.#derived) if (env.base === base && !kept.has(env.spec.id)) this.#derived.delete(key)
    const folder = this.#folder(base)
    for (const name of await entries(folder)) {
      if (!name.startsWith(`${base.spec.id}+`)) continue
      const id = name.replace(/\.json$/, '').replace(/-[0-9a-f]{12}$/, '')
      if (!kept.has(id)) await rm(join(folder, name), { recursive: true, force: true })
    }
  }

  list(): EnvInfo[] {
    return [...this.#envs.values()].map((env) => this.#info(env))
  }

  /** Check the same build the installer would pick, without starting uv or downloading anything. */
  async installProblem(plugin: string, id: string, devices: readonly GpuDevice[]): Promise<string | undefined> {
    const env = this.#envs.get(`${plugin}/${id}`)
    if (!env) return '没有找到这个运行环境'
    if (!env.spec.torch) return undefined
    const build = await this.#buildFor(env, devices)
    return 'problem' in build ? build.problem : undefined
  }

  /** The state of environment `id` of `plugin`, derived ones too; undefined when it has none of that id. */
  info(plugin: string, id: string): EnvInfo | undefined {
    const env = this.#envs.get(`${plugin}/${id}`) ?? this.#derived.get(`${plugin}/${id}`)
    return env && this.#info(env)
  }

  #info(env: Env): EnvInfo {
    const { plugin, spec, job, problem } = env
    const { backend } = (env.base ?? env).spec
    const base = {
      plugin,
      id: spec.id,
      ...(backend === undefined ? {} : { backend }),
      name: spec.name,
      ...(spec.note ? { note: spec.note } : {}),
      ...(spec.bytes ? { bytes: spec.bytes } : {}),
      python: spec.python,
      previous: this.#usable(env, env.pointer.previous),
    }
    if (job) return { ...base, state: 'installing', progress: { fraction: job.fraction, phase: job.phase } }
    const { active } = env.pointer
    const told = problem ? { problem: problem.message, ...(problem.detail === undefined ? {} : { detail: problem.detail }) } : {}
    if (!active || !env.markers.has(active)) return { ...base, state: problem ? 'failed' : 'absent', ...told }
    return { ...base, state: this.#served(env) ? 'ready' : 'outdated', ...told }
  }

  /** Whether the active environment is the one to run: made from the plugin's lock, or rolled back to by the user. */
  #served(env: Env): boolean {
    const { active, chosen } = env.pointer
    return this.#usable(env, active) && (!!chosen || this.#current(env, active))
  }

  /** Whether `name` is a complete environment whose Python is still there. */
  #usable(env: Env, name: string | undefined): name is string {
    return name !== undefined && env.markers.has(name) && !env.lost.has(name)
  }

  /** Whether `name` is usable and was made from the plugin's lock for the Python version it names. */
  #current(env: Env, name: string): boolean {
    const marker = env.markers.get(name)
    return !!marker && !env.lost.has(name) && marker.lock === env.lock && marker.python === env.spec.python
  }

  /** The active environment's Python while its state is ready, else null; a derived one's too. */
  python(plugin: string, id: string): string | null {
    const env = this.#derived.get(`${plugin}/${id}`) ?? this.#env(plugin, id)
    return this.#served(env) ? pythonIn(join(this.#folder(env), env.pointer.active!)) : null
  }

  /**
   * Builds environment `<base>+<name>` of `plugin`: the base's pins with `requirements` added, which must not move any
   * of them. One derived already from the same pins and requirements is not resolved or built again. The environments
   * `<base>+<k>` for each `k` of `keep` are kept beside the two derived last: a server started from one runs on until
   * it can be restarted. The base's pins of the packages `unpin` names are left out, so `requirements` choose their
   * versions. Resolves with the packages added, or with uv's reason when the requirements cannot be resolved with the
   * pins, building nothing then; rejects while the base is not ready, or with why the build failed.
   */
  async derive(
    plugin: string,
    base: string,
    { name, requirements, keep = [], unpin = [] }: { name: string; requirements: string[]; keep?: string[]; unpin?: string[] },
  ): Promise<Derived> {
    const parent = this.#env(plugin, base)
    if (!/^[a-z0-9]{1,32}$/.test(name)) throw new Error(`派生运行环境的名字「${name}」只能用小写字母和数字`)
    const id = `${base}+${name}`
    let derived: Derived = { added: [] }
    // In the base's queue, so the base cannot be replaced while its pins are read and built on.
    await this.#queue(parent, async () => {
      if (!this.#served(parent)) throw new Error(unready(this.#info(parent)))
      const env = this.#derivedOf(parent, id)
      const conflict = await this.#resolve(parent, env, requirements, unpin)
      if (conflict) {
        if (!parent.pointer.derived?.includes(id)) this.#derived.delete(`${plugin}/${id}`)
        derived = conflict
        return
      }
      if ((await this.#start(env, false)) !== 'ready')
        throw new KernelError('unavailable', env.problem?.message ?? '已取消', { detail: env.problem?.detail })
      const held = new Set(keep.map((k) => `${base}+${k}`))
      const others = (parent.pointer.derived ?? []).filter((other) => other !== id)
      parent.pointer.derived = [id, ...others.filter((other, i) => i < DERIVED_KEPT - 1 || held.has(other))]
      await writeJson(this.#pointerFile(parent), parent.pointer)
      await this.#prune(parent)
      const [before, after] = await Promise.all([parent.project, env.project].map((dir) => readFile(join(dir, 'uv.lock'), 'utf8')))
      const had = registries(before!)
      const added = [...registries(after!).keys()].filter((pin) => !had.has(pin)).map((pin) => pin.split('=='))
      derived = { added: added.map(([name, version]) => ({ name: name!, version: version! })) }
    })
    return derived
  }

  /**
   * Writes and locks the project of `env`, derived from `base`, unless it is the one locked before. The lock is resolved
   * from each index's mirrors in turn, as Net ranks them, and recorded against the canonical indexes, so it installs as
   * every other lock does. Resolves with uv's reason when the requirements cannot be resolved with the pins.
   */
  async #resolve(base: Env, env: Env, requirements: string[], unpin: string[]): Promise<{ conflict: string } | undefined> {
    const job: Job = { child: null, stop: new AbortController(), fraction: 0, phase: '解析依赖', done: Promise.resolve('ready') }
    env.job = job
    try {
      const marker = base.markers.get(base.pointer.active!)!
      const { uv, vars } = await this.#tools(job)
      const run = (args: string[]) => this.#uv(job, uv, args, vars)
      const exported = await run([
        ...['export', '--frozen', '--no-dev', '--no-emit-project', '--format', 'requirements-txt'],
        ...(marker.extra ? ['--extra', marker.extra] : []),
        ...['--project', base.project],
      ])
      const groups = partition(exported, registries(await readFile(join(base.project, 'uv.lock'), 'utf8')))
      const loose = new Set(unpin.map(normalize))
      const kept = (pin: string) => !loose.has(normalize(/^[A-Za-z0-9][\w.-]*/.exec(pin)![0]))
      const pinned = new Map([...groups].map(([index, pins]) => [index, pins.map(pinOf).filter(kept)]))
      const file = join(env.project, 'pyproject.toml')
      const wanted = derivedProject(base.spec.python, pinned, requirements, (index) => index)
      if ((await exists(join(env.project, 'uv.lock'))) && (await readFile(file, 'utf8')) === wanted) return undefined
      await rm(env.project, { recursive: true, force: true })
      await mkdir(env.project, { recursive: true })
      const indexes = [...new Set([PYPI, ...pinned.keys()])]
      const mirrors = new Map(await Promise.all(indexes.map(async (index) => [index, await this.#deps.net.mirrors(index)] as const)))
      let failure: unknown
      for (let i = 0; i < Math.max(...[...mirrors.values()].map((list) => list.length)); i++) {
        const url = (index: string) => {
          const list = mirrors.get(index)!
          return list[Math.min(i, list.length - 1)] ?? index
        }
        await writeFile(file, derivedProject(base.spec.python, pinned, requirements, url))
        try {
          // Without --no-build, uv builds a source distribution to read its metadata, running the package's own code.
          await run(['lock', '--no-build', '--python', marker.interpreter, '--project', env.project])
        } catch (error) {
          if (job.stop.signal.aborted) throw error
          if (error instanceof UvError && error.lines.some((line) => line.includes('No solution found'))) {
            await rm(env.project, { recursive: true, force: true })
            return { conflict: error.lines.join('\n') }
          }
          failure = error
          console.warn(`[envs] could not resolve ${env.plugin}/${env.spec.id} from these indexes: ${messageOf(error)}`)
          continue
        }
        let lock = await readFile(join(env.project, 'uv.lock'), 'utf8')
        for (const index of indexes) {
          const used = url(index).replace(/\/+$/, '')
          if (used !== index) lock = lock.replaceAll(`"${used}"`, `"${index}"`).replaceAll(`"${used}/"`, `"${index}"`)
        }
        await writeFile(join(env.project, 'uv.lock'), lock)
        await writeFile(file, wanted)
        return undefined
      }
      await rm(env.project, { recursive: true, force: true })
      throw failure
    } catch (error) {
      if (job.stop.signal.aborted) throw error
      const { message, detail } = this.#failure(env, error)
      throw new KernelError('unavailable', message, { cause: error, detail })
    } finally {
      delete env.job
    }
  }

  /** Join an existing build without queuing a replacement if it was just cancelled. */
  joinInstall(plugin: string, id: string): void {
    const env = this.#env(plugin, id)
    if (!env.installing) throw new KernelError('conflict', `运行环境「${env.spec.name}」已停止安装，请重试`)
    env.share?.()
    followInstall(env.installing, () => `${id} ${Math.floor((env.job?.fraction ?? 0) * 100)}%`)
  }

  /**
   * Builds the environment for the plugin's lock; resolves when done, and rejects when the build failed, which the state
   * says too. A cancelled install resolves: whoever cancelled it knows.
   */
  async install(plugin: string, id: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const env = this.#env(plugin, id)
    const status = () => `${id} ${Math.floor((env.job?.fraction ?? 0) * 100)}%`
    if (!env.installing) {
      let stopped = false
      let started = false
      const stop = () => {
        stopped = true
        if (started) this.cancel(plugin, id)
      }
      const release = () => signal?.removeEventListener('abort', stop)
      const installing = this.#queue(env, async (): Promise<Outcome> => {
        if (stopped) return 'cancelled'
        started = true
        const outcome = await this.#start(env, false)
        if (outcome === 'failed') throw unbuilt(env)
        return outcome
      }).finally(() => {
        release()
        if (env.share === release) delete env.share
        if (env.installing === installing) delete env.installing
      })
      env.installing = installing
      if (signal) {
        env.share = release
        signal.addEventListener('abort', stop, { once: true })
      }
      followInstall(installing, status, stop)
    } else this.joinInstall(plugin, id)
    await env.installing
  }

  /** Stops a running install; what it had built is deleted. */
  cancel(plugin: string, id: string): void {
    const env = this.#env(plugin, id)
    // An environment being derived from it is built in its turn, which this ends too.
    for (const { job } of [env, ...[...this.#derived.values()].filter((derived) => derived.base === env)]) {
      if (!job) continue
      job.stop.abort()
      job.child?.kill()
      // Asked for again before this one has ended, it is built anew after it.
      delete env.installing
    }
  }

  /** Deletes every directory of the environment, the previous one too. */
  async remove(plugin: string, id: string): Promise<void> {
    const env = this.#env(plugin, id)
    this.cancel(plugin, id)
    await this.#queue(env, async () => {
      const folder = this.#folder(env)
      for (const name of await entries(folder)) if (isEnvDir(id, name)) await rm(join(folder, name), { recursive: true, force: true })
      await rm(this.#pointerFile(env), { force: true })
      env.pointer = {}
      await this.#prune(env)
      env.markers.clear()
      env.lost.clear()
      delete env.problem
      this.#emit()
    })
  }

  /**
   * Deletes the environments of a plugin being uninstalled, with its folder: once no plugin declares them they are
   * listed nowhere, so nobody could remove them later.
   */
  async uninstalled(plugin: string): Promise<void> {
    const declared = [...this.#envs.values()].filter((env) => env.plugin === plugin)
    await Promise.all(declared.map((env) => this.remove(plugin, env.spec.id)))
    await rm(join(this.#deps.root, plugin), { recursive: true, force: true })
  }

  /**
   * Deletes the active environment and builds it again, keeping the previous one. When that fails it tries once more
   * with uv's cache refreshed: a stale or damaged cache entry is the known cause of an install that fails again where
   * it worked before. Rejects when that fails too, as `install` does.
   */
  async repair(plugin: string, id: string): Promise<void> {
    const env = this.#env(plugin, id)
    workUnderWay.getStore()?.signal.throwIfAborted()
    this.cancel(plugin, id)
    // Only followInstall still knows whether the first requester owns cancellation after somebody joins.
    let stopped = false
    const repair = this.#queue(env, async (): Promise<Outcome> => {
      if (stopped) return 'cancelled'
      const { active, previous } = env.pointer
      if (active) await rm(join(this.#folder(env), active), { recursive: true, force: true })
      env.markers.delete(active ?? '')
      env.pointer = this.#usable(env, previous) ? { previous } : {}
      await mkdir(this.#folder(env), { recursive: true })
      await writeJson(this.#pointerFile(env), env.pointer)
      await this.#prune(env)
      if (stopped) return 'cancelled'
      const first = await this.#start(env, false)
      if (first !== 'failed') return first
      if (stopped) return 'cancelled'
      console.warn(`[envs] ${plugin}/${id} did not install again; trying once more with --refresh, past uv's cache`)
      const again = await this.#start(env, true)
      if (again === 'failed') throw unbuilt(env)
      return again
    })
    env.installing = repair
    followInstall(
      repair,
      () => `${id} ${Math.floor((env.job?.fraction ?? 0) * 100)}%`,
      () => {
        stopped = true
        if (env.installing === repair) {
          this.cancel(plugin, id)
          delete env.installing
        }
      },
    )
    try {
      await repair
    } finally {
      if (env.installing === repair) delete env.installing
    }
  }

  /** Makes the previous environment the active one; the one it replaces becomes the previous, to go forward again. */
  async rollback(plugin: string, id: string): Promise<void> {
    const env = this.#env(plugin, id)
    if (env.pending) throw new Error('运行环境正在安装、修复或删除，完成后才能回退')
    await this.#queue(env, async () => {
      const { active, previous } = env.pointer
      if (!this.#usable(env, previous)) throw new Error('没有可以回退到的上一个运行环境')
      env.pointer = { active: previous, ...(this.#usable(env, active) ? { previous: active } : {}), chosen: true }
      await writeJson(this.#pointerFile(env), env.pointer)
      await this.#prune(env)
      delete env.problem
      this.#emit()
    })
  }

  /**
   * Stops every install and waits for the work asked for to end: uv is a program of its own, which would go on writing
   * into an environment after the app has quit, and the next start would delete that directory under it.
   */
  async close(): Promise<void> {
    this.#closed = true
    for (const env of this.#envs.values()) this.cancel(env.plugin, env.spec.id)
    await Promise.all([...this.#envs.values()].map((env) => env.queue))
  }

  /**
   * Runs `work` once every install, repair, remove and rollback asked for before it on this environment has ended: two
   * of them at once would build into, or delete, the same directory.
   */
  #queue<T>(env: Env, work: () => Promise<T>): Promise<T> {
    env.pending++
    const turn = env.queue
      .then(() => {
        if (this.#closed) throw new Error('应用正在退出')
        return work()
      })
      .finally(() => env.pending--)
    // The next one waits for this one however it ends; how it ended reaches this one's caller through `turn`.
    env.queue = turn.catch(() => undefined)
    return turn
  }

  #start(env: Env, refresh: boolean): Promise<Outcome> {
    const job: Job = { child: null, stop: new AbortController(), fraction: 0, phase: '准备', done: Promise.resolve('ready') }
    env.job = job
    delete env.problem
    this.#emit()
    job.done = this.#build(env, job, refresh)
      .then(
        (): Outcome => 'ready',
        async (error: unknown): Promise<Outcome> => {
          if (job.dir) await rm(join(this.#folder(env), job.dir), { recursive: true, force: true })
          if (job.stop.signal.aborted || error instanceof WorkCancelled) return 'cancelled'
          env.problem = this.#failure(env, error)
          return 'failed'
        },
      )
      .finally(() => {
        delete env.job
        this.#emit()
      })
    return job.done
  }

  /** Why `env` did not install, for the person, with what uv said in the log. */
  #failure(env: Env, error: unknown): Worded {
    const failure = installFailure(error, '安装运行环境时出错：重试')
    this.#deps.warn(`Python environment ${env.plugin}/${env.spec.id} did not install: ${failure.detail ?? failure.message}`)
    return failure
  }

  async #build(env: Env, job: Job, refresh: boolean): Promise<void> {
    const { spec } = env
    const lock = await readFile(join(env.project, 'uv.lock'), 'utf8')
    env.lock = sha256(lock)
    const extra = spec.torch ? await this.#torchExtra(env) : null
    const found = await untilStopped(() => this.#deps.python(spec.python, job.stop.signal), job.stop.signal)
    const version = /^\d+\.\d+/.exec(found.version)?.[0]
    if (version !== spec.python) throw new Error(`${spec.name}需要 Python ${spec.python}，应用找到的是 Python ${found.version}`)
    // The file itself, not a link such as python3 that an upgrade points at another version: that upgrade removes the
    // file, which is how an environment made from it is found to be broken.
    const python = await realpath(found.path)
    const key = sha256(`${env.lock}\n${extra ?? ''}\n${version}\n${python}`)
    const name = `${spec.id}-${key.slice(0, 12)}`
    const dir = join(this.#folder(env), name)
    const built = await readJson<Marker>(join(dir, MARKER))
    if (built) return this.#activate(env, name, built)
    job.dir = name
    await rm(dir, { recursive: true, force: true })
    await mkdir(this.#folder(env), { recursive: true })
    const { uv, vars } = await this.#tools(job)
    const run = (args: string[], line?: (line: string) => void) => this.#uv(job, uv, args, vars, line)
    job.phase = '创建环境'
    this.#emit()
    await run(['venv', '--python', python, dir])
    const exported = await run([
      ...['export', '--frozen', '--no-dev', '--no-emit-project', '--format', 'requirements-txt'],
      ...(extra ? ['--extra', extra] : []),
      ...['--project', env.project],
    ])
    const groups = [...partition(exported, registries(lock))]
    const temp = await mkdtemp(join(tmpdir(), 'picreation-env-'))
    try {
      for (const [i, [registry, requirements]] of groups.entries()) {
        const file = join(temp, `${i}.txt`)
        await writeFile(file, `${requirements.join('\n')}\n`)
        job.phase = `安装软件包（${i + 1}/${groups.length}）`
        const pip = (index: string, progress: SyncProgress) =>
          run(
            [
              // --require-hashes does not reach the backend uv would fetch to build a source distribution, so none is built.
              ...['pip', 'install', '--require-hashes', '--no-build', '--no-deps', ...(refresh ? ['--refresh'] : [])],
              ...['--python', pythonIn(dir), '--index-url', index, '-r', file],
            ],
            (line) => {
              progress.line(line)
              this.#progress(job, 0.02 + 0.96 * ((i + progress.fraction) / groups.length))
            },
          )
        await this.#fromMirrors(job, registry, pip)
      }
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
    const marker: Marker = { key, lock: env.lock, extra, python: version, interpreter: python }
    await writeJson(join(dir, MARKER), marker)
    // Complete now: whatever fails from here on must not delete it.
    delete job.dir
    await this.#activate(env, name, marker)
    // The cache only saves time and disk; an environment that installed has not failed because pruning it did.
    await run(['cache', 'prune']).catch((error: unknown) => console.warn(`[envs] uv cache prune failed: ${messageOf(error)}`))
  }

  /** uv, and the variables every uv call runs with: the proxy, the shared cache, and none of the user's uv settings. */
  async #tools(job: Job): Promise<{ uv: string; vars: Record<string, string> }> {
    const [uv, proxy] = await untilStopped(() => Promise.all([this.#deps.uv(), this.#deps.net.env()]), job.stop.signal)
    const inherited = Object.entries(process.env).filter(([k, v]) => v !== undefined && !k.startsWith('UV_'))
    const vars: Record<string, string> = {
      ...(Object.fromEntries(inherited) as Record<string, string>),
      ...proxy,
      UV_NO_CONFIG: '1',
      UV_CACHE_DIR: this.#deps.cache,
      UV_PYTHON_DOWNLOADS: 'never',
    }
    return { uv, vars }
  }

  /** Installs from each index Net offers for `registry` in turn, until one serves every file. */
  async #fromMirrors(job: Job, registry: string, pip: (index: string, progress: SyncProgress) => Promise<string>) {
    let failure: unknown
    for (const index of await this.#deps.net.mirrors(registry)) {
      try {
        await pip(index, new SyncProgress())
        return
      } catch (error) {
        if (job.stop.signal.aborted) throw error
        failure = error
        console.warn(`[envs] ${index} did not serve the packages locked to ${registry}: ${messageOf(error)}`)
      }
    }
    throw failure
  }

  async #buildFor(env: Env, devices: readonly GpuDevice[]) {
    const offered = extrasOf(await readFile(join(env.project, 'pyproject.toml'), 'utf8'))
    return torchBuild(devices.find((d) => d.vendor === 'nvidia') ?? devices[0], process.platform, offered)
  }

  async #torchExtra(env: Env): Promise<string | null> {
    const build = await this.#buildFor(env, await this.#deps.gpu.devices())
    if ('problem' in build) throw new Error(build.problem)
    return build.extra
  }

  async #activate(env: Env, name: string, marker: Marker): Promise<void> {
    const { active, previous } = env.pointer
    const kept =
      active !== name && this.#usable(env, active) ? active : previous !== name && this.#usable(env, previous) ? previous : undefined
    // The environments derived from the active one stay with it when it is the one built again.
    const derived = active === name ? env.pointer.derived : undefined
    env.pointer = { active: name, ...(kept ? { previous: kept } : {}), ...(derived ? { derived } : {}) }
    await writeJson(this.#pointerFile(env), env.pointer)
    if (!env.base) await this.#prune(env)
    for (const old of env.markers.keys()) if (old !== kept) env.markers.delete(old)
    env.markers.set(name, marker)
    env.lost.delete(name)
    const folder = this.#folder(env)
    for (const other of await readdir(folder))
      if (isEnvDir(env.spec.id, other) && other !== name && other !== kept) await rm(join(folder, other), { recursive: true, force: true })
  }

  /** Runs uv; resolves with its standard output, or rejects with its error lines. */
  async #uv(job: Job, uv: string, args: string[], vars: Record<string, string>, onLine?: (line: string) => void): Promise<string> {
    if (job.stop.signal.aborted) throw new Error('已取消')
    const child = this.#spawn(uv, args, vars)
    job.child = child
    let out = ''
    const errors: string[] = []
    createInterface({ input: child.stdout! }).on('line', (line) => {
      out += `${line}\n`
      onLine?.(line)
    })
    createInterface({ input: child.stderr! }).on('line', (line) => {
      // A resolution without an answer starts with `  × No solution found`, not with `error:`.
      if (/^(error:|\s*×)/.test(line) || (errors.length && /^\s/.test(line))) errors.push(line.trim())
      onLine?.(line)
    })
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject)
      child.on('close', resolve)
    })
    job.child = null
    if (job.stop.signal.aborted) throw new Error('已取消')
    if (code !== 0) throw new UvError(args[0]!, errors, code)
    return out
  }

  /** Tells the page of progress by the percent, not at every line uv prints. */
  #progress(job: Job, fraction: number): void {
    const shown = Math.floor(job.fraction * 100)
    job.fraction = fraction
    if (Math.floor(fraction * 100) !== shown) this.#emit()
  }

  #env(plugin: string, id: string): Env {
    const env = this.#envs.get(`${plugin}/${id}`)
    if (!env) throw new Error(`没有叫 ${plugin}/${id} 的运行环境`)
    return env
  }

  #folder(env: Env): string {
    return join(this.#deps.root, env.plugin)
  }

  #pointerFile(env: Env): string {
    return join(this.#folder(env), `${env.spec.id}.json`)
  }

  #emit(): void {
    this.#deps.changed(this.list())
  }
}
