/**
 * The `person` channels (`EVENTS`) as one stream's hearer gets them, which the session's parts of the same follow. Each
 * channel's news is made as the owner (`OWNER`) sees it; a page of any other account gets that person's own instead:
 * their saved keys, key checks, choices of where models run and agent logins (`PersonViews`). The project's spend
 * outside runs stays the owner's alone; what the project has spent is the person's own on a server, as is what the
 * server's worker says of their places in line, requests and downloads. Questions go only to the person and the page
 * they are for.
 */
import type { Cost } from '@picreation/plugin-api'
import { shownTo } from './ask'
import { accountOf, OWNER, refusal } from './auth'
import type { ActivityNews, ActivityView } from './shared/activity'
import type { AgentAtWork } from './shared/live'
import type { AgentState, Receipt } from './shared/agent'
import { talkFor } from './agentTalk'
import type { Principal } from './shared/auth'
import type { QuestionOver } from './shared/question'
import {
  EVENTS,
  type BackendInfo,
  type Channel,
  type CredentialInfo,
  type Events,
  type PersonNews,
  type PluginInfo,
  type ServerInfo,
} from './shared/api'

export type PersonChannel = { [C in Channel]: (typeof EVENTS)[C]['kind'] extends 'person' ? C : never }[Channel]

/** Who hears: the principal of a stream or call, none for an in-process caller, and the page it is, if it named one. */
export interface Hearer {
  principal: Principal | undefined
  client: string | undefined
  remote?: boolean
}

export const isPersonChannel = (channel: Channel): channel is PersonChannel => EVENTS[channel].kind === 'person'

/**
 * Whether a stream of `principal` hears `payload` on `channel` at all: a person's own news go to no one else, and a
 * project's share links, whose ids open them, to no one it is only shared with (`listShares`).
 */
export function isFor(channel: Channel, payload: unknown, principal: Principal | undefined, client?: string): boolean {
  if (channel === 'view') {
    const hint = payload as Events['view']
    return hint.client === client && hint.account === accountOf(principal)
  }
  // An agent has its own words, and a page acting for one is no person either.
  if (channel === 'talk')
    return (payload as Events['talk']).account === accountOf(principal) && principal?.kind !== 'agent' && !principal?.acting
  return channel === 'person' || channel === 'handoff'
    ? (payload as PersonNews | Events['handoff']).account === accountOf(principal)
    : channel === 'activity' && (payload as ActivityNews).own
      ? (payload as ActivityNews).own!.account === accountOf(principal) && refusal(principal, 'own') === null
      : channel === 'questionOver'
        ? (payload as QuestionOver).account === accountOf(principal) && (!(payload as QuestionOver).scope || runsMachine(principal))
        : channel !== 'shares' || principal?.projectOwner === undefined
}

/** Where each person's part of the person channels comes from, by account. */
export interface PersonViews {
  /** The backends as `account` sees them, as someone who may run the machine when `runsMachine` (`Backends.info`). */
  backend(account: string, runsMachine: boolean): BackendInfo
  credentials(plugin: string, account: string): CredentialInfo[]
  /** Whether plugin `plugin`'s credentials are each person's (`personalCredentials`), not the machine's. */
  personal(plugin: string): boolean
  agent(account: string): AgentState
  /** What `account` has spent in the open project, as the budget gate weighs it (`SpendGate.spent`). */
  spent(account: string): Cost[]
  /** The part of it outside runs (`SpendGate.outsideRuns`). */
  llmSpent(account: string): Cost[]
  openRequests(account: string): Events['openRequests']
  /** `entry` of the project's activity, with what it cost where `account` may see that. */
  activity(entry: ActivityView, account: string): ActivityView
}

/** Whether `principal` may run the machine; an in-process caller, with none, is the owner. */
const runsMachine = (principal: Principal | undefined) => !principal || principal.scopes.includes('admin')

/**
 * A plugin as someone who may not run the machine sees it: their own keys, and nothing of the machine's. Its folder,
 * programs, settings and what the system said of a failed start name paths, process ids and ports on the machine; its
 * repair errors are the platform's words on anyone's requests, which can quote part of another person's key.
 */
function machineFree(
  { dir: _dir, settings: _settings, processes: _processes, detail: _detail, repair: _repair, ...plugin }: PluginInfo,
  credentials: CredentialInfo[],
) {
  return { ...plugin, dir: '', settings: [], processes: [], credentials } satisfies PluginInfo
}

/**
 * The server's worker as `account` sees it: a project's kernel names to the worker everyone the project is shared with,
 * so what the worker answers holds each of their places in line, requests and downloads' speeds and sources, of which
 * each person gets only their own.
 */
function ownServer(info: ServerInfo, account: string): ServerInfo {
  if (!info.view) return info
  const { positions, requests, downloads } = info.view
  return {
    ...info,
    view: {
      ...info.view,
      positions: positions.filter((p) => p.account === account),
      requests: requests.filter((r) => r.account.id === account),
      downloads: downloads.map(({ mine, ...d }) => (mine?.account === account ? { ...d, mine } : d)),
    },
  }
}

/** Machine settings and credentials are never shown to a caller who cannot run the machine. */
export function pluginsFor(
  of: Pick<PersonViews, 'credentials' | 'personal'>,
  state: Events['plugins'],
  { principal }: Hearer,
  account: string,
): Events['plugins'] {
  return runsMachine(principal)
    ? { ...state, plugins: state.plugins.map((plugin) => ({ ...plugin, credentials: of.credentials(plugin.id, account) })) }
    : {
        ...state,
        problems: [],
        plugins: state.plugins.filter((plugin) => of.personal(plugin.id)).map((p) => machineFree(p, of.credentials(p.id, account))),
      }
}

/** The agents at work as `account` sees them: of another person's, whose it is, and neither its mode nor what it spends; only the project's owner may stop that. */
const agentsFor = (list: AgentAtWork[], account: string, principal: Principal | undefined): AgentAtWork[] =>
  list.map(({ spent, mode, person, ...agent }) =>
    (agent.account ?? OWNER) === account
      ? { ...agent, ...(spent ? { spent } : {}), ...(mode ? { mode } : {}) }
      : {
          ...agent,
          ...(person === undefined ? {} : { person }),
          ...(principal?.projectOwner === undefined ? {} : { locked: true as const }),
        },
  )

// A reply may quote a private skill. Only the public receipt may travel on the account-wide stream.
const privateReceipts = new WeakMap<Receipt, { owner: string; receipt: Receipt }>()

export function holderOf(principal?: Principal): string {
  return JSON.stringify([accountOf(principal), principal?.kind ?? 'owner', principal?.id ?? 'owner', principal?.device?.id])
}

export function privateReceipt(owner: string, receipt: Receipt): Receipt {
  const { assessment: _assessment, detail: _detail, message: _message, warning: _warning, ...rest } = receipt
  const visible = { ...rest, reply: '本轮回复仅发起人可见' }
  privateReceipts.set(visible, { owner, receipt })
  return visible
}

export function agentFor(state: AgentState, principal?: Principal): AgentState {
  if (principal?.kind === 'agent' || principal?.acting) return state
  let receipts: Receipt[] | undefined
  for (const [i, receipt] of state.receipts.entries()) {
    const held = privateReceipts.get(receipt)
    if (held && held.owner === holderOf(principal)) (receipts ??= state.receipts.slice())[i] = held.receipt
  }
  return receipts ? { ...state, receipts } : state
}

/** How each person channel reads for a hearer. */
export function personalViews(of: PersonViews) {
  const views: { [C in PersonChannel]: (payload: Events[C], hearer: Hearer, account: string) => Events[C] } = {
    asks: (list, { principal, client }) => shownTo(list, principal, client),
    questions: (list, { principal }, account) => list.filter((q) => q.account === account && (!q.scope || runsMachine(principal))),
    plugins: (state, hearer, account) => pluginsFor(of, state, hearer, account),
    backend: (_info, { principal }, account) => of.backend(account, runsMachine(principal)),
    agent: (_state, _hearer, account) => of.agent(account),
    openRequests: (_list, _hearer, account) => of.openRequests(account),
    llmSpent: (_total, _hearer, account) => of.llmSpent(account),
    spent: (_total, _hearer, account) => of.spent(account),
    agents: (list, { principal }, account) => agentsFor(list, account, principal),
    activity: (news, _hearer, account) => (news.own || !news.entry ? news : { ...news, entry: of.activity(news.entry, account) }),
    server: (info, _hearer, account) => ownServer(info, account),
    // Only a kernel on a computer opens one, for the person at it; a server's kernels have none to tell of.
    materials: (state) => state,
    // Only the person's own streams hear these (`isFor`).
    talk: (news) => news,
    questionOver: (over) => over,
    person: (news) => news,
  }
  return <C extends PersonChannel>(channel: C, payload: Events[C], hearer: Hearer): Events[C] => {
    const account = accountOf(hearer.principal)
    // A token paired with the owner's own kernel is of the owner's account, and may still not run the machine.
    const own =
      account === OWNER && channel !== 'asks' && channel !== 'questions' && (channel !== 'plugins' || runsMachine(hearer.principal))
    const shown = own
      ? payload
      : (views[channel] as (payload: Events[C], hearer: Hearer, account: string) => Events[C])(payload, hearer, account)
    if (channel === 'talk') return talkFor(shown as Events['talk'], holderOf(hearer.principal)) as Events[C]
    if (channel === 'agent') return agentFor(shown as AgentState, hearer.principal) as Events[C]
    // A device paired with the desktop may act for the owner, but its page is not the desktop.
    if (channel === 'backend' && (hearer.remote || (hearer.principal && hearer.principal.kind !== 'owner'))) {
      const info = shown as BackendInfo
      if (info.backends.some((b) => b.history))
        return { ...info, backends: info.backends.map(({ history: _history, ...b }) => b) } as Events[C]
    }
    return shown
  }
}

export type Personal = ReturnType<typeof personalViews>
