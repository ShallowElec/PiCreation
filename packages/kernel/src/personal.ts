/**
 * The `person` channels (`EVENTS`) as one stream's hearer gets them, which the session's parts of the same follow. The
 * vault, the platforms' key checks, the choices of where models run and the built-in agent each hold one person's
 * state, the owner's (`OWNER`): pages of any other account get those parts as for someone with no key saved, no login,
 * no choice made and nothing spent, never the owner's. Questions go only to the person and the page they are for.
 */
import { shownTo } from './ask'
import { accountOf, OWNER } from './auth'
import type { Principal } from './shared/auth'
import { EVENTS, type Channel, type Events } from './shared/api'

export type PersonChannel = { [C in Channel]: (typeof EVENTS)[C]['kind'] extends 'person' ? C : never }[Channel]

/** Who hears: the principal of a stream or call, none for an in-process caller, and the page it is, if it named one. */
export interface Hearer {
  principal: Principal | undefined
  client: string | undefined
}

/** Whether the person-level state the kernel holds, saved keys and logins included, is `principal`'s own. */
export const holdsTheirs = (principal: Principal | undefined): boolean => accountOf(principal) === OWNER

export const isPersonChannel = (channel: Channel): channel is PersonChannel => EVENTS[channel].kind === 'person'

/**
 * How each person channel reads for a hearer. `required` is the title of the first credential a plugin needs, which is
 * what a person with no key saved is missing.
 */
export function personalViews(required: (plugin: string) => string | undefined) {
  const views: { [C in PersonChannel]: (payload: Events[C], hearer: Hearer) => Events[C] } = {
    asks: (list, { principal, client }) => shownTo(list, principal, client),
    plugins: (state, { principal }) =>
      holdsTheirs(principal)
        ? state
        : {
            ...state,
            plugins: state.plugins.map((plugin) => ({
              ...plugin,
              credentials: plugin.credentials.map(({ value: _value, ...credential }) => ({ ...credential, saved: false })),
            })),
          },
    backend: (info, { principal }) =>
      holdsTheirs(principal)
        ? info
        : {
            ...info,
            runsOn: {},
            backends: info.backends.map(({ key: _key, missing: _missing, ...backend }) => {
              const missing = required(backend.plugin)
              return missing === undefined ? backend : { ...backend, missing }
            }),
          },
    agent: (state, { principal }) =>
      holdsTheirs(principal)
        ? state
        : {
            providers: state.providers.map(({ login: _login, ...provider }) => ({ ...provider, loggedIn: null, models: [] })),
            running: [],
            receipts: [],
          },
    llmSpent: (spent, { principal }) => (holdsTheirs(principal) ? spent : []),
  }
  return <C extends PersonChannel>(channel: C, payload: Events[C], hearer: Hearer): Events[C] =>
    (views[channel] as (payload: Events[C], hearer: Hearer) => Events[C])(payload, hearer)
}

export type Personal = ReturnType<typeof personalViews>
