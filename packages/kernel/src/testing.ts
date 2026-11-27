/**
 * For plugins' tests: the kernel's services as a plugin's process gets them, run in the test's own process.
 * `@picreation/kernel/testing`.
 */
import { randomUUID } from 'node:crypto'
import type {
  ClassifierRule,
  GpuDevice,
  JsonLineClient,
  LogLevel,
  ModelFamily,
  PluginServices,
  ProcessService,
  Supervised,
} from '@picreation/plugin-api'
import { APP_MANIFEST } from './appManifest'
import { type Classified, classifyFile, familyOrder } from './classify'
import { GpuArbiter, type Lease } from './gpu/arbiter'
import { jsonLines } from './plugin-host/process'
import { processSpecSchema, ProcessSupervisor, runSpecSchema } from './processes'

const OWNER = { id: 'test', env: [] }

/**
 * `context.process` as the kernel runs it, with the same checks of what it is given, for a plugin that holds every
 * capability, behind no proxy or mirror and with no shared runtimes. `close` stops whatever it still runs.
 */
export function localProcesses(log: (message: string, level: LogLevel) => void): ProcessService & { close(): Promise<void> } {
  const supervisor = new ProcessSupervisor({
    log: (_, level, message) => log(message, level),
    net: { env: async () => ({}) },
    components: {
      need: (id) => Promise.reject(new Error(`测试里没有共享组件 ${id}`)),
    },
    changed: () => {},
  })
  return {
    supervise: (spec) => {
      const handle = randomUUID()
      const program = supervisor.supervise(OWNER, handle, processSpecSchema.parse(spec))
      let client: JsonLineClient | undefined
      const supervised: Supervised = {
        name: program.name,
        state: () => program.state(),
        ready: () => program.ready(),
        write: (line) => program.write(line),
        onLine: (listener) => program.onLine(listener),
        onExit: (listener) => program.onExit(listener),
        stop: () => program.stop(),
        dispose: () => supervisor.dispose(OWNER.id, handle),
        jsonLines: () => (client ??= jsonLines(supervised)),
      }
      return supervised
    },
    run: async ({ signal, onLine, ...spec }) => {
      if (signal?.aborted) throw signal.reason as Error
      const handle = randomUUID()
      const abort = () => void supervisor.stop(OWNER.id, handle)
      signal?.addEventListener('abort', abort, { once: true })
      try {
        const ended = await supervisor.run(OWNER, handle, runSpecSchema.parse(spec), (stream, line) => onLine?.(stream, line))
        if (signal?.aborted) throw signal.reason as Error
        return ended
      } finally {
        signal?.removeEventListener('abort', abort)
      }
    },
    close: () => supervisor.close(),
  }
}

type GpuService = PluginServices['gpu']
type Reclaim = Parameters<GpuService['onReclaim']>[0]

/** `context.gpu` on the kernel's arbiter, and what a test needs to look at it and drive it. */
export interface LocalGpu extends GpuService {
  /** Whether the plugin has its turn on the GPU now. */
  leased(): boolean
  /** What the plugin said it holds last (`holding`); undefined until it says. */
  reported(): number | undefined
  /** Asks the plugin to free its memory, as the user does in settings; rejects when it does not. */
  free(): Promise<void>
  /** Takes a turn for another plugin, which the plugin's acquires wait behind until it is released. */
  occupy(): Promise<Lease>
}

/**
 * `context.gpu` as the kernel serves it, for one plugin on a GPU where nothing is measured, so every turn asks the
 * plugins that used it before to free their memory. A plugin that does not free it fails `free` instead of having its
 * programs stopped, so a test sees why.
 */
export function localGpu(devices: GpuDevice[] = []): LocalGpu {
  const handlers = new Set<Reclaim>()
  let reported: number | undefined
  const arbiter = new GpuArbiter({
    measure: async () => ({ held: new Map() }),
    reclaim: async (plugin, need) => {
      if (plugin !== OWNER.id) return
      if (handlers.size === 0) throw new Error('插件没有登记释放显存的办法')
      await Promise.all([...handlers].map((handler) => handler(need)))
    },
    stop: (plugin) => Promise.reject(new Error(`${plugin} 没有释放显存`)),
    log: () => {},
    changed: () => {},
  })
  return {
    devices: async () => devices,
    // The kernel takes the signal as an AbortSignal, which a test's is.
    acquire: ({ signal, ...options }) => arbiter.acquire(OWNER.id, { ...options, ...(signal ? { signal: signal as AbortSignal } : {}) }),
    onReclaim: (handler) => {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
    holding: (bytes) => {
      reported = bytes
      arbiter.holding(OWNER.id, bytes)
    },
    leased: () => arbiter.holders().some((h) => h.plugin === OWNER.id && h.busy),
    reported: () => reported,
    free: () => arbiter.free(OWNER.id),
    occupy: () => arbiter.acquire('other', { label: 'another runtime' }),
  }
}

/**
 * What the model library makes of the model file at `path` with a plugin's classifier `rules` and the model `families`
 * its manifest contributes, tried after the app's own as the library tries them; null when it lists no such file.
 */
export function classifyModel(path: string, rules: ClassifierRule[], families: ModelFamily[] = []): Promise<Classified | null> {
  return classifyFile(path, rules, familyOrder([...(APP_MANIFEST.contributes?.modelFamilies ?? []), ...families]))
}
