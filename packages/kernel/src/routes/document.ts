import { accountOf, actorOf, EFFECT_SCOPE, originOf, requireScope } from '../auth'
import type { KernelParts } from '../parts'
import { EVENTS, type Channel, type Session } from '../shared/api'
import type { documentCalls } from '../shared/calls/document'
import type { Principal } from '../shared/auth'
import type { Handlers } from '../shared/rpc'
import { undoAsking, type UndoParts } from '../undo'
import { DEFAULT_NET } from '../shared/prefs'

/** `takeNotice` hands over, once, what the user should hear about when a page first loads. */
export function documentRoutes(parts: KernelParts, takeNotice: () => string | undefined): Handlers<typeof documentCalls> {
  const {
    current,
    backends,
    plugins,
    contributions,
    components,
    envs,
    library,
    asks,
    logs,
    workspace,
    version,
    principals,
    spend,
    persons,
    personal,
  } = parts
  // The question goes to the person undoing, whose page it is: a server's kernel asks no one for no one in particular.
  const undoing = (principal: Principal | undefined): UndoParts => ({
    bus: () => current().bus,
    ask: (request) => asks.ask({ ...request, account: accountOf(principal) }),
  })
  return {
    async session(ctx): Promise<Session> {
      const s = current()
      const { name, kind, scopes, account: own } = ctx.principal ?? principals.owner
      const account = accountOf(ctx.principal)
      // What a channel carries is left out of the session for whoever may not hear that channel, as the stream leaves it
      // out, and a person channel's part is the caller's own, as their stream has it.
      const hears = (channel: Channel) => scopes.includes(EVENTS[channel].scope)
      const hearer = { principal: ctx.principal, client: ctx.client }
      return {
        // The project's folder is a path on the kernel's machine; `adoptAssets` is the one call short of `own` that takes it.
        project: { name: s.project.name, dir: scopes.includes('edit') ? s.project.dir : '' },
        document: s.bus.document,
        rev: s.bus.rev,
        history: s.history(actorOf(ctx.principal)),
        backend: personal('backend', backends.info(), hearer),
        runs: s.runs.states(),
        llmSpent: personal('llmSpent', s.ledger.outsideRuns(), hearer),
        settings: parts.settings(account),
        preferences: parts.preferences(account),
        plugins: hears('plugins') ? personal('plugins', plugins.info(), hearer) : { plugins: [], problems: [], allowsUnlisted: false },
        contributions: contributions.state(),
        components: hears('components') ? components.list() : [],
        envs: envs.list(),
        gpu: hears('gpu') ? parts.gpuMonitor.state() : { devices: [], holders: [], others: [], pressure: 'ok' },
        models: { ...library.state(), updates: parts.updates.current() },
        downloads: hears('downloads') ? parts.downloads() : { downloads: [], net: DEFAULT_NET, upstreams: [] },
        asks: hears('asks') ? personal('asks', asks.pending(), hearer) : [],
        unseenLogs: hears('log') ? logs.unseen : 0,
        app: { name: 'PiCreation', version, projects: scopes.includes('own') ? (persons.get(account).projects ?? workspace.projects) : '' },
        notice: takeNotice(),
        principal: { name, kind, scopes, ...(own === undefined ? {} : { account: own }) },
      }
    },
    execute(request, ctx) {
      // A command that is not there needs `edit`, so a token that may not edit learns nothing of which ones are.
      requireScope(ctx.principal, EFFECT_SCOPE[current().effectOf(request.command) ?? 'edit'])
      return current().execute(request, actorOf(ctx.principal))
    },
    undo: (baseRev, ctx) => undoAsking(undoing(ctx.principal), actorOf(ctx.principal), ctx.client, undefined, baseRev),
    redo: (baseRev, ctx) => current().redo(actorOf(ctx.principal), baseRev),
    undoTurn: (turn, ctx) => undoAsking(undoing(ctx.principal), actorOf(ctx.principal), ctx.client, turn),
    // A run past the budget asks the page that started it. Agents' tokens never reach these calls (see `http.ts`), so
    // whoever starts one is the person, who spends of their own budget.
    run: (nodes, options, ctx) => spend.run({ ...options, ...originOf(ctx.principal), kind: 'generate', nodes, client: ctx.client }),
    cancel: (node) => current().runs.cancel(node),
    runSteps: async (node, ctx) => {
      await spend.run({ ...originOf(ctx.principal), kind: 'steps', nodes: [node], client: ctx.client })
    },
    check: (node, recipe) => current().check(node, recipe),
    pipeline: (node) => current().pipeline(node),
    checkSteps: (node) => current().checkSteps(node),
    // Each click selects on the model the app picks for the task, which may charge for it, so it is a spend of the person's.
    selectObject: (asset, points, ctx) =>
      current().selectObject(asset, points, (s) => spend.run({ ...s, ...originOf(ctx.principal), client: ctx.client })),
  }
}
