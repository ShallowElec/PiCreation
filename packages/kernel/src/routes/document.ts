import { EFFECT_SCOPE, requireScope } from '../auth'
import type { KernelParts } from '../parts'
import type { Session } from '../shared/api'
import type { documentCalls } from '../shared/calls/document'
import type { Handlers } from '../shared/rpc'
import { undoAsking, type UndoParts } from '../undo'

/** `takeNotice` hands over, once, what the user should hear about when a page first loads. */
export function documentRoutes(parts: KernelParts, takeNotice: () => string | undefined): Handlers<typeof documentCalls> {
  const { current, backends, plugins, contributions, components, library, queue, asks, logs, workspace, version, principals } = parts
  const undoing: UndoParts = { bus: () => current().bus, ask: (request) => asks.ask(request) }
  return {
    async session(ctx): Promise<Session> {
      const s = current()
      const { name, kind, scopes } = ctx.principal ?? principals.owner
      return {
        project: { name: s.project.name, dir: s.project.dir },
        document: s.bus.document,
        rev: s.bus.rev,
        history: s.history(),
        backend: backends.info(),
        runs: s.runs.states(),
        settings: parts.settings(),
        preferences: parts.preferences(),
        plugins: plugins.info(),
        contributions: contributions.state(),
        components: components.list(),
        models: library.state(),
        downloads: { downloads: queue.list(), net: parts.net() },
        asks: asks.pending(),
        unseenLogs: logs.unseen,
        app: { name: 'PiCreation', version, projects: workspace.projects },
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
    run: (nodes) => current().runs.start(nodes),
    cancel: (node) => current().runs.cancel(node),
    runSteps: (node) => current().runSteps(node),
    check: (node, recipe) => current().check(node, recipe),
    stepsCost: (node) => current().stepsCost(node),
  }
}
