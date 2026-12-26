/**
 * The runtimes plugins share: each is looked for on the machine first and downloaded only when it is missing, once for
 * every plugin. The app provides its own (runtimes.ts, under userData/components); a plugin provides the ones its
 * manifest declares under `components`, which run in its process and stay here while it runs. A plugin asks with
 * `need`, which waits for a download when there must be one; the settings show where each one stands, with who
 * provides it, and let the user install, update or remove it. A project kernel on a server has none: the runtimes are
 * its worker's, which the server's owner manages.
 */
import { readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { ComponentId } from '@picreation/plugin-api'
import { explainIssues } from '@picreation/plugin-api/issues'
import type { ComponentInfo } from './shared/api'
import { APP } from './shared/nodeTypes'
import { messageOf, worded, type Worded } from './shared/reason'
import { absolutePath, KernelError } from './shared/rpc'
import type { Progress } from './net/service'
import { Gpu } from './gpu/probe'
import { runCompute } from './computeTarget'
import { followInstall, WorkCancelled, workUnderWay } from './downloadWork'
import { installFailure } from './installFailure'
import {
  DEFAULT_PYTHON,
  MIN_PYTHON,
  newer,
  runtimes,
  thisMachine,
  type Found,
  type Machine,
  type Runtime,
  type RuntimeNet,
  type Unusable,
} from './runtimes'

/** A component as the index declares it: by the app or a plugin turned on, with what settings list it by. */
export interface DeclaredComponent {
  id: ComponentId
  plugin: string
  data: { name: string; purpose: string; licence?: string }
}

/** What the registry knows of the plugins: the components they declare, and when one has done starting. */
export interface ComponentPlugins {
  /** The components the app and the plugins turned on declare, the app's first. */
  declared(): DeclaredComponent[]
  /**
   * Resolves once plugin `id`'s process has activated or failed to, or has exited; at once when none of it is starting.
   * A component it declares and has not provided by then is not coming.
   */
  settled(id: string): Promise<void>
}

/** How the registry runs a component: one of the app's runtimes, or one of a plugin's through its process. */
export type Provided = Omit<Runtime, 'id' | 'dir'> & {
  /** Deletes what the app or the plugin downloaded; a runtime found on the machine is never touched. */
  remove(): Promise<void>
}

/** Calls `method` of a plugin's target `component:<id>` in its process. */
export type ComponentCall = (
  method: string,
  options?: { signal?: AbortSignal; progress?(kind: string, value: unknown): void; timeoutMs?: null },
) => Promise<unknown>

interface Status {
  system: Found | null
  ours: Found | null
  latest?: { version: string; size: number }
  job?: {
    done: Promise<Found | null>
    abort: AbortController
    minor?: string
    share?(): void
    removing?: boolean
    fraction: number
    bytesPerSecond?: number
    etaSeconds?: number
  }
  problem?: Worded
  /** Why the last look for it failed. */
  unlooked?: Worded
  /** Why it cannot be used on this machine at all, e.g. the NVIDIA driver is missing or too old. */
  unusable?: Unusable | null
  /** The bytes the app's own download takes, which removing it frees. */
  disk?: number
}

interface Entry {
  id: ComponentId
  /** The app, or the plugin whose process runs it. */
  owner: string
  runtime: Provided
  /** Where the app's own runtime keeps its downloads; a plugin's says nothing of where its are. */
  dir?: string
  status: Status
  /** The last look on the machine; `need` waits for it so it never downloads what is there. */
  looked?: Promise<void>
}

/**
 * The bytes the app's own download of `e` takes, `ours` being what was found of it: the files under its folder, links
 * not followed, as removing it deletes that folder. None for a plugin's runtime, whose folder the kernel does not know,
 * nor for one that came with the app.
 */
async function diskOf({ dir }: Pick<Entry, 'dir'>, ours: Found | null): Promise<number | undefined> {
  if (!dir || !ours || ours.bundled) return undefined
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile())
  const sizes = await Promise.all(files.map(async (f) => (await stat(join(f.parentPath, f.name))).size))
  return sizes.reduce((sum, size) => sum + size, 0)
}

// A plugin's process is not trusted: what it answers is checked before the settings show it or a plugin runs it.
const foundSchema = z.object({ path: absolutePath('组件的位置'), version: z.string().min(1).max(100).optional() }).nullable()
const latestSchema = z.object({ version: z.string().min(1).max(100), size: z.number().nonnegative() }).nullable()
const unusableSchema = z
  .object({
    reason: z
      .string()
      .min(1)
      .max(300)
      .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u),
    link: z.url({ protocol: /^https?$/ }).optional(),
  })
  .nullable()
const progressSchema = z.object({ bytes: z.number().nonnegative(), total: z.number().nonnegative().optional() })

/** A plugin's runtime as the registry runs it: each method a call into the plugin's process, its answer checked. */
export function pluginRuntime(call: ComponentCall): Provided {
  const ask = async <T>(method: string, schema: z.ZodType<T>): Promise<T> => {
    const answer = schema.safeParse(await call(method))
    if (!answer.success) throw new Error(`插件对 ${method} 的回答不对：${explainIssues(answer.error)}`)
    return answer.data
  }
  return {
    system: () => ask('system', foundSchema),
    ours: () => ask('ours', foundSchema),
    latest: () => ask('latest', latestSchema),
    unusable: () => ask('unusable', unusableSchema),
    async install({ signal, progress }) {
      // A download takes as long as it takes; the user sees its progress and can call it off by removing it.
      await call('install', {
        signal,
        timeoutMs: null,
        progress: (_, value) => {
          // Progress only shows in settings, and the install's own answer says how it went, so a bad report is left out.
          const told = progressSchema.safeParse(value)
          if (told.success) progress(told.data)
        },
      })
    },
    remove: async () => {
      await call('remove')
    },
  }
}

/** Why it failed, as `ComponentInfo` tells it. */
const toldAs = ({ message, detail }: Worded) => ({ problem: message, ...(detail === undefined ? {} : { detail }) })

export class Components {
  readonly #gpu: Pick<Gpu, 'forget'>
  readonly #entries = new Map<ComponentId, Entry>()
  readonly #changed: (list: ComponentInfo[]) => void
  readonly #plugins: ComponentPlugins
  /** Who waits in `need` for a plugin that is starting to provide a component, by the component's id. */
  readonly #waiting = new Map<ComponentId, Set<() => void>>()
  /** Why there are none here, on a server's project kernel, which lists none and refuses every ask. */
  readonly #elsewhere: string | undefined

  constructor(
    root: string,
    net: RuntimeNet,
    changed: (list: ComponentInfo[]) => void,
    plugins: ComponentPlugins,
    machine: Machine = thisMachine,
    gpu: Pick<Gpu, 'devices' | 'forget'> = new Gpu(machine),
    elsewhere?: string,
    shippedFfmpeg?: string,
  ) {
    this.#elsewhere = elsewhere
    this.#gpu = gpu
    this.#changed = changed
    this.#plugins = plugins
    for (const r of runtimes(machine, root, net, gpu, shippedFfmpeg)) {
      const runtime = { ...r, remove: () => rm(r.dir, { recursive: true, force: true }) }
      this.#entries.set(r.id, { id: r.id, owner: APP, runtime, dir: r.dir, status: { system: null, ours: null } })
    }
  }

  /** The components declared and provided, in the index's order: the app's, then the plugins'. */
  list(): ComponentInfo[] {
    if (this.#elsewhere !== undefined) return []
    return this.#plugins.declared().flatMap(({ id, plugin, data }) => {
      const e = this.#entries.get(id)
      return e?.owner === plugin ? [this.#info(e, data)] : []
    })
  }

  #info({ id, owner, runtime, status: s }: Entry, { name, purpose, licence }: DeclaredComponent['data']): ComponentInfo {
    const found = s.ours ?? s.system
    const base = {
      id,
      name,
      purpose,
      owner,
      ...(runtime.cuda ? { cuda: runtime.cuda } : {}),
      ...(licence ? { licence } : {}),
      ...(found
        ? {
            path: found.path,
            ...(found.version ? { version: found.version } : {}),
            ...(found.encoders ? { encoders: found.encoders } : {}),
          }
        : {}),
      ...(s.latest && !s.ours ? { size: s.latest.size } : {}),
      ...(s.ours && s.disk !== undefined ? { disk: s.disk } : {}),
      ...(s.problem && !s.unusable ? toldAs(s.problem) : {}),
    }
    if (s.job) {
      const { fraction, bytesPerSecond, etaSeconds } = s.job
      return {
        ...base,
        state: 'downloading',
        progress: { fraction, ...(bytesPerSecond ? { bytesPerSecond } : {}), ...(etaSeconds ? { etaSeconds } : {}) },
      }
    }
    if (s.ours?.bundled) return { ...base, state: 'bundled' }
    if (s.ours) {
      const update = s.latest && s.ours.version && newer(s.latest.version, s.ours.version)
      return { ...base, state: update ? 'update' : 'installed', ...(update ? { latest: s.latest!.version, size: s.latest!.size } : {}) }
    }
    // A library on the machine is of no use either without a driver that runs it.
    if (s.unusable) {
      const { reason, detail, link } = s.unusable
      return { ...base, state: 'unavailable', ...toldAs({ message: reason, ...(detail && { detail }) }), ...(link ? { link } : {}) }
    }
    if (s.system) return { ...base, state: 'system' }
    if (s.problem) return { ...base, state: 'failed' }
    return { ...base, state: 'missing', ...(s.unlooked ? toldAs(s.unlooked) : {}) }
  }

  #emit(): void {
    this.#changed(this.list())
  }

  /**
   * Adds plugin `owner`'s runtime for component `id`, which its manifest declares, looks for it and tells of the list.
   * The app's own ids are refused, as is an id another plugin provides.
   */
  register(id: ComponentId, owner: string, runtime: Provided): void {
    const taken = this.#entries.get(id)
    if (taken?.owner === APP) throw new Error(`组件「${id}」由应用提供，插件不能替换`)
    if (!this.#plugins.declared().some((d) => d.id === id && d.plugin === owner))
      throw new Error(`插件 ${owner} 的清单没有声明组件「${id}」`)
    if (taken) throw new Error(`组件「${id}」已由插件 ${taken.owner} 提供`)
    const entry: Entry = { id, owner, runtime, status: { system: null, ours: null } }
    this.#entries.set(id, entry)
    for (const wake of this.#waiting.get(id) ?? []) wake()
    void this.#look(entry).then(() => this.#emit())
  }

  /** Drops the components of plugin `owner`, whose process is gone, calling off their downloads under way. */
  unregister(owner: string): void {
    const gone = [...this.#entries.values()].filter((e) => e.owner === owner)
    for (const e of gone) {
      e.status.job?.abort.abort()
      this.#entries.delete(e.id)
    }
    if (gone.length) this.#emit()
  }

  /** Looks on the machine and in the app's own folder again, asking the GPU driver again too. */
  detect(): Promise<void> {
    this.#gpu.forget()
    return Promise.all([...this.#entries.values()].map((e) => this.#look(e))).then(() => this.#emit())
  }

  /** Where it is on the machine and where its own download is; a look that fails says why in the state. */
  #look(e: Entry): Promise<void> {
    const { runtime, status: s } = e
    e.looked = Promise.all([runtime.ours(), runtime.system(), runtime.unusable?.() ?? null]).then(
      ([ours, system, unusable]) => {
        ;[s.ours, s.system, s.unusable] = [ours, system, unusable]
        delete s.unlooked
        return this.#measure(e)
      },
      (error: unknown) => {
        // What an earlier look found may be gone since, and `need` must not give it.
        ;[s.ours, s.system, s.unusable, s.disk] = [null, null, null, undefined]
        s.unlooked = worded(error)
        console.warn(`[components] could not look for ${e.id}: ${messageOf(error)}`)
      },
    )
    return e.looked
  }

  /**
   * Measures the disk the app's own download takes. The size is only shown: one that cannot be read, e.g. while an
   * install moves files or for an unreadable file, is left out and never makes the runtime look missing or failed.
   */
  #measure(e: Entry): Promise<void> {
    const s = e.status
    return diskOf(e, s.ours).then(
      (disk) => {
        s.disk = disk
      },
      (error: unknown) => {
        delete s.disk
        console.warn(`[components] could not measure ${e.id}: ${messageOf(error)}`)
      },
    )
  }

  /** Asks what the newest versions are, which marks older downloads as `update`; a source that cannot be reached is skipped. */
  async check(): Promise<void> {
    await Promise.all(
      [...this.#entries.values()].map(async ({ runtime, status }) => {
        const latest = await runtime.latest?.().catch(() => null)
        if (latest) status.latest = latest
      }),
    )
    this.#emit()
  }

  /** The runtime's path: found on the machine, downloaded earlier, or downloaded now. */
  async need(id: ComponentId): Promise<string> {
    return (await this.found(id)).path
  }

  /** The interpreter for one lock. The Python shown in settings may be another installed minor. */
  async python(minor: string, signal?: AbortSignal): Promise<{ path: string; version: string }> {
    this.#here()
    if (!/^\d+\.\d+$/.test(minor) || newer(MIN_PYTHON.join('.'), minor))
      throw new KernelError('unavailable', `运行环境需要 Python ${MIN_PYTHON.join('.')} 或更高版本`)
    const e = this.#entryOf('python')
    const { runtime, status: s } = e
    const matches = (f: Found | null): f is Found & { version: string } => !!f?.version?.startsWith(`${minor}.`)
    const active = s.job
    let found: Found | null = null
    if (active?.minor !== minor) {
      await (e.looked ?? this.#look(e))
      signal?.throwIfAborted()
      found = matches(s.ours) ? s.ours : await runtime.ours(minor)
      found ??= matches(s.system) ? s.system : await runtime.system(minor)
      if (active?.removing) throw new WorkCancelled('已取消安装 Python')
    }
    found ??= await this.#download(e, minor, signal)
    if (!matches(found)) throw new KernelError('unavailable', `无法确认 Python ${minor} 的版本：请重新检查组件`)
    return found
  }

  /** What `need` gives, with its version. A system runtime `fits` refuses gives way to the app's own download. */
  async found(id: ComponentId, fits: (found: Found) => boolean = () => true): Promise<Found> {
    this.#here()
    const e = await this.#provided(id)
    const s = e.status
    await (e.looked ?? this.#look(e))
    // A failed look knows nothing of what is installed, and installing on it would download again what may be there.
    if (s.unlooked) await this.#look(e)
    if (s.unlooked) throw new KernelError('unavailable', s.unlooked.message, { detail: s.unlooked.detail })
    // The app's own is given even when it does not fit: downloading it again would give the same.
    const found = [s.ours, s.system].find((f) => f && fits(f)) ?? s.ours
    if (found && !s.job) return found
    if (s.unusable) throw new KernelError('unavailable', s.unusable.reason, { detail: s.unusable.detail })
    return this.#download(e)
  }

  async #download(e: Entry, minor?: string, signal?: AbortSignal): Promise<Found> {
    // `install` names the runtime for the page that installs it; whoever needs it here names what failed in its own
    // words, so its failure is passed on bare, not as 「…」没有装好 inside the caller's own.
    const found = await this.#install(e, 'implicit', minor, signal).catch((error: unknown) => {
      if (error instanceof KernelError && error.code === 'refused') throw error
      const { message, detail } = e.status.problem ?? worded(error)
      throw new KernelError('unavailable', message, { cause: error, detail })
    })
    if (!found && minor) throw new WorkCancelled('已取消安装 Python')
    if (!found) throw new KernelError('unavailable', `${e.id} 没有装好`)
    return found
  }

  /** What `found` gives as it is on the machine now, null when it would download first. */
  async present(id: ComponentId): Promise<Found | null> {
    this.#here()
    const e = await this.#provided(id)
    await (e.looked ?? this.#look(e))
    const { ours, system, job } = e.status
    return job ? null : (ours ?? system)
  }

  /**
   * Downloads it (again, for an update); resolves when done, and rejects when it failed, which the state says too. One
   * called off resolves: it was removed, which whoever removed it knows, or its plugin is gone and it with it.
   */
  async install(id: ComponentId): Promise<void> {
    this.#here()
    await this.#install(this.#entryOf(id), 'explicit')
  }

  async #install(
    e: Entry,
    mode: 'explicit' | 'implicit',
    minor = e.id === 'python' ? DEFAULT_PYTHON : undefined,
    signal?: AbortSignal,
  ): Promise<Found | null> {
    const { id, runtime, status: s } = e
    const status = () => `${id} ${Math.floor((s.job?.fraction ?? 1) * 100)}%`
    // The two minors share one folder and one remove button, but neither is an answer to a request for the other.
    while (minor && s.job && (s.job.minor !== minor || s.job.abort.signal.aborted)) {
      const previous = s.job
      await Promise.allSettled([previous.done])
      if (previous.removing) return null
    }
    signal?.throwIfAborted()
    workUnderWay.getStore()?.signal.throwIfAborted()
    if (s.job) {
      s.job.share?.()
      followInstall(s.job.done, status)
      return s.job.done
    }
    // An explicit install already reserved its bytes. Only charge a new implicit job, after waiting for any other minor.
    const scope = mode === 'implicit' && runCompute.getStore()
    if (typeof scope === 'object') scope.reserveComponent?.(s.latest?.size)
    const abort = new AbortController()
    let shown = 0
    const job: NonNullable<Status['job']> = { abort, ...(minor && { minor }), fraction: 0, done: Promise.resolve(null) }
    if (signal) {
      const stop = () => abort.abort()
      signal.addEventListener('abort', stop, { once: true })
      job.share = () => signal.removeEventListener('abort', stop)
    }
    const progress = ({ bytes, total, bytesPerSecond, etaSeconds }: Progress) => {
      job.fraction = total ? bytes / total : 0
      job.bytesPerSecond = bytesPerSecond
      job.etaSeconds = etaSeconds
      const now = Date.now()
      // The page needs a download's progress a few times a second, not once per network packet.
      if (now - shown >= 250) {
        shown = now
        this.#emit()
      }
    }
    job.done = runtime
      .install({ signal: abort.signal, progress, need: (other) => this.need(other) }, minor)
      .then(async () => {
        const found = await runtime.ours(minor)
        if (minor && !found) throw new Error(`找不到可用的 Python ${minor}：请更新 uv 后重试`)
        delete s.problem
        if (!minor || minor === DEFAULT_PYTHON || !s.ours?.version?.startsWith(`${DEFAULT_PYTHON}.`)) s.ours = found
        await this.#measure(e)
        return found
      })
      .catch((error: unknown) => {
        if (abort.signal.aborted) return null
        s.problem = installFailure(error, '安装时出错：重试')
        console.warn(`[components] ${id} did not install: ${messageOf(error)}`)
        const name = this.#plugins.declared().find((d) => d.id === id)?.data.name ?? id
        throw new KernelError('unavailable', `「${name}」没有装好：${s.problem.message}`, { cause: error, detail: s.problem.detail })
      })
      .finally(() => {
        job.share?.()
        delete s.job
        this.#emit()
      })
    s.job = job
    followInstall(job.done, status, () => abort.abort())
    delete s.problem
    this.#emit()
    return job.done
  }

  /** Deletes what the app or the plugin downloaded; a runtime found on the machine or come with the app is never touched. */
  async remove(id: ComponentId): Promise<void> {
    this.#here()
    const { runtime, status: s } = this.#entryOf(id)
    if (s.ours?.bundled) return
    if (s.job) {
      s.job.removing = true
      s.job.abort.abort()
      await s.job.done
    }
    await runtime.remove()
    s.ours = null
    delete s.disk
    this.#emit()
  }

  /**
   * The entry of `id`, waiting first when a plugin turned on declares it and has not provided it yet: plugins start in
   * parallel and again after an update, a crash or being turned on, so one may ask before the other has started.
   */
  async #provided(id: ComponentId): Promise<Entry> {
    const owner = this.#entries.has(id) ? undefined : this.#plugins.declared().find((d) => d.id === id)?.plugin
    if (owner !== undefined) {
      const waiting = this.#waiting.get(id) ?? new Set()
      this.#waiting.set(id, waiting)
      let wake!: () => void
      const registered = new Promise<void>((resolve) => waiting.add((wake = resolve)))
      try {
        await Promise.race([registered, this.#plugins.settled(owner)])
      } finally {
        waiting.delete(wake)
        if (!waiting.size) this.#waiting.delete(id)
      }
    }
    return this.#entryOf(id)
  }

  /** Refuses, on a server's project kernel, what would look for or download a runtime here. */
  #here(): void {
    if (this.#elsewhere !== undefined) throw new KernelError('unavailable', this.#elsewhere)
  }

  #entryOf(id: ComponentId): Entry {
    const e = this.#entries.get(id)
    if (e) return e
    const declared = this.#plugins.declared().find((d) => d.id === id)
    throw new Error(declared ? `提供组件「${id}」的插件 ${declared.plugin} 没有在运行` : `缺少提供组件「${id}」的插件`)
  }
}
