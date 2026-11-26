/**
 * Serves a table of calls: every call checks its caller's scope and its arguments against its schemas before its
 * handler runs, whether it came over HTTP or in-process, so tests get the same checks as pages.
 */
import { requireScope } from '../auth'
import { KernelError, parseArgs, type CallContext, type CallTable, type ClientCalls, type Handlers } from '../shared/rpc'

export interface Bound<T extends CallTable> {
  /** The calls as functions, for callers in the kernel's own process, who are none of the pages. */
  calls: ClientCalls<T>
  /** Answers the call `name` with its arguments as they arrived, for the caller `ctx` names. */
  dispatch(name: string, args: unknown, ctx: CallContext): Promise<unknown>
}

export function bindCalls<T extends CallTable>(table: T, handlers: Handlers<T>): Bound<T> {
  async function dispatch(name: string, args: unknown, ctx: CallContext): Promise<unknown> {
    // Own keys only: a name such as `constructor` is no call.
    const def = Object.hasOwn(table, name) ? table[name] : undefined
    if (!def) throw new KernelError('not-found', `no call ${name}`)
    requireScope(ctx.principal, def.scope)
    const given = parseArgs(def, args)
    // A left-out optional argument is still a place, so `ctx` always comes right after the arguments a call declares.
    const all = Array.from({ length: def.args.def.items.length }, (_, i) => given[i])
    const handler = handlers[name] as (...args: unknown[]) => unknown
    return handler(...all, ctx)
  }
  const calls = Object.fromEntries(Object.keys(table).map((name) => [name, (...args: unknown[]) => dispatch(name, args, {})]))
  return { calls: calls as unknown as ClientCalls<T>, dispatch }
}
