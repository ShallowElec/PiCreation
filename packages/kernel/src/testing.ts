/**
 * For plugins' tests: the kernel's services as a plugin's process gets them, run in the test's own process; and for the
 * page's, what the kernel writes of a change and tells of agents' questions.
 * `@picreation/kernel/testing`.
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyDocument } from '@picreation/core'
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
import { type Classified, classifyFile, familyOrder } from './classify'
import { AgentTokens } from './gateway/agentTokens'
import { GpuArbiter, type Lease } from './gpu/arbiter'
import { jsonLines } from './plugin-host/process'
import { Handles } from './tools/handles'
export { appCommands, importManga } from './commands'
export { keepWordsOnUndo } from './shotCommands'
export { triangle } from './fakeMesh'
export { readHeader } from './modelHeader'
export { atMost, changesOf } from './activityChanges'
export { cardState, keepAnswers } from './questions'
export { Views } from './views'
export { pageAction } from './tools/pageActions'
export { backgroundEntry } from './tools/longWork'
export { Downloads } from './downloads'
export { engineService } from './plugin-host/engines'
export { engineProbe, extractEngine } from './plugin-host/engineTransfer'
export { modelOffers } from './plugin-host/offers'
import { Questions } from './questions'
import { processSpecSchema, ProcessSupervisor, runSpecSchema } from './processes'

/** An external caller in an empty project, for page tests that take real hints from the kernel. */
export const pageCaller = (account?: string) => ({
  actor: 'external:one' as const,
  name: 'Codex',
  ...(account !== undefined && { account }),
  signal: new AbortController().signal,
  session: { bus: { document: emptyDocument() } },
  handles: new Handles(),
})

const OWNER = { id: 'test', env: [] }

/** The gateway's own token store for a page test, never a real account's. */
export async function keptAgentTokens(warn: (message: string) => void): Promise<{ tokens: AgentTokens; close(): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-agent-tokens-'))
  const tokens = new AgentTokens(join(dir, 'agent-tokens.json'), warn)
  return {
    tokens,
    async close() {
      await tokens.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/** What agents asked in a project, as its kernel keeps it, in a folder that is gone once `close` is called. */
export async function askedQuestions(warn: (message: string) => void): Promise<{ questions: Questions; close(): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-questions-'))
  return { questions: await Questions.open(join(dir, 'questions.json'), warn), close: () => rm(dir, { recursive: true, force: true }) }
}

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

const u32 = (n: number) => Buffer.from(new Uint32Array([n]).buffer)
const u64 = (n: number) => Buffer.from(new BigUint64Array([BigInt(n)]).buffer)
const text = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)])
const padded = (bytes: Buffer, to: number) => Buffer.concat([bytes, Buffer.alloc(-bytes.length & (to - 1))])

/**
 * A GGUF file, version 3, as its converters write one, with `values` as texts or arrays of int32, and `tensors` of these
 * shapes, outermost first, as PyTorch has them; ggml lists them the other way round. With `filled` each weight is a byte
 * of the file; without, the tensors are of a type whose size the app does not know, so one of gigabytes takes none.
 */
export function gguf(values: Record<string, string | number[]>, tensors: Record<string, number[]> = {}, filled = false): Buffer {
  const parts = [Buffer.from('GGUF'), u32(3), u64(Object.keys(tensors).length), u64(Object.keys(values).length)]
  for (const [key, value] of Object.entries(values)) {
    parts.push(text(key))
    if (typeof value === 'string') parts.push(u32(8), text(value))
    else parts.push(u32(9), u32(5), u64(value.length), Buffer.from(new Int32Array(value).buffer))
  }
  let data = Buffer.alloc(0)
  for (const [name, shape] of Object.entries(tensors)) {
    data = padded(data, 32)
    parts.push(text(name), u32(shape.length), ...[...shape].reverse().map(u64), u32(filled ? 24 : 16), u64(data.length))
    if (filled) data = Buffer.concat([data, Buffer.alloc(shape.reduce((a, b) => a * b, 1))])
  }
  return Buffer.concat([padded(Buffer.concat(parts), 32), data])
}

/** A safetensors file of tensors of these shapes: with `filled` of a byte a weight, else its data takes no bytes. */
export function safetensors(tensors: Record<string, number[]>, filled = false): Buffer {
  let end = 0
  const entries = Object.entries(tensors).map(([name, shape]) => {
    const start = end
    if (filled) end += shape.reduce((a, b) => a * b, 1)
    return [name, { dtype: 'U8', shape, data_offsets: [start, end] }]
  })
  const json = Buffer.from(JSON.stringify(Object.fromEntries(entries)))
  return Buffer.concat([u64(json.length), json, Buffer.alloc(end)])
}

/** A whole safetensors file of no tensors, with `words` after its header to tell it from another by. */
export const weights = (words: string): string => `\u0002${'\0'.repeat(7)}{}${words}`

/**
 * What the model library makes of the model file at `path` with a plugin's classifier `rules` and the model `families`
 * contributed, in the order given; null when it lists no such file. A file it does not open is named by no tool folder.
 */
export function classifyModel(path: string, rules: ClassifierRule[], families: ModelFamily[] = []): Promise<Classified | null> {
  return classifyFile(path, rules, familyOrder(families), new Map())
}
