import type { Actor, Broadcast, EdgeRecord, NodeRecord, ProjectDocument } from '@picreation/core'
import type { Channel, Events, OpenRequest, RunKind, RunState, Session, Update } from '@picreation/kernel/shared/api'
import type { AgentState } from '@picreation/kernel/shared/agent'
import { actorOf, type Presence, type Scope } from '@picreation/kernel/shared/auth'
import type { MachinesState } from '@picreation/kernel/shared/calls/machines'
import { readImage, runnableModels } from '@picreation/kernel/shared/image'
import type { AgentAtWork } from '@picreation/kernel/shared/live'
import { api } from '../bridge'
import type { WorkspaceState } from './workspace'

type ProjectState = Pick<Session, 'documentId' | 'project' | 'rev' | 'history' | 'saved'> & {
  doc: ProjectDocument
}

type RuntimeState = Pick<
  Session,
  | 'backend'
  | 'llmSpent'
  | 'spent'
  | 'filmJob'
  | 'settings'
  | 'preferences'
  | 'app'
  | 'plugins'
  | 'contributions'
  | 'components'
  | 'envs'
  | 'gpu'
  | 'models'
  | 'downloads'
  | 'asks'
  | 'questions'
  | 'unseenLogs'
  | 'principal'
  | 'server'
  | 'serverState'
> & {
  runs: ReadonlyMap<string, RunState>
  /** The requests that may have cost money and whose end is not known, or not yet heard of. */
  openRequests: OpenRequest[]
  /** The two as the kernel last told them, without the page's own changes it has not answered yet (`noteSaving`). */
  told: Pick<Session, 'settings' | 'preferences'>
  /** Remote machines are absent from the session until the page asks for them or the kernel tells it. */
  machines: MachinesState | null
  /** Who has a page open on the project, this page's holder too, each once; empty until the kernel has told. */
  clients: Presence[]
  /** Why the project went from under the page, such as its owner trashing it on a server; null while it is open. */
  closed: string | null
  /** The built-in agent's providers, turns and receipts; null until the kernel has told, and for a token that may not edit. */
  agent: AgentState | null
  /** The agents at work in the project, those that wait for an answer first. */
  agents: AgentAtWork[]
}

export type SessionState = ProjectState & RuntimeState

const runMap = (runs: RunState[]): ReadonlyMap<string, RunState> => new Map(runs.map((r) => [r.node, r]))

export function fromSession(session: Session): Omit<SessionState, 'agent' | 'clients' | 'closed'> {
  return {
    documentId: session.documentId,
    project: session.project,
    doc: session.document,
    rev: session.rev,
    history: session.history,
    saved: session.saved,
    backend: session.backend,
    runs: runMap(session.runs),
    openRequests: session.openRequests ?? [],
    llmSpent: session.llmSpent,
    spent: session.spent,
    agents: session.agents ?? [],
    filmJob: session.filmJob,
    settings: session.settings,
    preferences: session.preferences,
    told: { settings: session.settings, preferences: session.preferences },
    app: session.app,
    plugins: session.plugins,
    contributions: session.contributions,
    components: session.components,
    envs: session.envs,
    gpu: session.gpu,
    models: session.models,
    downloads: session.downloads,
    machines: null,
    asks: session.asks,
    questions: session.questions,
    unseenLogs: session.unseenLogs,
    principal: session.principal,
    server: session.server,
    serverState: session.serverState,
  }
}

/** The channels whose payload replaces part of the page's copy, and the part. A channel the page keeps is a row here. */
const SLICES: { [C in Channel]?: (payload: Events[C]) => Partial<SessionState> } = {
  runs: (runs) => ({ runs: runMap(runs) }),
  openRequests: (openRequests) => ({ openRequests }),
  llmSpent: (llmSpent) => ({ llmSpent }),
  spent: (spent) => ({ spent }),
  filmJob: (filmJob) => ({ filmJob }),
  backend: (backend) => ({ backend }),
  plugins: (plugins) => ({ plugins }),
  contributions: (contributions) => ({ contributions }),
  components: (components) => ({ components }),
  envs: (envs) => ({ envs }),
  gpu: (gpu) => ({ gpu }),
  models: (models) => ({ models }),
  downloads: (downloads) => ({ downloads }),
  machines: (machines) => ({ machines }),
  server: (serverState) => ({ serverState }),
  asks: (asks) => ({ asks }),
  questions: (questions) => ({ questions }),
  log: ({ unseen }) => ({ unseenLogs: unseen }),
  agent: (agent) => ({ agent }),
  agents: (agents) => ({ agents }),
  clients: (clients) => ({ clients }),
  closed: (closed) => ({ closed }),
  save: (saved) => ({ saved }),
  person: ({ settings, preferences }) => ({ told: { settings, preferences } }),
}

/** Hands each kept channel's part of the state to `apply`, as it arrives. */
export function keepSlices(apply: (patch: Partial<SessionState>) => void): void {
  const keep = <C extends Channel>(channel: C) => {
    const slice = SLICES[channel]
    if (slice) api.on(channel, (payload) => apply(slice(payload)))
  }
  for (const channel of Object.keys(SLICES) as Channel[]) keep(channel)
}

type ProjectView = SessionState & Pick<WorkspaceState, 'wrote'>

/** Who wrote as `actor`, by the name the people at pages know them by; undefined for one who is not here. */
export function writerName({ clients, agents }: Pick<SessionState, 'clients' | 'agents'>, actor: Actor): string | undefined {
  if (actor.startsWith('agent:')) return 'Agent'
  if (actor.startsWith('external:')) return agents.find((agent) => agent.actor === actor)?.name
  return clients.find((c) => (actor === 'user' ? c.kind === 'owner' : actor === `user:${c.principalId}`))?.name
}

/** The name of whoever else last wrote record `id` (`State.wrote`); an agent that is gone by now has left its own with what its task came to. */
export function wroteLast(state: SessionState & WorkspaceState, id: string): string | undefined {
  const by = state.wrote.get(id)
  return by && (by.name ?? writerName(state, by.actor) ?? state.results.findLast(({ end }) => end.actor === by.actor)?.end.name)
}

/** `State.wrote` once `broadcast` came. The first that an agent writes can come before the page hears that it is at work. */
function wroteOf(state: ProjectView, { actor, changes }: Broadcast, own: boolean): WorkspaceState['wrote'] {
  if (actor === 'system' || !changes.length || (own && !state.wrote.size)) return state.wrote
  const by = own ? undefined : { actor, name: writerName(state, actor) }
  const wrote = new Map(state.wrote)
  for (const { id } of changes)
    if (by) wrote.set(id, by)
    else wrote.delete(id)
  return wrote
}

/** Copy each changed table once. An edge edit must not invalidate the canvas's index of node positions. */
function applyBroadcast(doc: ProjectDocument, { changes }: Broadcast): ProjectDocument {
  if (!changes.length) return doc
  let nodes: Record<string, NodeRecord> | undefined
  let edges: Record<string, EdgeRecord> | undefined
  for (const { table, id, after } of changes) {
    const records: Record<string, NodeRecord | EdgeRecord> = table === 'nodes' ? (nodes ??= { ...doc.nodes }) : (edges ??= { ...doc.edges })
    if (after) records[id] = after
    else delete records[id]
  }
  return { nodes: nodes ?? doc.nodes, edges: edges ?? doc.edges }
}

export function projectUpdate(state: ProjectView, update: Update): { patch: Partial<ProjectView>; own: boolean } | undefined {
  const { broadcast, history } = update
  if (broadcast.rev <= state.rev) return
  const doc = applyBroadcast(state.doc, broadcast)
  const isApps = broadcast.actor === 'system' && broadcast.changes.every(({ id }) => otherStarter(state, doc.nodes[id]) === undefined)
  const own = isApps || broadcast.actor === actorOf(state.principal)
  const patch = { doc, rev: broadcast.rev, history, wrote: wroteOf(state, broadcast, own) }
  return { patch, own }
}

/**
 * Whether what the sample board's pictures lack waits to be told: on the page that opened it, until a card of it is
 * run, while nothing can run. With something that can, 换成默认模型 makes them run, and is offered as the board opens.
 */
export const quietSample = (state: Pick<SessionState & WorkspaceState, 'quietSample' | 'backend'>): boolean =>
  state.quietSample && runnableModels(state.backend).length === 0

/** Whether the page's token holds `scope`; what it does not hold, the page does not offer. */
export const holds = (state: Pick<SessionState, 'principal'>, scope: Scope): boolean => state.principal.scopes.includes(scope)

/**
 * The person's newest request for picture `id`, of a `kind`, whose job was lost and can be waited for again, at no cost:
 * a run of the picture does so (`Session.lostJob`), whatever its last run came to.
 */
export const lostJob = (state: Pick<SessionState, 'openRequests'>, id: string, kind: RunKind = 'generate'): OpenRequest | undefined =>
  state.openRequests.findLast((r) => r.node === id && r.kind === kind && r.reconnects)

/** The same of one of edit steps `links` of picture `id`, which running them would order, and pay for, again. */
export const lostStep = (
  state: Pick<SessionState, 'openRequests'>,
  id: string,
  links: readonly { step: { id: string } }[],
): OpenRequest | undefined => state.openRequests.findLast((r) => r.node === id && r.reconnects && links.some((l) => l.step.id === r.step))

/** Whether running again what failed as `run` orders anew what its platform charged for already, or may have. */
export const ordersAgain = (state: Pick<SessionState, 'openRequests'>, run: RunState | undefined): boolean =>
  run?.state === 'failed' &&
  (run.code === 'expired' || (run.request !== undefined && !state.openRequests.some((r) => r.id === run.request && r.status === 'failed')))

/** Who started the last run of picture `node`, when that is someone else, whom only a server has. */
function otherStarter({ principal, server }: Pick<SessionState, 'principal' | 'server'>, node: NodeRecord | undefined): string | undefined {
  const by = server && readImage(node)?.startedBy
  return by?.account === principal.account ? undefined : by?.name
}

/** Who sent the job at a platform that `run` ended on, when that is someone else: only they can fetch what it made. */
export const orderedBy = (state: Pick<SessionState, 'doc' | 'principal' | 'server'>, run: RunState | undefined): string | undefined =>
  run?.state === 'failed' && run.request !== undefined ? otherStarter(state, state.doc.nodes[run.node]) : undefined
