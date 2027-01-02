/**
 * The kernel's facade for plugin processes: each method a plugin's process can call with an `api` message, with the
 * schema of its arguments and what it does. A new method is one entry here; the protocol
 * between the processes stays as it is. The process is not trusted: every argument is checked here, and the caller is
 * the plugin the kernel started the process for, never what the process says it is.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { Invocation, Outcome } from '@picreation/core'
import type { BackendCatalog, Cost, DocumentSnapshot, LibraryState } from '@picreation/plugin-api'
import type { Backends } from './backend'
import { pluginRuntime, type Components } from './components'
import { netFileSchema, requestSchema, within, type Downloads } from './downloads'
import { workUnderWay } from './downloadWork'
import type { GpuArbiter, Lease } from './gpu/arbiter'
import type { Gpu } from './gpu/probe'
import type { StepRuns } from './editSteps'
import { ruleSchema, toldSchema, type ModelLibrary } from './modelLibrary'
import { ModelLicences, type ModelCall } from './modelLicences'
import type { Net } from './net/service'
import type { Topics } from './plugin-host/protocol'
import { oneLine, permission, validTerms } from './plugin-host/terms'
import type { InvokeOptions } from './pluginHost'
import { processSpecSchema, runSpecSchema, type ProcessSupervisor } from './processes'
import { unready, type PythonEnvs } from './pythonEnvs'
import { MAX_FEATHER } from './redraw'
import type { Aside } from './runs'
import type { EnvInfo } from './shared/api'
import type { AskAnswer, AskRequest } from './shared/ask'
import type { Principal } from './shared/auth'
import { worded } from './shared/reason'
import { absolutePath, KernelError } from './shared/rpc'
import { costSchema, sizeBlocker } from './shared/steps'
import type { Spend, Spender, SpendGate } from './spend'

/** A host may answer several agents and a page at once. PluginHost restores only the pending command's context. */
export const commandAgent = new AsyncLocalStorage<Principal['acting']>()

/**
 * Hands a spend to the budget gate as whoever pays for it, such as the agent whose tool call the plugin answers, and
 * settles once it is done; refuses when the gate does. Once `signal` aborts, a question about it ends as `cancel`.
 */
export type Payer = (spend: Spend & Pick<Spender, 'signal'>) => Promise<unknown>

export interface PluginCaller {
  id: string
  /** Who the document's history names for what the plugin changes. */
  actor: `plugin:${string}`
  /** The turn of the kernel's call the plugin's code was answering, which the commands it runs then join. */
  turn?: string
  /** Who pays for what the plugin spends while answering that call; the plugin itself when left out. */
  payer?: Payer
  /** How its questions are asked while answering that call, for one a run in the queue makes. */
  aside?: Aside
  /** The target of the current model request, as invoked by the kernel rather than named by a plugin. */
  model?: ModelCall
  /**
   * The person (`accountOf`) that call is for: its questions go to them, and what the plugin spends on its own is
   * weighed on their budget. A server's kernel refuses both for a call that names nobody.
   */
  account?: string
  /**
   * Aborts once nobody waits for the answer to that call any more: it was answered, cancelled or ran out of time. A
   * question asked in it then ends as a no, a spend still asked about ends unasked, and one approved after spends nothing.
   */
  signal?: AbortSignal
}

/** Why the facade refused a call, so the plugin can tell a mistake of its own from a failure of the work. */
export type RefusalCode = 'invalid' | 'not-found' | 'stale' | 'refused'

export class PluginApiError extends Error {
  readonly code: RefusalCode
  /** What the system said of it, for 「详情」. */
  readonly detail: string | undefined

  constructor(code: RefusalCode, message: string, detail?: string) {
    super(message)
    this.name = 'PluginApiError'
    this.code = code
    this.detail = detail
  }
}

const unreadyError = (info: EnvInfo) => new PluginApiError('refused', unready(info), info.detail)

interface ApiMethod<A extends unknown[]> {
  args: z.ZodType<A>
  run(caller: PluginCaller, args: A): unknown
}

export interface PluginApi {
  /** Runs `method` for `caller` with the arguments as they arrived. */
  call(caller: PluginCaller, method: string, args: unknown[]): Promise<unknown>
}

function definePluginApi<M extends Record<string, unknown[]>>(methods: { [K in keyof M]: ApiMethod<M[K]> }): PluginApi {
  const table = methods as Record<string, ApiMethod<unknown[]>>
  return {
    async call(caller, method, args) {
      // Own keys only: a name such as `constructor` is no method.
      const entry = Object.hasOwn(table, method) ? table[method] : undefined
      if (!entry) throw new PluginApiError('not-found', `内核没有提供 ${method}`)
      const parsed = entry.args.safeParse(args)
      if (!parsed.success) throw new PluginApiError('invalid', `${method} 的参数不对：${z.prettifyError(parsed.error)}`)
      return await entry.run(caller, parsed.data)
    },
  }
}

export interface PluginApiServices {
  /** Plugins' own data goes under plugins/<id> here. */
  dataDir: string
  /**
   * The agent tool calls under way: runs a command as part of plugin `plugin`'s call `call`, in its caller's turn;
   * undefined when that call is over or not the plugin's.
   */
  agentTools: { execute(plugin: string, call: string, command: string, args: unknown): Outcome | undefined }
  backends: Backends
  components: Components
  gpu?: Pick<Gpu, 'devices'> | undefined
  /** Turns on the GPU (`context.gpu.acquire`), and what each plugin says it holds there. */
  arbiter?: Pick<GpuArbiter, 'acquire' | 'holding' | 'exited'> | undefined
  library: ModelLibrary
  queue: Downloads
  /** The edit-step runs under way; a plugin's redraws and engine calls go to the run they name. */
  steps: StepRuns
  /** The budget gate, which a plugin's spends that no caller pays for go through as the plugin's own. */
  spend: Pick<SpendGate, 'run'>
  /** Whether `plugin`'s manifest declares `backend`; a plugin reports for those only. */
  declares(plugin: string, backend: string): boolean
  /** The open project's document and its revision. */
  read(): DocumentSnapshot
  /** Runs a command on the open project's document. */
  execute(invocation: Invocation): Outcome
  /** The programs run for plugins (`context.process`). */
  processes: ProcessSupervisor
  /** The plugins' Python environments (`context.python`); a plugin reaches only its own, by their ids. */
  envs?: Pick<PythonEnvs, 'settled' | 'info' | 'python' | 'install' | 'derive'> | undefined
  /** Where plugins' downloads and requests (`context.net`) go, with the kernel's own. */
  net: Pick<Net, 'download' | 'fetch' | 'env' | 'resolve'>
  /** Puts a question to the person at a page (`ask.ts`). */
  ask(request: AskRequest, signal: AbortSignal): Promise<AskAnswer>
  /** The name `plugin`'s manifest gives it, for the user. */
  name(plugin: string): string
  /** Calls `method` of a target that `plugin` registered in its process, such as `ours` of `component:ffmpeg`. */
  invoke(plugin: string, target: string, method: string, args: unknown[], options?: InvokeOptions): Promise<unknown>
  /** Tells `plugin`'s process what one of its programs did, or how far one of its downloads got. */
  tell<T extends 'process.line' | 'process.state' | 'net.progress' | 'python.changed'>(plugin: string, topic: T, payload: Topics[T]): void
}

export type ProjectPluginApi = Pick<PluginApiServices, 'steps' | 'execute' | 'read' | 'agentTools' | 'ask' | 'spend'>

export type PluginApiOptions = Omit<PluginApiServices, keyof ProjectPluginApi> & {
  projectApi?: ProjectPluginApi | undefined
}

/** What a plugin's `register` says of a model file or folder, which it names by its full path. */
const registeredSchema = toldSchema.extend({ path: absolutePath('模型位置') })
/** The backend checks the rest of the report; licence terms must be safe before any page displays them. */
const report = <T>() => z.custom<T>((value) => typeof value === 'object' && value !== null && !Array.isArray(value))

const seed = z
  .int()
  .min(0)
  .max(2 ** 32 - 1)
  .nullable()
/** A redraw an edit step asks for (`RedrawRequest`). */
const redrawSchema = z.strictObject({
  input: z.string().min(1),
  mask: z.string().min(1).optional(),
  prompt: z.string(),
  strength: z.number().min(0).max(1),
  feather: z.number().min(0).max(MAX_FEATHER).optional(),
  seed,
  mode: z.enum(['redraw', 'instruct', 'erase', 'extend']).optional(),
  model: z.string().min(1).optional(),
  count: z.int().min(1).max(8).optional(),
})
/** Another engine task an edit step asks for (`TaskRequest`). */
const taskSchema = z.strictObject({
  media: z.array(z.string().min(1)).optional(),
  prompt: z.string().optional(),
  params: z.record(z.string(), z.json()).optional(),
  model: z.string().min(1).optional(),
  width: z.int().positive().optional(),
  height: z.int().positive().optional(),
  duration: z.number().positive().optional(),
  seed: seed.optional(),
})
/** Decoded pixels an edit step hands the kernel to encode or resize (`Bitmap`). */
const bitmapSchema = z
  .strictObject({ width: z.int().positive(), height: z.int().positive(), data: z.instanceof(Uint8Array) })
  .refine((b) => sizeBlocker(b) === null && b.data.length === b.width * b.height * 4, {
    message: '像素数据和尺寸不符，或者图片太大',
  })
/** How a command the bus would not run is told to the plugin; the rest are `refused`. */
const OUTCOME_CODE: Partial<Record<Extract<Outcome, { ok: false }>['code'], RefusalCode>> = {
  unknown_command: 'not-found',
  invalid_args: 'invalid',
  stale: 'stale',
}

/** The id a plugin's process gives a program it asks for, to name it in later calls and in the events about it. */
const handleSchema = z.string().min(1).max(100)

/** The most of a `net.fetch` answer's body the kernel reads and sends to the plugin: metadata, not files. */
const MAX_FETCH_BYTES = 32 * 1024 * 1024
/** How often a download tells its plugin how far it got: a few times a second, not with every piece. */
const NET_PROGRESS_MS = 250

/** The id a plugin's process gives a download or request of `context.net`, to call it off by and hear of it. */
const transferSchema = z.string().min(1).max(100)
const webUrl = z.url({ protocol: /^https?$/ })
const fetchInitSchema = z.strictObject({
  method: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.union([z.string(), z.instanceof(Uint8Array)]).optional(),
  mirrors: z.boolean().optional(),
})

/** An answer's body, refused once it passes `MAX_FETCH_BYTES`, so a plugin cannot fill the kernel's memory. */
async function cappedBody(response: Response): Promise<Uint8Array> {
  const pieces: Uint8Array[] = []
  let bytes = 0
  for await (const piece of response.body ?? []) {
    bytes += piece.byteLength
    // Leaving the loop cancels the rest of the body.
    if (bytes > MAX_FETCH_BYTES) {
      throw new PluginApiError('refused', `回答超过 ${MAX_FETCH_BYTES / 1024 / 1024} MiB，大文件请用 net.download`)
    }
    pieces.push(piece)
  }
  return Buffer.concat(pieces)
}

/** Whether `path`, absolute, is inside `dir`. */
function inside(dir: string, path: string): boolean {
  const rest = relative(dir, path)
  return rest !== '' && rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest)
}

/** Server projects leave GPU access and Python environments to the worker. */
function localCompute<T>(service: T | undefined): T {
  if (service === undefined) throw new PluginApiError('refused', '服务器的运行环境由所有者管理')
  return service
}

/** The methods every plugin process can call, over the kernel's services. */
export function pluginApi(s: PluginApiOptions): PluginApi & {
  /**
   * The plugin's process is gone: its downloads and requests under way are called off, as nobody waits for them, and
   * its GPU turn and leases end.
   */
  exited(plugin: string): void
  /** The environments moved on: each plugin whose environment now gives another Python, or none, is told. */
  envs(list: EnvInfo[]): void
} {
  const declared = (plugin: string, backend: string) => {
    if (!s.declares(plugin, backend)) throw new PluginApiError('refused', `插件没有声明后端 ${backend}`)
  }
  const project = () => {
    const api = s.projectApi
    if (!api) throw new PluginApiError('refused', '这项操作只能在项目中使用，不能在工作机上调用')
    return api
  }
  // A plugin draws only for a run of its own steps that is under way, so it cannot spend on engines outside one.
  const running = (plugin: string, run: string) => {
    const { steps } = project()
    if (!steps.running(plugin, run)) throw new PluginApiError('refused', '这次编辑已经结束，或者不属于这个插件')
    return steps
  }
  const ownEnv = async (envs: NonNullable<PluginApiServices['envs']>, plugin: string, env: string) => {
    await envs.settled()
    const info = envs.info(plugin, env)
    if (!info) throw new PluginApiError('not-found', `插件没有声明运行环境 ${env}`)
    return info
  }
  const licences = new Map<string, ModelLicences>()
  const install = async (id: string, env: string, signal?: AbortSignal) => {
    const envs = localCompute(s.envs)
    await ownEnv(envs, id, env)
    signal?.throwIfAborted()
    await envs.install(id, env, signal).catch(async (error: unknown) => {
      if (error instanceof KernelError) throw unreadyError(await ownEnv(envs, id, env))
      throw error
    })
    if (signal?.aborted) throw new PluginApiError('refused', '已取消安装运行环境')
    if (envs.python(id, env) === null) throw unreadyError(await ownEnv(envs, id, env))
  }
  /** The Python each environment gave its plugin when last looked at or asked for, by `<plugin>/<id>`. */
  const served = new Map<string, string | null>()
  const supervised = (plugin: string, handle: string) => {
    const program = s.processes.get(plugin, handle)
    if (!program) throw new PluginApiError('not-found', `插件没有进程 ${handle}`)
    return program
  }
  /** Each plugin's GPU leases by the handle its process gave them, with how to call off the wait for one not given yet. */
  const leases = new Map<string, Map<string, { abort: AbortController; lease?: Lease }>>()
  /** Each plugin's questions waiting for the person, called off when its process ends, as nobody waits for the answer. */
  const asking = new Map<string, Set<AbortController>>()
  /**
   * Each plugin's spends, from `spend.begin` until what they cost is in the ledger, by handle: whether each is under way
   * yet, and how to end it with what it cost.
   */
  const spending = new Map<string, Map<string, { begun: boolean; end(cost: Cost | null): void }>>()
  /** Each plugin's `context.net` transfers under way, by handle, and the files being downloaded. */
  const transfers = new Map<string, Map<string, AbortController>>()
  const downloading = new Set<string>()
  /**
   * Runs `work` under `handle` of `plugin`, which `net.cancel` and the end of the plugin's process call off. Called off,
   * it answers nothing rather than fail: the plugin ends it as called off itself, and no failure goes to its log.
   */
  const transfer = async <T>(plugin: string, handle: string, work: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> => {
    const own = transfers.get(plugin) ?? new Map<string, AbortController>()
    if (own.has(handle)) throw new PluginApiError('invalid', `传输 ${handle} 已经存在`)
    const abort = new AbortController()
    // Taken before the first await, so a `net.cancel` sent right after the request finds it.
    transfers.set(plugin, own.set(handle, abort))
    try {
      return await work(abort.signal)
    } catch (error) {
      if (abort.signal.aborted) return undefined
      throw error
    } finally {
      own.delete(handle)
      if (own.size === 0 && transfers.get(plugin) === own) transfers.delete(plugin)
    }
  }
  /** `file` as a download target: in the plugin's data folder or the library's folder, and not downloading already. */
  const target = (plugin: string, file: string) => {
    if (!inside(join(s.dataDir, 'plugins', plugin), file) && !inside(s.library.dir, file)) {
      throw new PluginApiError('refused', `插件只能下载到它的数据文件夹或模型库文件夹：${file}`)
    }
    // Two transfers into one part file would write over each other's chunks; the path is compared as written out.
    const into = resolve(file)
    if (downloading.has(into)) throw new PluginApiError('refused', `这个文件正在下载：${file}`)
    return into
  }
  /** Tells the plugin how a command the bus would not run went wrong. */
  const result = (outcome: Outcome) => {
    if (outcome.ok) return outcome.result
    throw new PluginApiError(OUTCOME_CODE[outcome.code] ?? 'refused', outcome.message)
  }
  const api = definePluginApi({
    'agentTools.execute': {
      args: z.tuple([z.string(), z.string().min(1), z.unknown()]),
      run: ({ id }, [call, command, args]) => {
        const outcome = project().agentTools.execute(id, call, command, args)
        if (!outcome) throw new PluginApiError('refused', '这次工具调用已经结束，或者不属于这个插件')
        return result(outcome)
      },
    },
    // The plugin chooses only the words: who asks is the facade's, so a question cannot pass for the app's own, and only
    // a page that may administer the machine is shown it, as a yes there reaches the machine.
    ask: {
      args: z.tuple([
        z.strictObject({
          title: oneLine(200),
          message: oneLine(2000).optional(),
          accept: oneLine(20),
          decline: oneLine(20).optional(),
          timeoutMs: z.int().positive().optional(),
        }),
      ]),
      run: async ({ id, account, aside, signal }, [question]) => {
        const api = s.projectApi
        if (!api) return false
        const own = asking.get(id) ?? new Set<AbortController>()
        const abort = new AbortController()
        asking.set(id, own.add(abort))
        try {
          const origin = { kind: 'plugin' as const, label: s.name(id) }
          const by = account === undefined ? {} : { account }
          const over = signal ? AbortSignal.any([abort.signal, signal]) : abort.signal
          const ask = () => api.ask({ ...question, origin, scope: 'admin', ...by }, over)
          const answer = await (aside ? aside(ask) : ask())
          return answer.action === 'accept'
        } finally {
          own.delete(abort)
          if (own.size === 0 && asking.get(id) === own) asking.delete(id)
        }
      },
    },
    'models.confirm': {
      args: z.tuple([permission]),
      run: async ({ id, model, account, aside, signal }, [offer]) => {
        if (!model || !signal || model.item !== offer.id) throw new PluginApiError('refused', '没有对应的模型请求')
        declared(id, model.backend)
        if (offer.setup) {
          if (!model.download || !model.admin) throw new PluginApiError('refused', '只有管理员可以安装模型运行环境')
          const info = await ownEnv(localCompute(s.envs), id, offer.setup.python)
          if (info.backend && info.backend !== model.backend) throw new PluginApiError('refused', '这个运行环境不属于所选引擎')
        }
        const api = s.projectApi
        const unavailable = model.download ? '请由管理员在应用内确认模型许可' : '请用当前账号在应用内确认模型许可'
        if (!api) throw new PluginApiError('refused', unavailable)
        const session = licences.get(id) ?? new ModelLicences()
        licences.set(id, session)
        const answer = await session.confirm(model, offer, s.name(id), account, signal, (request, until) => {
          const ask = () => api.ask(request, until)
          return aside ? aside(ask) : ask()
        })
        if (answer !== 'accept' || signal.aborted) {
          const why =
            answer === 'decline'
              ? '未同意模型许可'
              : answer === 'unavailable'
                ? unavailable
                : answer === 'timeout'
                  ? '确认模型许可已超时'
                  : '已取消确认模型许可'
          throw new PluginApiError('refused', `${why}，未${model.download ? '安装' : '运行'}「${offer.name}」`)
        }
        if (offer.setup) model.python = offer.setup.python
        return true
      },
    },
    'models.setup': {
      args: z.tuple([z.string()]),
      run: async ({ id, model, signal }, [env]) => {
        if (!signal || !model?.admin || !model.download || model.python !== env)
          throw new PluginApiError('refused', '请由管理员先确认模型及运行环境的安装')
        delete model.python
        return install(id, env, signal)
      },
    },
    'backends.catalog': {
      args: z.tuple([
        z.string(),
        report<BackendCatalog>().refine((c) => Array.isArray(c.models) && c.models.every(validTerms)),
        z.boolean().optional(),
      ]),
      run: ({ id }, [backend, catalog, edits]) => {
        declared(id, backend)
        s.backends.catalog(backend, catalog, edits === true)
      },
    },
    'backends.library': {
      args: z.tuple([z.string(), report<LibraryState>().refine((s) => Array.isArray(s.items) && s.items.every(validTerms))]),
      run: ({ id }, [backend, state]) => {
        declared(id, backend)
        s.backends.library(backend, state)
      },
    },
    // Any name: the kernel answers one it does not have with an error. A component is a program, or the libraries one
    // loads, that the plugin is about to run.
    'components.need': {
      args: z.tuple([z.string()]),
      run: (_, [id]) => s.components.need(id),
    },
    'components.provide': {
      args: z.tuple([z.string()]),
      run: ({ id }, [component]) =>
        s.components.register(
          component,
          id,
          pluginRuntime((method, options) => s.invoke(id, `component:${component}`, method, [], options)),
        ),
    },
    'document.execute': {
      args: z.tuple([z.string().min(1), z.unknown(), z.strictObject({ baseRev: z.int().nonnegative().optional() }).optional()]),
      // The facade supplies the identity. A command run for an agent never inherits the plugin's turn, even if the agent has none.
      run: ({ actor, turn, account }, [command, args, options]) => {
        const acting = commandAgent.getStore()
        if (acting) workUnderWay.getStore()?.signal.throwIfAborted()
        return result(
          project().execute({
            command,
            args,
            ...(acting ?? { actor, ...(turn ? { turn } : {}) }),
            ...(account === undefined ? {} : { account }),
            ...(options?.baseRev === undefined ? {} : { baseRev: options.baseRev }),
          }),
        )
      },
    },
    'document.read': {
      args: z.tuple([]),
      run: () => project().read(),
    },
    'downloads.cancel': {
      args: z.tuple([z.string()]),
      run: async ({ id }, [download]) => {
        if (s.queue.list().some((d) => d.id === download && d.owner === id)) await s.queue.cancel(download)
      },
    },
    /** Queues a download under the id given, unless the file is downloading already; answers the download's id. */
    'downloads.enqueue': {
      args: z.tuple([z.string().min(1), requestSchema]),
      run: ({ id, signal }, [download, { file, into, ...request }]) => {
        signal?.throwIfAborted()
        const root = into === 'models' ? s.library.dir : join(s.dataDir, 'plugins', id)
        return s.queue.add(id, { ...request, file: within(root, file) }, download)
      },
    },
    'edit.engine': {
      args: z.tuple([z.string(), z.string().min(1), taskSchema]),
      run: ({ id }, [run, task, request]) => running(id, run).engine(id, run, task, request),
    },
    'edit.image.read': {
      args: z.tuple([z.string(), z.string().min(1)]),
      run: ({ id }, [run, path]) => running(id, run).read(id, run, path),
    },
    'edit.image.resize': {
      args: z.tuple([z.string(), bitmapSchema, z.int().positive(), z.int().positive()]),
      run: ({ id }, [run, bitmap, width, height]) => {
        const steps = running(id, run)
        const blocker = sizeBlocker({ width, height })
        if (blocker) throw new PluginApiError('invalid', blocker)
        return steps.resize(id, run, bitmap, width, height)
      },
    },
    'edit.image.write': {
      args: z.tuple([z.string(), bitmapSchema, z.string().min(1)]),
      run: ({ id }, [run, bitmap, path]) => running(id, run).write(id, run, bitmap, path),
    },
    'edit.redraw': {
      args: z.tuple([z.string(), redrawSchema]),
      run: ({ id }, [run, request]) => running(id, run).redraw(id, run, request),
    },
    // Called off, it answers nothing rather than fail: the plugin has rejected its own wait, and no failure goes to its log.
    'gpu.acquire': {
      args: z.tuple([handleSchema, z.strictObject({ bytes: z.number().min(0).optional(), label: z.string().trim().min(1).max(200) })]),
      run: async ({ id }, [handle, { bytes, label }]) => {
        const arbiter = localCompute(s.arbiter)
        const own = leases.get(id) ?? new Map<string, { abort: AbortController; lease?: Lease }>()
        if (own.has(handle)) throw new PluginApiError('invalid', `显卡租约 ${handle} 已经存在`)
        const entry: { abort: AbortController; lease?: Lease } = { abort: new AbortController() }
        leases.set(id, own.set(handle, entry))
        try {
          entry.lease = await arbiter.acquire(id, { ...(bytes !== undefined ? { bytes } : {}), label, signal: entry.abort.signal })
        } catch (error) {
          own.delete(handle)
          if (entry.abort.signal.aborted) return
          throw error
        }
      },
    },
    'gpu.devices': { args: z.tuple([]), run: () => localCompute(s.gpu).devices() },
    'gpu.holding': {
      args: z.tuple([z.number().min(0)]),
      run: ({ id }, [bytes]) => localCompute(s.arbiter).holding(id, bytes),
    },
    'gpu.release': {
      args: z.tuple([handleSchema]),
      run: ({ id }, [handle]) => {
        localCompute(s.arbiter)
        const own = leases.get(id)
        const entry = own?.get(handle)
        own?.delete(handle)
        if (own?.size === 0) leases.delete(id)
        if (entry?.lease) entry.lease.release()
        else entry?.abort.abort()
      },
    },
    'net.cancel': { args: z.tuple([transferSchema]), run: ({ id }, [handle]) => transfers.get(id)?.get(handle)?.abort() },
    'net.download': {
      args: z.tuple([transferSchema, netFileSchema, absolutePath('下载位置')]),
      run: ({ id }, [handle, request, file]) => {
        const into = target(id, file)
        downloading.add(into)
        let told = -Infinity
        return transfer(id, handle, async (signal) => {
          const blocked = await s.library.unreachable(into)
          if (blocked) throw new PluginApiError('refused', blocked)
          await s.net.download({ ...request, target: into }, signal, ({ bytes, total }) => {
            const now = Date.now()
            // The last piece is told whatever the time, so a plugin showing it sees the whole file arrive.
            if (now - told < NET_PROGRESS_MS && bytes !== total) return
            told = now
            s.tell(id, 'net.progress', { handle, bytes, ...(total !== undefined ? { total } : {}) })
          })
        }).finally(() => downloading.delete(into))
      },
    },
    'net.env': { args: z.tuple([z.array(z.string())]), run: (_, [upstreams]) => s.net.env(upstreams) },
    'net.fetch': {
      args: z.tuple([transferSchema, webUrl, fetchInitSchema]),
      run: ({ id }, [handle, url, { body, ...init }]) =>
        transfer(id, handle, async (signal) => {
          const response = await s.net.fetch(url, {
            ...init,
            ...(body !== undefined ? { body: body as Uint8Array<ArrayBuffer> | string } : {}),
            signal,
          })
          return { status: response.status, headers: Object.fromEntries(response.headers), body: await cappedBody(response) }
        }),
    },
    'net.resolve': {
      args: z.tuple([webUrl, z.enum(['file', 'index'])]),
      run: (_, [url, use]) => s.net.resolve(url, use),
    },
    'process.dispose': { args: z.tuple([handleSchema]), run: ({ id }, [handle]) => s.processes.dispose(id, handle) },
    'process.ready': { args: z.tuple([handleSchema]), run: ({ id }, [handle]) => supervised(id, handle).ready() },
    // The run's own lines go back to the process that asked, which hears them while it waits for the answer.
    'process.run': {
      args: z.tuple([handleSchema, runSpecSchema]),
      run: (caller, [handle, spec]) =>
        s.processes.run({ id: caller.id }, handle, spec, (stream, line) => s.tell(caller.id, 'process.line', { handle, stream, line })),
    },
    'process.stop': { args: z.tuple([handleSchema]), run: ({ id }, [handle]) => s.processes.stop(id, handle) },
    'process.supervise': {
      args: z.tuple([handleSchema, processSpecSchema]),
      run: (caller, [handle, spec]) => {
        if (s.processes.get(caller.id, handle)) throw new PluginApiError('invalid', `进程 ${handle} 已经存在`)
        const program = s.processes.supervise({ id: caller.id }, handle, spec)
        program.onLine((stream, line) => s.tell(caller.id, 'process.line', { handle, stream, line }))
        program.onState((state, ended) => s.tell(caller.id, 'process.state', { handle, state, ...(ended ? { ended: ended.message } : {}) }))
      },
    },
    'process.write': {
      args: z.tuple([handleSchema, z.string()]),
      run: ({ id }, [handle, line]) => supervised(id, handle).write(line),
    },
    'python.derive': {
      args: z.tuple([
        z.string(),
        z.strictObject({
          name: z.string().regex(/^[a-z0-9]{1,32}$/),
          // One requirement a line, as a requirements file has them; a line break would start another.
          requirements: z.array(z.string().regex(/^[^\r\n]{1,500}$/)).max(500),
          keep: z
            .array(z.string().regex(/^[a-z0-9]{1,32}$/))
            .max(8)
            .optional(),
          unpin: z
            .array(z.string().regex(/^[A-Za-z0-9][\w.-]{0,99}$/))
            .max(500)
            .optional(),
        }),
      ]),
      run: async ({ id }, [env, extra]) => {
        const envs = localCompute(s.envs)
        await ownEnv(envs, id, env)
        return envs.derive(id, env, extra)
      },
    },
    'python.install': { args: z.tuple([z.string()]), run: ({ id }, [env]) => install(id, env) },
    'python.ready': {
      args: z.tuple([z.string()]),
      run: async ({ id }, [env]) => {
        const envs = localCompute(s.envs)
        const info = await ownEnv(envs, id, env)
        const python = envs.python(id, env)
        if (python === null) throw unreadyError(info)
        served.set(`${id}/${env}`, python)
        return python
      },
    },
    // The gate weighs the spend and asks the person when it must; it is under way, its estimate held as spent, from
    // the answer until `spend.end` says what it cost.
    'spend.begin': {
      args: z.tuple([z.strictObject({ title: oneLine(40), estimate: costSchema })]),
      run: async (caller, [{ title, estimate }]) => {
        const api = project()
        const own = spending.get(caller.id) ?? new Map<string, { begun: boolean; end(cost: Cost | null): void }>()
        spending.set(caller.id, own)
        const handle = randomUUID()
        let started!: () => void
        const begun = new Promise<void>((resolve) => (started = resolve))
        let end!: (cost: Cost | null) => void
        const ended = new Promise<Cost | null>((resolve) => (end = resolve))
        const entry = { begun: false, end }
        own.set(handle, entry)
        const turn = caller.turn === undefined ? {} : { turn: caller.turn }
        const account = caller.account === undefined ? {} : { account: caller.account }
        const pay: Payer = caller.payer ?? ((spend) => api.spend.run({ ...spend, actor: caller.actor, ...turn, ...account }))
        const spend: Spend = {
          kind: 'spend',
          title,
          estimate: async () => [estimate],
          spend: async () => {
            // Approved after its process ended, or after the call it was made in, nobody is there to spend anything.
            if (!own.has(handle) || caller.signal?.aborted) return []
            entry.begun = true
            started()
            const cost = await ended
            // Nothing spent is nothing to put down.
            return cost ? (cost.amount > 0 ? [cost] : []) : undefined
          },
        }
        // A payer may refuse at once, before it hands anything to the gate.
        const paid = (async () => pay({ ...spend, ...(caller.signal ? { signal: caller.signal } : {}) }))().finally(() =>
          own.delete(handle),
        )
        // Once begun, nothing is left to fail but the ledger's write, which the gate reports itself.
        paid.catch(() => undefined)
        try {
          await Promise.race([begun, paid])
        } catch (error) {
          const { message, detail } = worded(error)
          throw Object.assign(new PluginApiError('refused', message), { detail })
        }
        if (!entry.begun) throw new PluginApiError('refused', '调用已经结束，没有花费')
        return handle
      },
    },
    // Left out, what it cost is the estimate.
    'spend.end': {
      args: z.tuple([z.string(), costSchema.nullable()]),
      run: ({ id }, [handle, cost]) => {
        project()
        const entry = spending.get(id)?.get(handle)
        if (!entry?.begun) throw new PluginApiError('not-found', `没有进行中的花费 ${handle}`)
        entry.end(cost)
      },
    },
    'models.classify': { args: z.tuple([ruleSchema]), run: (_, [rule]) => s.library.classify(rule) },
    // Listing a file makes the library, and every backend that reads it, read the file.
    'models.register': {
      args: z.tuple([registeredSchema]),
      run: async (_, [{ card, ...told }]) => {
        await s.library.register({ ...told, ...(card ? { card } : {}) })
      },
    },
  })
  return {
    call: (caller, method, args) => api.call(caller, method, args),
    exited: (plugin) => {
      licences.get(plugin)?.close()
      licences.delete(plugin)
      for (const abort of transfers.get(plugin)?.values() ?? []) abort.abort()
      for (const abort of asking.get(plugin) ?? []) abort.abort()
      // A process gone mid-spend says no more what it cost, so its estimate counts; one still asked about spends nothing.
      const spends = spending.get(plugin)
      for (const entry of spends?.values() ?? []) entry.end(null)
      spends?.clear()
      spending.delete(plugin)
      leases.delete(plugin)
      s.arbiter?.exited(plugin)
      s.components.unregister(plugin)
    },
    envs: (list) => {
      if (!s.envs) return
      for (const { plugin, id } of list) {
        const key = `${plugin}/${id}`
        const python = s.envs.python(plugin, id)
        const before = served.get(key)
        served.set(key, python)
        // One never looked at before was given to no plugin, so no server can be running with it.
        if (before !== undefined && before !== python) s.tell(plugin, 'python.changed', { id })
      }
    },
  }
}
