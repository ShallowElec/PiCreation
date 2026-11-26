/**
 * The kernel's facade for plugin processes: each method a plugin's process can call with an `api` message, with the
 * schema of its arguments, the capability it needs and what it does. A new method is one entry here; the protocol
 * between the processes stays as it is. The process is not trusted: every argument is checked here, and the caller is
 * the plugin the kernel started the process for, never what the process says it is.
 */
import { isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'
import type { Invocation, Outcome } from '@picreation/core'
import type { BackendCatalog, Capabilities, ComponentId, LibraryState } from '@picreation/plugin-api'
import type { Backends } from './backend'
import type { Components } from './components'
import { requestSchema, within, type Downloads } from './downloads'
import type { Gpu } from './gpu/probe'
import type { StepRuns } from './editSteps'
import { ruleSchema, toldSchema, type ModelLibrary } from './modelLibrary'
import type { Topics } from './plugin-host/protocol'
import { processSpecSchema, runSpecSchema, type ProcessOwner, type ProcessSupervisor } from './processes'
import { absolutePath } from './shared/rpc'

export interface PluginCaller {
  id: string
  /** Who the document's history names for what the plugin changes. */
  actor: `plugin:${string}`
  /** The plugin's folder, which it may name files in without a capability, as it may its data folder. */
  dir: string
  /** What its manifest declares; a method that needs more is refused. */
  capabilities: Capabilities
}

/** Why the facade refused a call, so the plugin can tell a mistake of its own from a failure of the work. */
export type RefusalCode = 'invalid' | 'not-found' | 'capability' | 'refused'

export class PluginApiError extends Error {
  readonly code: RefusalCode

  constructor(code: RefusalCode, message: string) {
    super(message)
    this.name = 'PluginApiError'
    this.code = code
  }
}

export interface ApiMethod<A extends unknown[]> {
  /** The capability the call needs and the caller has not declared, if any; checked after the arguments. */
  capability?(caller: PluginCaller, args: A): string | undefined
  args: z.ZodType<A>
  run(caller: PluginCaller, args: A): unknown
}

export interface PluginApi {
  /** Runs `method` for `caller` with the arguments as they arrived. */
  call(caller: PluginCaller, method: string, args: unknown[]): Promise<unknown>
}

export function definePluginApi<M extends Record<string, unknown[]>>(methods: { [K in keyof M]: ApiMethod<M[K]> }): PluginApi {
  const table = methods as Record<string, ApiMethod<unknown[]>>
  return {
    async call(caller, method, args) {
      // Own keys only: a name such as `constructor` is no method.
      const entry = Object.hasOwn(table, method) ? table[method] : undefined
      if (!entry) throw new PluginApiError('not-found', `内核没有提供 ${method}`)
      const parsed = entry.args.safeParse(args)
      if (!parsed.success) throw new PluginApiError('invalid', `${method} 的参数不对：${z.prettifyError(parsed.error)}`)
      const missing = entry.capability?.(caller, parsed.data)
      if (missing) throw new PluginApiError('capability', `插件未声明能力「${missing}」`)
      return await entry.run(caller, parsed.data)
    },
  }
}

export interface PluginApiServices {
  /** Plugins' own data goes under plugins/<id> here. */
  dataDir: string
  backends: Backends
  components: Components
  gpu: Pick<Gpu, 'devices'>
  library: ModelLibrary
  queue: Downloads
  /** The edit-step runs under way; a plugin's redraws and engine calls go to the run they name. */
  steps: StepRuns
  /** Whether `plugin`'s manifest declares `backend`; a plugin reports for those only. */
  declares(plugin: string, backend: string): boolean
  /** Runs a command on the open project's document. */
  execute(invocation: Invocation): Outcome
  /** The programs run for plugins (`context.process`). */
  processes: ProcessSupervisor
  /** Tells `plugin`'s process what one of its programs did. */
  tell<T extends 'process.line' | 'process.state'>(plugin: string, topic: T, payload: Topics[T]): void
}

/** What a plugin's `register` says of a model file or folder, which it names by its full path. */
const registeredSchema = toldSchema.extend({ path: absolutePath('模型位置') })
/** A backend's report, whose shape is the plugin's word, as it was before the facade checked anything. */
const report = <T>() => z.custom<T>((value) => typeof value === 'object' && value !== null && !Array.isArray(value))

const seed = z
  .int()
  .min(0)
  .max(2 ** 32 - 1)
  .nullable()
/** A redraw an edit step asks for (`RedrawRequest`); the mode that draws from an instruction is not offered yet. */
const redrawSchema = z.strictObject({
  input: z.string().min(1),
  mask: z.string().min(1).optional(),
  prompt: z.string(),
  strength: z.number().min(0).max(1),
  seed,
  mode: z.literal('redraw').optional(),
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
/** How a command the bus would not run is told to the plugin; the rest are `refused`. */
const OUTCOME_CODE: Partial<Record<Extract<Outcome, { ok: false }>['code'], RefusalCode>> = {
  unknown_command: 'not-found',
  invalid_args: 'invalid',
}

/** The id a plugin's process gives a program it asks for, to name it in later calls and in the events about it. */
const handleSchema = z.string().min(1).max(100)

/** What the programs run for `caller` get to know of it. */
const ownerOf = ({ id, capabilities }: PluginCaller): ProcessOwner => ({ id, env: capabilities.env?.names ?? [] })
const needsProcess = ({ capabilities }: PluginCaller) => (capabilities.process ? undefined : 'process')

/** Whether `path`, absolute, is inside `dir`. */
function inside(dir: string, path: string): boolean {
  const rest = relative(dir, path)
  return rest !== '' && rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest)
}

/** The methods every plugin process can call, over the kernel's services. */
export function pluginApi(s: PluginApiServices): PluginApi {
  const declared = (plugin: string, backend: string) => {
    if (!s.declares(plugin, backend)) throw new PluginApiError('refused', `插件没有声明后端 ${backend}`)
  }
  // A plugin draws only for a run of its own steps that is under way, so it cannot spend on engines outside one.
  const running = (plugin: string, run: string) => {
    if (!s.steps.running(plugin, run)) throw new PluginApiError('refused', '这次编辑已经结束，或者不属于这个插件')
  }
  const supervised = (plugin: string, handle: string) => {
    const program = s.processes.get(plugin, handle)
    if (!program) throw new PluginApiError('not-found', `插件没有进程 ${handle}`)
    return program
  }
  return definePluginApi({
    'backends.catalog': {
      args: z.tuple([z.string(), report<BackendCatalog>()]),
      run: ({ id }, [backend, catalog]) => {
        declared(id, backend)
        s.backends.catalog(backend, catalog)
      },
    },
    'backends.library': {
      args: z.tuple([z.string(), report<LibraryState>()]),
      run: ({ id }, [backend, state]) => {
        declared(id, backend)
        s.backends.library(backend, state)
      },
    },
    // Any name: the kernel answers one it does not have with an error. A component is a program, or the libraries one
    // loads, that the plugin is about to run.
    'components.need': {
      capability: ({ capabilities }) => (capabilities.process ? undefined : 'process'),
      args: z.tuple([z.string()]),
      run: (_, [id]) => s.components.need(id as ComponentId),
    },
    'document.execute': {
      capability: ({ capabilities }) => (capabilities.project?.access === 'write' ? undefined : 'project.access: write'),
      args: z.tuple([z.string().min(1), z.unknown()]),
      run: ({ actor }, [command, args]) => {
        // The actor is the facade's, never the process's word, so the history names the plugin for what it changes.
        const outcome = s.execute({ command, args, actor })
        if (outcome.ok) return outcome.result
        throw new PluginApiError(OUTCOME_CODE[outcome.code] ?? 'refused', outcome.message)
      },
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
      run: ({ id }, [download, { file, into, ...request }]) => {
        const root = into === 'models' ? s.library.dir : join(s.dataDir, 'plugins', id)
        return s.queue.add(id, { ...request, file: within(root, file) }, download)
      },
    },
    'edit.engine': {
      args: z.tuple([z.string(), z.string().min(1), taskSchema]),
      run: ({ id }, [run, task, request]) => {
        running(id, run)
        return s.steps.engine(id, run, task, request)
      },
    },
    'edit.redraw': {
      args: z.tuple([z.string(), redrawSchema]),
      run: ({ id }, [run, request]) => {
        running(id, run)
        return s.steps.redraw(id, run, request)
      },
    },
    'gpu.devices': { args: z.tuple([]), run: () => s.gpu.devices() },
    'process.dispose': { args: z.tuple([handleSchema]), run: ({ id }, [handle]) => s.processes.dispose(id, handle) },
    'process.ready': { args: z.tuple([handleSchema]), run: ({ id }, [handle]) => supervised(id, handle).ready() },
    // The run's own lines go back to the process that asked, which hears them while it waits for the answer.
    'process.run': {
      capability: needsProcess,
      args: z.tuple([handleSchema, runSpecSchema]),
      run: (caller, [handle, spec]) =>
        s.processes.run(ownerOf(caller), handle, spec, (stream, line) => s.tell(caller.id, 'process.line', { handle, stream, line })),
    },
    'process.stop': { args: z.tuple([handleSchema]), run: ({ id }, [handle]) => s.processes.stop(id, handle) },
    'process.supervise': {
      capability: needsProcess,
      args: z.tuple([handleSchema, processSpecSchema]),
      run: (caller, [handle, spec]) => {
        if (s.processes.get(caller.id, handle)) throw new PluginApiError('invalid', `进程 ${handle} 已经存在`)
        const program = s.processes.supervise(ownerOf(caller), handle, spec)
        program.onLine((stream, line) => s.tell(caller.id, 'process.line', { handle, stream, line }))
        program.onState((state, ended) => s.tell(caller.id, 'process.state', { handle, state, ...(ended ? { ended: ended.message } : {}) }))
      },
    },
    'process.write': {
      args: z.tuple([handleSchema, z.string()]),
      run: ({ id }, [handle, line]) => supervised(id, handle).write(line),
    },
    'models.classify': { args: z.tuple([ruleSchema]), run: (_, [rule]) => s.library.classify(rule) },
    // Listing a file makes the library, and every backend that reads it, read the file.
    'models.register': {
      capability: ({ id, dir, capabilities }, [{ path }]) =>
        inside(dir, path) || inside(join(s.dataDir, 'plugins', id), path) || capabilities.fs?.read.includes('models')
          ? undefined
          : 'fs.read: models',
      args: z.tuple([registeredSchema]),
      run: async (_, [{ card, ...told }]) => {
        await s.library.register({ ...told, ...(card ? { card } : {}) })
      },
    },
  })
}
