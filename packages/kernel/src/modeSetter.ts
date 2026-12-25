/** Setting how far an agent goes by itself, whichever way a person does it: from its page, or among their preferences. */
import { agentKey, type AgentModes, type AgentStandings } from './agentModes'
import { accountOf } from './auth'
import type { Live } from './live'
import type { OwnActivity } from './ownActivity'
import type { PersonStore } from './person'
import { isAgent, isNo } from './questions'
import type { Session } from './session'
import { BUILTIN, inPlaceOf, MODE_NAMES, modeNow, type AgentMode, type ModeSet } from './shared/agentMode'
import type { Preferences } from './shared/api'
import type { Principal } from './shared/auth'
import { KernelError } from './shared/rpc'

/** Has `agent`, an external one by the id of its token or `BUILTIN`, go by `mode` until `until`, for good without one. */
export type SetMode = (
  principal: Principal | undefined,
  /** `here`, in the open project alone, where null has it go by its own again. */
  request: { agent: string; mode: AgentMode | null; here: boolean; until?: number },
) => Promise<void>

const keyOf = (agent: string, account: string) => agentKey({ actor: agent === BUILTIN ? 'agent:' : `external:${agent}`, account })

/**
 * Has `project` go by the mode agent `key` was set to, whichever kernel of a server it was set at: the pages are told, and
 * what it need not ask any more it does when it calls again. A no holds past it for its task, but for 全部放行, said since.
 */
export async function modeHeld(
  project: Pick<Session, 'modes' | 'questions'> | null,
  live: Pick<Live, 'modeSet'>,
  key: string,
  own: ModeSet | undefined,
): Promise<void> {
  live.modeSet(key, own)
  const now = modeNow(project?.modes?.of(key)) ?? modeNow(own)
  if (now)
    await project?.questions?.withdraw(
      ({ who }, line) => isAgent(who, key) && !line.modes.includes(now) && (now === 'bypass' || !isNo(line)),
      'mode',
    )
}

/** The modes in `modes`, the open project's, of those of `agents` that have one there, by the names `SetMode` takes. */
export const modesHere = (modes: Pick<AgentModes, 'of'> | undefined, principal: Principal | undefined, agents: string[]) =>
  Object.fromEntries(
    agents.flatMap((agent) => {
      const set = modes?.of(keyOf(agent, accountOf(principal)))
      return set ? [[agent, set]] : []
    }),
  )

/**
 * The one way a mode is set, whichever page or setting it is set by: only a person does, or an agent that 全部放行 lets do
 * all a person can, as any other could let itself go further.
 */
export function modeSetter(parts: {
  standings: Pick<AgentStandings, 'setMode'>
  persons: Pick<PersonStore, 'patch'>
  preferences(account: string): Pick<Preferences, 'agentMode'>
  ownActivity: Pick<OwnActivity, 'record'>
  /** The open project, if any is. */
  open(): Pick<Session, 'modes'> | null
  /** Has the open project go by what agent `key` was set to, as a whole where that is given (`modeHeld`). */
  hold(key: string, own: ModeSet | undefined): Promise<void>
  /** Tells the person's other devices that their agent `name` was set to 全部放行. */
  letLoose(principal: Principal | undefined, name: string): Promise<unknown> | undefined
}): SetMode {
  const { standings, persons, preferences, ownActivity, open, hold, letLoose } = parts
  return async (principal, { agent, mode, here, until }) => {
    const account = accountOf(principal)
    if (principal?.kind === 'agent') {
      const now = modeNow(open()?.modes?.of(agentKey({ actor: `external:${principal.id}`, account }))) ?? modeNow(principal.mode)
      if (now !== 'bypass') throw new KernelError('forbidden', '只有人能切换 Agent 的模式')
    }
    const own = agent === BUILTIN
    const wanted: ModeSet | null = mode && { is: mode, ...(until === undefined ? {} : { until }) }
    const key = keyOf(agent, account)
    const held = own ? { name: '内置 Agent', mode: wanted } : await standings.setMode(account, agent, wanted, !here)
    const set = wanted && held.mode
    if (here) {
      const modes = open()?.modes
      if (!modes) throw new KernelError('unavailable', '没有打开的项目')
      await modes.set(key, set)
    } else if (own && wanted)
      await persons.patch(account, { preferences: { agentMode: inPlaceOf(wanted, preferences(account).agentMode) } })
    const standing = own ? preferences(account).agentMode : here && set ? undefined : (held.mode ?? undefined)
    await hold(key, standing)
    await ownActivity.record(
      principal,
      [{ field: `agentMode.${agent}`, title: held.name, after: { value: set ? MODE_NAMES[set.is] : '跟随 Agent' } }],
      `切换「${held.name}」的模式`,
    )
    if (set?.is === 'bypass') await letLoose(principal, held.name)
  }
}
