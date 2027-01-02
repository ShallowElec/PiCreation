import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { AgentService } from '../agentService'
import { accountOf, actorOf, EFFECT_SCOPE, namedAccount, originOf, OWNER, requireScope } from '../auth'
import { sourceRefusal, withKeptSources } from '../keptSources'
import { learningEvidence } from '../learningEvidence'
import type { KernelParts } from '../parts'
import { othersPictures } from '../othersPictures'
import { EVENTS, type Channel, type Session } from '../shared/api'
import type { documentCalls } from '../shared/calls/document'
import { because } from '../shared/reason'
import { KernelError, type CallContext, type Handlers } from '../shared/rpc'
import { told } from '../told'
import { undoAsking, undoTask, type UndoParts } from '../undo'
import { DEFAULT_NET } from '../shared/prefs'

/** `takeNotice` hands over, once, what the user should hear about when a page first loads. */
export function documentRoutes(
  parts: Pick<
    KernelParts,
    | 'current'
    | 'projects'
    | 'backends'
    | 'plugins'
    | 'contributions'
    | 'components'
    | 'envs'
    | 'library'
    | 'asks'
    | 'live'
    | 'logs'
    | 'workspace'
    | 'version'
    | 'principals'
    | 'spend'
    | 'persons'
    | 'personal'
    | 'accountNeeded'
    | 'machines'
    | 'settings'
    | 'preferences'
    | 'gpuMonitor'
    | 'updates'
    | 'downloads'
    | 'serverName'
    | 'keptSource'
  >,
  takeNotice: () => Pick<Session, 'notice' | 'lostTasks'>,
  agent: Pick<AgentService, 'observeLearning'>,
): Handlers<typeof documentCalls> {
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
    accountNeeded,
  } = parts
  // The question goes to the person undoing, whose page it is: a server's kernel asks no one for no one in particular.
  const undoing = ({ principal, agent }: CallContext): UndoParts => ({
    bus: () => current().bus,
    ask: (request) => asks.ask({ ...request, account: accountOf(principal) }),
    session: current,
    ...current().stepAccount(accountOf(principal)),
    ...(agent && { grant: () => agent.grant('undo') }),
  })
  return {
    async session(ctx): Promise<Session> {
      const s = current()
      const { id, name, kind, scopes, account: own, root } = ctx.principal ?? principals.owner
      const account = accountOf(ctx.principal)
      // What a channel carries is left out of the session for whoever may not hear that channel, as the stream leaves it
      // out, and a person channel's part is the caller's own, as their stream has it.
      const hears = (channel: Channel) => scopes.includes(EVENTS[channel].scope)
      const hearer = { principal: ctx.principal, client: ctx.client, remote: !!ctx.remote }
      const server = parts.machines.server()
      return {
        // The project's folder is a path on the kernel's machine, so only whoever may edit the project is told it.
        project: {
          name: s.project.name,
          dir: scopes.includes('edit') ? await parts.projects.shownDir(s.project.dir) : '',
          ...(ctx.principal?.projectOwner === undefined ? {} : { owner: ctx.principal.projectOwner }),
        },
        documentId: s.documentId,
        document: s.bus.document,
        rev: s.bus.rev,
        history: s.history(actorOf(ctx.principal), account),
        saved: s.saved,
        backend: personal('backend', backends.info(OWNER, true), hearer),
        runs: s.runs.states(),
        openRequests: s.openRequests(account),
        llmSpent: personal('llmSpent', parts.spend.outsideRuns(OWNER, s), hearer),
        spent: personal('spent', parts.spend.spent(OWNER, s), hearer),
        agents: personal('agents', parts.live.list(), hearer),
        filmJob: s.films.job,
        settings: parts.settings(account),
        preferences: parts.preferences(account),
        plugins: hears('plugins') ? personal('plugins', plugins.info(), hearer) : { plugins: [], problems: [], allowsUnlisted: false },
        contributions: contributions.state(),
        components: hears('components') ? components.list() : [],
        envs: envs?.list() ?? [],
        gpu: (hears('gpu') ? parts.gpuMonitor?.state() : undefined) ?? { devices: [], holders: [], others: [], pressure: 'ok' },
        models: { ...library.state(), updates: parts.updates.current() },
        downloads: hears('downloads') ? parts.downloads() : { downloads: [], net: DEFAULT_NET, upstreams: [] },
        asks: hears('asks') ? personal('asks', asks.pending(), hearer) : [],
        questions: hears('questions') ? personal('questions', s.questions?.pending() ?? [], hearer) : [],
        unseenLogs: hears('log') ? logs.unseen : 0,
        app: { name: 'PiCreation', version, projects: scopes.includes('own') ? workspace.projectsOf(persons.get(account), root) : '' },
        ...(ctx.agent ? {} : takeNotice()),
        principal: { id, name, kind, scopes, ...(own === undefined ? {} : { account: own }), ...(root === undefined ? {} : { root }) },
        ...(parts.serverName === undefined
          ? {}
          : { server: { name: parts.serverName, role: scopes.includes('admin') ? 'owner' : 'member' } }),
        ...(server && hears('server') ? { serverState: personal('server', server, hearer) } : {}),
      }
    },
    async execute(request, ctx) {
      // A command that is not there needs `edit`, so a token that may not edit learns nothing of which ones are.
      requireScope(ctx.principal, EFFECT_SCOPE[current().effectOf(request.command) ?? 'edit'])
      const s = current()
      const account = accountOf(ctx.principal)
      // A file cleaned into the trash is still the project's: `assetPath` moves it back, as a paste or an undo does.
      const holds = (asset: string) => {
        const path = s.project.assetPath(asset)
        return path !== null && existsSync(path)
      }
      const refused = sourceRefusal(request, s.bus.document, holds)
      if (refused !== undefined) throw new KernelError('invalid', refused)
      const theirs = accountNeeded ? othersPictures(s.bus.document, request, account) : []
      if (theirs.length > 0) {
        // The person who made a picture cannot undo its deletion by someone else (undo is by person), so the deleter
        // is asked at their own page first; their own undo still brings it back.
        const names = [...new Set(theirs.map((p) => p.by))]
        const answer = await asks.ask({
          title: `这是 ${names.join('、')} 做的图，删除后${names.length > 1 ? '他们' : '他'}不能撤销`,
          details: theirs.map((p) => ({ type: 'text', text: `「${p.name}」` })),
          accept: '删除',
          decline: '取消',
          danger: true,
          origin: { kind: 'delete', label: '删除' },
          account,
          ...(ctx.client === undefined ? {} : { client: ctx.client }),
        })
        const now = current()
        if (answer.action !== 'accept')
          return { ok: false, code: 'declined', message: `deleting others' pictures not agreed (${answer.action})`, rev: now.bus.rev }
        // The person agreed to delete pictures of the project they were shown, not of one opened meanwhile.
        if (now !== s) return { ok: false, code: 'stale', message: 'another project opened while the person was asked', rev: now.bus.rev }
      }
      // A recipe set to a model the person brought in a file of theirs carries that file, as the card made of it does.
      const kept = withKeptSources(request, s.bus.document, (model) => parts.keptSource(model, account))
      const sent = kept instanceof Promise ? await kept : kept
      const now = current()
      if (now !== s) return { ok: false, code: 'stale', message: 'another project opened while its file was taken', rev: now.bus.rev }
      const before = s.bus.document
      const outcome = s.execute(sent, ctx.principal)
      if (!outcome.ok) return outcome
      // Capture both sides before a film write yields to another person's edit.
      const after = s.bus.document
      if (request.command === 'film.save') {
        // A writer may immediately close the project when this returns. The newest write has this edit too.
        const failure = await s.written(s.bus.rev).then(
          () => undefined,
          (error: unknown) => told(because('项目未保存到磁盘', error), accountNeeded, ctx.principal?.scopes.includes('admin')),
        )
        if (failure) return { ok: false, code: 'unsaved', message: failure.message, detail: failure.detail, rev: outcome.rev }
      }
      try {
        const evidence = learningEvidence(ctx, sent, before, after)
        // Once the page has the answer it can close this project, cancelling unfinished notebook writes.
        if (evidence) await agent.observeLearning(s, ctx, evidence)
      } catch {
        // The edit succeeded. A private notebook failure must neither invite a retry nor expose its contents.
        logs.add('kernel', 'warn', 'could not update private suggestions')
      }
      return outcome
    },
    undo: (baseRev, options, ctx) => undoAsking(undoing(ctx), actorOf(ctx.principal), ctx.client, undefined, baseRev, options?.step),
    redo: (baseRev, options, ctx) =>
      current().redo(actorOf(ctx.principal), baseRev, accountOf(ctx.principal), ctx.agent?.grant('redo'), options?.step),
    undoTurn: (turn, ctx) => {
      const { bus } = current()
      if (ctx.principal?.projectOwner && bus.accountsOf(bus.stepsOf(turn)).some((account) => account !== accountOf(ctx.principal)))
        throw new KernelError('forbidden', '只能撤销自己和自己的 Agent 做的修改')
      return undoAsking(undoing(ctx), actorOf(ctx.principal), ctx.client, turn)
    },
    // As for 停止: on a server a person takes back what their own agents did, and the project's owner what anyone's did.
    undoTask: (what, ctx) => {
      const { account, grant } = undoing(ctx)
      return undoTask(
        current(),
        {
          actor: actorOf(ctx.principal),
          ...(account === undefined ? {} : { account }),
          ...(grant && { grant }),
          only: ctx.principal?.projectOwner !== undefined,
        },
        what,
      )
    },
    // A run past the budget asks the page that started it. Agents' tokens never reach these calls (see `http.ts`), so
    // whoever starts one is the person, who spends of their own budget.
    run: (nodes, options, ctx) =>
      spend.run({ ...options, ...originOf(ctx.principal), call: randomUUID(), kind: 'generate', nodes, client: ctx.client }),
    cancel: (node) => current().runs.cancel(node),
    restartEngine: () => plugins.restartSilent(),
    reconnect: (id, ctx) => current().reconnect(accountOf(ctx.principal), id),
    checkRequest: (id, ctx) => current().checkRequest(accountOf(ctx.principal), id),
    dismissRequest: (id, ctx) => current().dismissRequest(accountOf(ctx.principal), id),
    saveRequests: () => current().saveRequests(),
    continueRuns: async (nodes, said, ctx) => {
      await spend.run({ ...said, ...originOf(ctx.principal), kind: 'held', nodes, client: ctx.client })
    },
    runSteps: async (node, until, options, ctx) => {
      await spend.run({
        ...originOf(ctx.principal),
        call: randomUUID(),
        kind: 'steps',
        nodes: [node],
        client: ctx.client,
        ...(until ? { until } : {}),
        ...(options?.free ? { free: true } : {}),
        ...(options?.again ? { again: true } : {}),
        ...(options?.shown ? { shown: { [node]: options.shown } } : {}),
      })
    },
    check: (node, recipe, ctx) => current().check(node, accountOf(ctx.principal), recipe),
    checkNew: (recipe, inputs, of, ctx) => current().checkNew(recipe, inputs, accountOf(ctx.principal), of),
    pipeline: (node, result, ctx) => current().pipeline(node, accountOf(ctx.principal), result),
    engineEdit: (node, ctx) => {
      const s = current()
      return backends.edit(s.runJob(node, accountOf(ctx.principal)), (asset) => s.project.assetPath(asset))
    },
    checkSteps: (node, options, ctx) => current().checkSteps(node, accountOf(ctx.principal), options),
    // Each click selects on a model that may charge for it, so it is a spend of the person's.
    selectObject: (asset, points, place, ctx) =>
      current().selectObject(
        asset,
        points,
        ctx.agent?.spend ?? ((s) => spend.run({ ...s, ...originOf(ctx.principal), client: ctx.client })),
        namedAccount(ctx.principal),
        place,
        originOf(ctx.principal),
      ),
    depthMap: (asset, ctx) => current().depthMap(asset, namedAccount(ctx.principal)),
  }
}
