/**
 * The `person` channels (`EVENTS`) as one stream's hearer gets them, which the session's parts of the same follow. Each
 * channel's news is made as the owner (`OWNER`) sees it; a page of any other account gets that person's own instead:
 * their saved keys, key checks, choices of where models run and agent logins (`PersonViews`). The project's spend
 * outside runs stays the owner's alone. Questions go only to the person and the page they are for.
 */
import { shownTo } from './ask'
import { accountOf, OWNER } from './auth'
import type { AgentState } from './shared/agent'
import type { Principal } from './shared/auth'
import { EVENTS, type BackendInfo, type Channel, type CredentialInfo, type Events, type PersonNews } from './shared/api'

export type PersonChannel = { [C in Channel]: (typeof EVENTS)[C]['kind'] extends 'person' ? C : never }[Channel]

/** Who hears: the principal of a stream or call, none for an in-process caller, and the page it is, if it named one. */
export interface Hearer {
  principal: Principal | undefined
  client: string | undefined
}

export const isPersonChannel = (channel: Channel): channel is PersonChannel => EVENTS[channel].kind === 'person'

/**
 * Whether a stream of `principal` hears `payload` on `channel` at all: a person's own news go to no one else, and a
 * project's share links, whose ids open them, to no one it is only shared with (`listShares`).
 */
export const isFor = (channel: Channel, payload: unknown, principal: Principal | undefined): boolean =>
  channel === 'person'
    ? (payload as PersonNews).account === accountOf(principal)
    : channel !== 'shares' || principal?.projectOwner === undefined

/** Where each person's part of the person channels comes from, by account. */
export interface PersonViews {
  backend(account: string): BackendInfo
  credentials(plugin: string, account: string): CredentialInfo[]
  agent(account: string): AgentState
}

/** How each person channel reads for a hearer. */
export function personalViews(of: PersonViews) {
  const views: { [C in PersonChannel]: (payload: Events[C], hearer: Hearer, account: string) => Events[C] } = {
    asks: (list, { principal, client }) => shownTo(list, principal, client),
    plugins: (state, _hearer, account) => ({
      ...state,
      plugins: state.plugins.map((plugin) => ({ ...plugin, credentials: of.credentials(plugin.id, account) })),
    }),
    backend: (_info, _hearer, account) => of.backend(account),
    agent: (_state, _hearer, account) => of.agent(account),
    llmSpent: () => [],
    // Only the person's own streams hear it (`isFor`).
    person: (news) => news,
  }
  return <C extends PersonChannel>(channel: C, payload: Events[C], hearer: Hearer): Events[C] => {
    const account = accountOf(hearer.principal)
    if (account === OWNER && channel !== 'asks') return payload
    return (views[channel] as (payload: Events[C], hearer: Hearer, account: string) => Events[C])(payload, hearer, account)
  }
}

export type Personal = ReturnType<typeof personalViews>
