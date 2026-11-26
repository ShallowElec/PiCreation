/**
 * The tools plugins offer agents (`contributes.agentTools`), in the one registry while their plugin's process runs, so
 * the dispatcher holds them to their effect exactly as it does the app's own. A call goes to the plugin's process, and
 * the commands the plugin runs during it go in as the caller, in the caller's turn: undoing the turn takes them back
 * with the rest, and a delete passes the bus only with the grant the dispatcher's approval gives the caller.
 */
import { randomUUID } from 'node:crypto'
import type { Effect, Outcome } from '@picreation/core'
import { z } from 'zod'
import { NoTarget, type InvokeOptions } from '../pluginHost'
import type { Contribution } from '../shared/api'
import { KernelError } from '../shared/rpc'
import type { JsonSchema, ToolContext, ToolDef, ToolRegistry, ToolResult } from './registry'

export interface PluginToolsOptions {
  registry: ToolRegistry
  /** The agent tools the plugins turned on declare. */
  declared(): Contribution<'agentTools'>[]
  /** Whether a plugin's process is up and activated, so its tools can be called. */
  running(plugin: string): boolean
  invoke(plugin: string, target: string, method: string, args: unknown[], options: InvokeOptions): Promise<unknown>
  /** Hears of a declared tool left out of the registry, and why. */
  warn(message: string): void
}

interface Call {
  plugin: string
  effect: Effect
  ctx: ToolContext
}

/** What a plugin's handler answers, as its process sent it: unchecked until here. */
const RESULT = z.strictObject({ text: z.string(), isError: z.boolean().optional() })

const SCHEMA = ['items', 'additionalProperties', 'not', 'contains', 'if', 'then', 'else'] as const
const SCHEMAS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'] as const
const BY_NAME = ['properties', 'patternProperties', '$defs', 'definitions'] as const

/**
 * `schema` with every object that does not say what other fields it takes closed to them, as the app's own tools are:
 * strict tool use asks for it, and a field the model made up is refused rather than passed to the plugin.
 */
function closed(schema: JsonSchema | boolean): JsonSchema | boolean {
  if (typeof schema === 'boolean') return schema
  const out: JsonSchema = { ...schema }
  const at = out as Record<string, unknown>
  for (const key of SCHEMA) if (typeof at[key] === 'object' && at[key] !== null) at[key] = closed(at[key] as JsonSchema)
  for (const key of SCHEMAS) if (Array.isArray(at[key])) at[key] = (at[key] as JsonSchema[]).map(closed)
  for (const key of BY_NAME)
    if (typeof at[key] === 'object' && at[key] !== null)
      at[key] = Object.fromEntries(Object.entries(at[key] as Record<string, JsonSchema>).map(([name, sub]) => [name, closed(sub)]))
  if ((out.type === 'object' || out.properties !== undefined) && out.additionalProperties === undefined) out.additionalProperties = false
  return out
}

export class PluginTools {
  readonly #o: PluginToolsOptions
  /** The names of the plugin tools in the registry now. */
  #registered: string[] = []
  /** The calls under way, by the id their plugin's process names them by. */
  readonly #calls = new Map<string, Call>()

  constructor(options: PluginToolsOptions) {
    this.#o = options
  }

  /**
   * Puts the tools of the plugins whose processes run in the registry, and takes out the rest: after a plugin was
   * turned on or off, or its process started, crashed or stopped.
   */
  sync(): void {
    const { registry, declared, running, warn } = this.#o
    for (const name of this.#registered) registry.unregister(name)
    this.#registered = []
    for (const entry of declared()) {
      if (!running(entry.plugin)) continue
      try {
        const def = this.#toolOf(entry)
        registry.register(def)
        this.#registered.push(def.name)
      } catch (error) {
        // One plugin's tool that cannot be offered leaves the others offered.
        warn(`left out agent tool ${entry.id} of plugin ${entry.plugin}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /**
   * Runs a command plugin `plugin` sends during its call `call`, as that call's caller in its turn; undefined when the
   * call is over, was stopped, or is not the plugin's.
   */
  execute(plugin: string, call: string, command: string, args: unknown): Outcome | undefined {
    const running = this.#calls.get(call)
    if (running?.plugin !== plugin || running.ctx.signal.aborted) return undefined
    const { ctx, effect } = running
    // The dispatcher runs a destructive tool only once it was approved; no other kind of tool gets a grant.
    const grant = effect === 'destructive' && ctx.session.effectOf(command) === 'destructive' ? { grant: ctx.grant(command) } : {}
    return ctx.session.bus.execute({ command, args, actor: ctx.actor, ...(ctx.turn === undefined ? {} : { turn: ctx.turn }), ...grant })
  }

  #toolOf(entry: Contribution<'agentTools'>): ToolDef {
    const { plugin, id, data } = entry
    // A plugin id is `publisher.name`; the name part keeps the tool's name short and says whose it is.
    const name = `${plugin.slice(plugin.indexOf('.') + 1).replaceAll('-', '_')}_${id}`
    return {
      name,
      title: data.title,
      description: data.description,
      effect: data.effect,
      input: z.fromJSONSchema(closed(data.input as JsonSchema)),
      source: `plugin:${plugin}`,
      run: (args, ctx) => this.#run(entry, name, args, ctx),
    }
  }

  async #run({ plugin, id, data }: Contribution<'agentTools'>, name: string, args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const call = randomUUID()
    this.#calls.set(call, { plugin, effect: data.effect, ctx })
    let answer: unknown
    try {
      answer = await this.#o.invoke(plugin, `agentTool:${id}`, 'run', [args, call], {
        signal: ctx.signal,
        progress: (kind, value) => {
          if (kind === 'progress' && typeof value === 'string') ctx.progress(value)
        },
      })
    } catch (error) {
      if (ctx.signal.aborted) throw error
      if (error instanceof NoTarget)
        throw new KernelError('unavailable', `${name} has no code in its plugin, so it cannot run. Do without it.`)
      if (!this.#o.running(plugin))
        throw new KernelError(
          'unavailable',
          `The plugin that provides ${name} stopped during the call, and its tools are gone until it runs again. What it changed before it stopped stays; look at the canvas again before going on.`,
        )
      return { text: `${name} failed: ${error instanceof Error ? error.message : String(error)}`, isError: true }
    } finally {
      this.#calls.delete(call)
    }
    const result = RESULT.safeParse(answer)
    if (!result.success) throw new Error(`plugin ${plugin} answered ${name} with no { text } result`)
    const { text, isError } = result.data
    return { text, ...(isError ? { isError } : {}) }
  }
}
