/**
 * The tools plugins offer agents (`contributes.agentTools`), in the one registry while their plugin's process runs, so
 * the dispatcher holds them to their effect exactly as it does the app's own. A call goes to the plugin's process, and
 * the commands the plugin runs during it go in as the caller, in the caller's turn: undoing the turn takes them back
 * with the rest. They are held to the effect the tool declares, which is all the dispatcher let through and only the
 * plugin's word in JSON: a read tool writes nothing, and a delete passes only in an approved destructive tool, for the
 * pictures its arguments name, with the grant that approval gives the caller. What the plugin spends during a call
 * (`context.spend`) goes through the budget gate as the caller's, which only a `run` tool may do.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { Change, Effect, Outcome } from '@picreation/core'
import { z } from 'zod'
import { INVOKE_TIMEOUT_MS, NoTarget, type InvokeOptions } from '../pluginHost'
import type { Contribution } from '../shared/api'
import { KernelError } from '../shared/rpc'
import { handleOf } from './edit'
import { overwrites, type Overwrites } from './fresh'
import { markedIds } from './handles'
import { pluginDownloads } from './longWork'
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
  /** The pictures the call's arguments name: all an approved destructive tool may delete. */
  targets: string[]
  /** Runs something as part of the call, which a message from the plugin's process is not by itself (`callUnderWay`). */
  within: ReturnType<typeof AsyncLocalStorage.snapshot>
  /** Its writes that would have gone over what someone changed, of which its agent hears as the call ends. */
  refused: Overwrites[]
  /** It changed no more once the person set a mode that asks first. */
  barred?: true
}

/** A tool in the registry, with the declaration it was built from. */
interface Offered {
  entry: Contribution<'agentTools'>
  def: ToolDef
}

/** How far each effect reaches into the document; a tool runs no command that reaches further than it declares. */
const REACH: Record<Effect, number> = { read: 0, edit: 1, run: 1, destructive: 2 }

const BARRED =
  'The person set a mode that asks before this while the call was going on, so it changed nothing more. See what it did change, then make the call again for the rest: they are asked then.'

/** What a plugin's handler answers, as its process sent it: unchecked until here. */
const RESULT = z.strictObject({ text: z.string(), isError: z.boolean().optional() })

const SCHEMA = ['items', 'additionalProperties', 'not', 'contains', 'if', 'then', 'else'] as const
const SCHEMAS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'] as const
const BY_NAME = ['properties', 'patternProperties', '$defs', 'definitions'] as const

/**
 * `schema` with every object that does not say what other fields it takes closed to them, as the app's own tools are:
 * strict tool use asks for it, and a field the model made up is refused rather than passed to the plugin. A password is
 * marked `writeOnly`, which 活动 keeps it out by, as zod forgets a `format` it does not check.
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
  if (out.format === 'password') out.writeOnly = true
  return out
}

/** The tool's name: a plugin id is `publisher.name`, and the name part keeps it short and says whose it is. */
const nameOf = ({ plugin, id }: { plugin: string; id: string }) => `${plugin.slice(plugin.indexOf('.') + 1).replaceAll('-', '_')}_${id}`

/** The pictures a `node.delete` takes, when its arguments have that shape; the bus checks the rest. */
function deleted(command: string, args: unknown): string[] | undefined {
  if (command !== 'node.delete' || typeof args !== 'object' || args === null || !('ids' in args)) return undefined
  const { ids } = args
  return Array.isArray(ids) && ids.every((id) => typeof id === 'string') ? ids : undefined
}

export class PluginTools {
  readonly #o: PluginToolsOptions
  /** The plugin tools in the registry now, by name. */
  readonly #offered = new Map<string, Offered>()
  /** The calls under way, by the id their plugin's process names them by. */
  readonly #calls = new Map<string, Call>()

  constructor(options: PluginToolsOptions) {
    this.#o = options
  }

  /**
   * Puts the tools of the plugins whose processes run in the registry, and takes out the rest: after a plugin was
   * turned on or off, or its process started, crashed or stopped. A tool still declared as it was stays registered as
   * it was, so a call of it under way while another plugin changes still finds it when it ends.
   */
  sync(): void {
    const { registry, declared, running, warn } = this.#o
    const wanted = declared().filter((entry) => running(entry.plugin))
    const kept = new Set(wanted.filter((entry) => this.#holds(entry)).map(nameOf))
    for (const name of this.#offered.keys()) {
      if (kept.has(name)) continue
      registry.unregister(name)
      this.#offered.delete(name)
    }
    for (const entry of wanted) {
      if (this.#holds(entry)) continue
      try {
        const def = this.#toolOf(entry)
        registry.register(def)
        this.#offered.set(def.name, { entry, def })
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
    const { ctx, effect, targets, within } = running
    const { session } = ctx
    const denied = (message: string): Outcome => ({ ok: false, code: 'denied', message, rev: session.bus.rev })
    // A command the session does not know goes on to the bus, which refuses it by name.
    const reach = session.effectOf(command)
    if (reach !== undefined && REACH[reach] > REACH[effect])
      return denied(`${command} ${reach === 'destructive' ? 'deletes from' : 'edits'} the project, which a ${effect} tool may not do`)
    // Of a command the bus does not know, it says so itself.
    if (reach !== undefined && reach !== 'read' && !ctx.stands()) {
      running.barred = true
      return denied(BARRED)
    }
    let grant = {}
    if (reach === 'destructive') {
      // The yes the dispatcher got, from the person or the plan, was to the pictures the call names; the grant goes no further.
      const ids = deleted(command, args)
      if (ids === undefined || !ids.every((id) => targets.includes(id)))
        return denied(`${command} may delete only pictures the tool's arguments name`)
      grant = { grant: ctx.grant(command) }
    }
    let own: readonly Change[] = []
    let over: Overwrites | undefined
    const invocation = {
      command,
      args,
      // The caller's word on a card it has read stands for what it read, whatever the plugin has seen since.
      unseen: (changes: readonly Change[]) => {
        own = changes
        over = overwrites(session.bus, ctx.actor, ctx.handles, changes, (id) => handleOf(ctx, id))
        return over ? `${over.error.message}: ${over.error.detail}` : null
      },
      actor: ctx.actor,
      ...(ctx.turn === undefined ? {} : { turn: ctx.turn }),
      // The turn's step keeps the first write's label, which may be the plugin's.
      ...(ctx.turnLabel === undefined ? {} : { turnLabel: ctx.turnLabel }),
      ...session.stepAccount(ctx.account),
      ...grant,
    }
    const outcome = within(() => session.bus.execute(invocation))
    if (outcome.ok) ctx.handles.wrote(own, outcome.rev)
    // The plugin heard it and the agent did not, so it is refused as often as the plugin tries, until the call is over.
    else if (over) running.refused.push(over)
    return outcome
  }

  /** Whether `entry` is in the registry as it is declared now. */
  #holds(entry: Contribution<'agentTools'>): boolean {
    const held = this.#offered.get(nameOf(entry))?.entry
    return held?.plugin === entry.plugin && held.id === entry.id && JSON.stringify(held.data) === JSON.stringify(entry.data)
  }

  #toolOf(entry: Contribution<'agentTools'>): ToolDef {
    const { plugin, data } = entry
    const def: ToolDef = {
      name: nameOf(entry),
      title: data.title,
      description: data.description,
      effect: data.effect,
      input: z.fromJSONSchema(closed(data.input as JsonSchema)),
      source: `plugin:${plugin}`,
      // The dispatcher calls it with the handles resolved, so the picture fields hold ids.
      targets: (args) => markedIds(this.#o.registry.marked(def), args, 'p'),
      run: (args, ctx) => this.#run(entry, def, args, ctx),
    }
    return def
  }

  async #run({ plugin, id, data }: Contribution<'agentTools'>, def: ToolDef, args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const { name } = def
    const call = randomUUID()
    const within = AsyncLocalStorage.snapshot()
    const refused: Overwrites[] = []
    const going: Call = { within, plugin, effect: data.effect, ctx, targets: def.targets?.(args, ctx) ?? [], refused }
    this.#calls.set(call, going)
    let answer: unknown
    let download: string | undefined
    try {
      const { result, handle } = await pluginDownloads(ctx, data.title, () =>
        this.#o.invoke(plugin, `agentTool:${id}`, 'run', [args, call], {
          timeoutMs: INVOKE_TIMEOUT_MS,
          signal: ctx.signal,
          progress: (kind, value) => {
            if (kind === 'progress' && typeof value === 'string') ctx.progress(value)
          },
          // What the plugin spends during the call is the caller's, weighed against what its turn may spend.
          spend: async (spend) => within(() => ctx.spend(spend)),
          ...(ctx.account === undefined ? {} : { account: ctx.account }),
        }),
      )
      answer = result
      download = handle
    } catch (error) {
      if (ctx.signal.aborted) throw error
      if (error instanceof NoTarget)
        throw new KernelError('unavailable', `${name} has no code in its plugin, so it cannot run. Do without it.`)
      if (!this.#o.running(plugin))
        throw new KernelError(
          'unavailable',
          `The plugin that provides ${name} stopped during the call, and its tools are gone until it runs again. What it changed before it stopped stays; look at the canvas again before going on.`,
        )
      throw error
    } finally {
      this.#calls.delete(call)
    }
    const result = RESULT.safeParse(answer)
    if (!result.success) throw new Error(`plugin ${plugin} answered ${name} with no { text } result`)
    const { text, isError } = result.data
    for (const { tell } of refused) tell()
    const told = [...new Set(refused.map(({ error }) => error.detail)), ...(going.barred ? [BARRED] : [])]
    if (download) told.push(`Download ${download}. Call wait_for_run for its result.`)
    return { text: [text, ...told].join('\n'), ...(isError ? { isError } : {}) }
  }
}
