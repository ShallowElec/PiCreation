/** Calls already authorized by the dispatcher go through the same routes, scopes and argument checks as a page. */
import type { Json } from '@picreation/plugin-api'
import { requireScope } from '../auth'
import type { GatewayLink } from '../gatewayLink'
import { connectionPrice } from '../machines/machine'
import type { Machines } from '../machines/machines'
import type { ServerAdmin } from '../serverAdmin'
import { ADMIN_CALLS } from '../shared/admin'
import { CALLS } from '../shared/api'
import { ROLES, type Principal } from '../shared/auth'
import { workerCalls } from '../shared/calls/worker'
import { GATEWAY_CALLS, type GatewayCall } from '../shared/gateway'
import { KernelError, parseArgs, type CallContext, type CallTable } from '../shared/rpc'
import { needsPersonalForm } from '../shared/view'
import { personOnly } from './actionIndex'
import type { Invoke } from './general'
import { startWork } from './longWork'
import { publicResult } from './readApp'
import { isReadPlumbing } from './readPlumbing'
import type { ToolContext } from './registry'

type Dispatch = (name: string, args: unknown, ctx: CallContext) => Promise<unknown>

interface Options {
  answerPage: Dispatch
  admin: Dispatch
  machines: Pick<Machines, 'machine'>
  gateway?: Pick<GatewayLink, 'ask'> | null | undefined
  serverAdmin?: Pick<ServerAdmin, 'forwarded'> | null | undefined
  hint: Invoke
}

const calls: Readonly<Record<string, CallTable>> = { call: CALLS, admin: ADMIN_CALLS, gateway: GATEWAY_CALLS, worker: workerCalls }
const unavailable = () => new KernelError('unavailable', 'Open a project on the server and try this action there.')
const forbidden = () => new KernelError('forbidden', 'This action needs the person who owns the connection.')

/** Never give the call the shell's authority, a worker request or the token used to reach the gateway. */
function asAgent({ agentTicket: _ticket, shell: _shell, ...holder }: Principal, ctx: ToolContext): CallContext {
  const { actor, turn, turnLabel, client, grant, spend } = ctx
  return {
    principal: {
      ...holder,
      kind: 'agent',
      acting: { actor, ...(turn === undefined ? {} : { turn }), ...(turnLabel === undefined ? {} : { turnLabel }) },
    },
    ...(client === undefined ? {} : { client }),
    ...(!ctx.local || holder.account !== undefined ? { remote: true } : {}),
    agent: { actor, grant, spend },
  }
}

function transferOf(id: string, args: unknown, ctx: ToolContext) {
  if (id === 'machineDownload' || id === 'machineUpload') {
    const [machine, model] = parseArgs(CALLS[id], args)
    return { machine, model }
  }
  if (id === 'applyFix') {
    const [node, index] = parseArgs(CALLS.applyFix, args)
    const action = ctx.session.runs.fix(node, index)?.fix.action
    if (action?.kind === 'machineDownload') return action
  }
  return undefined
}

export function actionRoutes({ answerPage, admin, gateway, serverAdmin, hint, machines }: Options): Invoke {
  return async (entry, args, ctx) => {
    const { id, source } = entry
    const table = calls[source]
    const def = table && Object.hasOwn(table, id) ? table[id] : undefined
    if (!def || ('plumbing' in def.said ? !isReadPlumbing(source, id) : 'of' in def.said))
      throw new KernelError('invalid', 'Not an action. Use find_action to look up its public entry.')
    const { principal } = ctx
    if (!principal || Object.hasOwn(personOnly, id)) throw forbidden()
    requireScope(principal, def.scope)
    ctx.signal.throwIfAborted()
    const call = asAgent(principal, ctx)
    if (source === 'gateway') {
      if (!gateway || !principal.account) throw unavailable()
      const { agentTicket: ticket, device } = principal
      if (!ticket) throw forbidden()
      const given = parseArgs(def, args) as Json[]
      const answer = await gateway.ask('agentAction', {
        ticket,
        ...(device && { device: device.id }),
        name: id as GatewayCall,
        args: given,
      })
      return needsPersonalForm(id) ? hint(entry, given, ctx) : answer
    }
    if (source === 'worker') {
      if (!gateway || !serverAdmin) throw unavailable()
      requireScope(principal, 'admin')
      parseArgs(def, args)
      return hint(entry, args, ctx)
    }
    if (source === 'admin') {
      if (id === 'tokens.create') {
        const [request, installed] = parseArgs(ADMIN_CALLS['tokens.create'], args)
        if (installed !== undefined || request.scopes.some((scope) => !principal.scopes.includes(scope))) throw forbidden()
        if (request.kind !== 'agent') throw new KernelError('invalid', 'The desktop form creates agent tokens only.')
        return hint(entry, [request], ctx)
      }
      // A server's project kernel is not a desktop. Its own tokens, listeners and files are never the caller's.
      if (gateway || principal.account !== undefined || !ctx.local) return hint(entry, args, ctx)
      if (id === 'tokens.raise') for (const scope of ROLES.owner) requireScope(principal, scope)
      return admin(id, args, call)
    }
    // A prompt speaks for the person, including clearing their previous refusals. An agent may only prepare one.
    if (id === 'agentPrompt') return hint(entry, args, ctx)
    if (
      serverAdmin &&
      (serverAdmin.forwarded(id, args, call) ||
        (principal.scopes.includes('admin') && (id === 'downloadModel' || id === 'reproduceExample')))
    )
      return hint(entry, id === 'saveCredential' ? [] : args, ctx)
    if (id === 'filmHasSound' && Array.isArray(args) && args[1]) throw forbidden()
    const transfer = transferOf(id, args, ctx)
    if (id === 'machineInstall' || transfer) {
      // Reserve the connection before returning a handle. The MCP request can end while the transfer is still running.
      requireScope(principal, 'admin')
      const install = id === 'machineInstall' ? parseArgs(CALLS.machineInstall, args) : undefined
      const connection = transfer && machines.machine(transfer.machine).connection()
      const price = install?.[1].rate ? connectionPrice(entry.title, install[1].rate, install[1].idleMinutes) : connection?.price
      const start = () =>
        startWork(entry, ctx, async ({ signal }) => {
          const approval =
            transfer && connection
              ? { transfer: { model: transfer.model, connect: connection.connect, signal } }
              : { approvedConnection: signal }
          return publicResult(id, await answerPage(id, install ?? args, { ...call, ...approval }))
        })
      if (!price) return start()
      let job: ReturnType<typeof startWork> | undefined
      await ctx.spend({
        ...price,
        spend: async () => {
          job = start()
          return []
        },
      })
      return job
    }
    const result = await answerPage(id, args, call)
    if (id === 'credentialHint') return result !== null
    if (
      (id === 'undo' || id === 'redo' || id === 'undoTurn' || id === 'undoTask') &&
      result &&
      typeof result === 'object' &&
      'ok' in result &&
      !result.ok
    )
      throw new KernelError('conflict', JSON.stringify(publicResult(id, result)))
    if (id === 'machineOwnerInvite' || id === 'machineServe') {
      const { invite: _invite, ...opened } = result as { invite: string }
      return opened
    }
    return result
  }
}
