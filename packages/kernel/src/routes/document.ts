import type { Actor } from '@picreation/core'
import { EFFECT_SCOPE, requireScope } from '../auth'
import type { KernelParts } from '../parts'
import type { Allowance } from '../spend'
import { EVENTS, type Channel, type Session } from '../shared/api'
import type { Principal } from '../shared/auth'
import type { documentCalls } from '../shared/calls/document'
import type { Handlers } from '../shared/rpc'
import { undoAsking, type UndoParts } from '../undo'
import { DEFAULT_NET } from '../workspace'

/**
 * Who a run is started for: an agent's token runs as that agent, never as the person, so the gate holds it to an
 * outside agent's rules.
 */
const actorOf = (principal: Principal | undefined): Actor => (principal?.kind === 'agent' ? `external:${principal.id}` : 'user')

/** `takeNotice` hands over, once, what the user should hear about when a page first loads. */
export function documentRoutes(parts: KernelParts, takeNotice: () => string | undefined): Handlers<typeof documentCalls> {
  const { current, backends, plugins, contributions, components, envs, library, queue, asks, logs, workspace, version, principals, spend } =
    parts
  const undoing: UndoParts = { bus: () => current().bus, ask: (request) => asks.ask(request) }
  /**
   * What an agent's token may spend without asking, of which it has spent what the open project's ledger puts down to
   * it; none for a token made without an allowance, and for the person, whom only the budget holds.
   */
  const allowanceOf = (principal: Principal | undefined): Allowance | undefined => {
    const cap = principal?.kind === 'agent' ? principal.limits?.allowance : undefined
    return cap && { cap, used: () => current().ledger.spent(actorOf(principal)) }
  }
  return {
    async session(ctx): Promise<Session> {
      const s = current()
      const { name, kind, scopes } = ctx.principal ?? principals.owner
      // What a channel carries is left out of the session for whoever may not hear that channel, as the stream leaves it out.
      const hears = (channel: Channel) => scopes.includes(EVENTS[channel].scope)
      return {
        // The project's folder is a path on the kernel's machine; `adoptAssets` is the one call short of `manage` that takes it.
        project: { name: s.project.name, dir: scopes.includes('edit') ? s.project.dir : '' },
        document: s.bus.document,
        rev: s.bus.rev,
        history: s.history(),
        backend: backends.info(),
        runs: s.runs.states(),
        llmSpent: s.ledger.llmTotal(),
        settings: parts.settings(),
        preferences: parts.preferences(),
        plugins: hears('plugins') ? plugins.info() : { plugins: [], problems: [] },
        contributions: contributions.state(),
        components: components.list(),
        envs: envs.list(),
        models: { ...library.state(), updates: parts.updates.current() },
        downloads: hears('downloads')
          ? { downloads: queue.list(), net: parts.net(), upstreams: parts.network.status() }
          : { downloads: [], net: DEFAULT_NET, upstreams: [] },
        asks: hears('asks') ? asks.pending(ctx.principal) : [],
        unseenLogs: hears('log') ? logs.unseen : 0,
        app: { name: 'PiCreation', version, projects: scopes.includes('manage') ? workspace.projects : '' },
        notice: takeNotice(),
        principal: { name, kind, scopes },
      }
    },
    execute(request, ctx) {
      // A command that is not there needs `edit`, so a token that may not edit learns nothing of which ones are.
      requireScope(ctx.principal, EFFECT_SCOPE[current().effectOf(request.command) ?? 'edit'])
      return current().execute(request)
    },
    undo: (baseRev, ctx) => undoAsking(undoing, ctx.client, undefined, baseRev),
    redo: (baseRev) => current().bus.redo({ actor: 'user', baseRev }),
    undoTurn: (turn, ctx) => undoAsking(undoing, ctx.client, turn),
    // A run past the budget asks the page that started it.
    run: (nodes, options, ctx) =>
      spend.run({ ...options, actor: actorOf(ctx.principal), kind: 'generate', nodes, client: ctx.client }, allowanceOf(ctx.principal)),
    cancel: (node) => current().runs.cancel(node),
    runSteps: async (node, ctx) => {
      await spend.run({ actor: actorOf(ctx.principal), kind: 'steps', nodes: [node], client: ctx.client }, allowanceOf(ctx.principal))
    },
    check: (node, recipe) => current().check(node, recipe),
    pipeline: (node) => current().pipeline(node),
    stepsCost: (node) => current().stepsCost(node),
  }
}
