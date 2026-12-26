import { OWNER } from '../auth'
import type { SetMode } from '../modeSetter'
import type { KernelParts } from '../parts'
import type { ADMIN_CALLS, LanShareState, McpLaunch, RemoteState, Work } from '../shared/admin'
import { ROLES } from '../shared/auth'
import type { Handlers } from '../shared/rpc'

/**
 * `saved` waits for the open project's last save, if a project is open; `work` reads what is under way; `mcpLaunch` is
 * `KernelOptions.mcpLaunch`.
 */
export function adminRoutes(
  {
    principals,
    projects,
    dataDir,
    remote,
    lanShare,
    preferences,
  }: Pick<KernelParts, 'principals' | 'projects' | 'dataDir' | 'remote' | 'lanShare' | 'preferences'>,
  saved: () => Promise<void>,
  work: () => Promise<Work>,
  setAgentMode: SetMode,
  colabMove: (id: string, moving: boolean) => void,
  mcpLaunch?: () => McpLaunch,
): Handlers<typeof ADMIN_CALLS> {
  return {
    async 'tokens.create'(request, installedIn) {
      const made = await principals.create(request, installedIn, preferences(OWNER).newAgentMode)
      return request.kind === 'agent' && mcpLaunch ? { ...made, mcp: mcpLaunch() } : made
    },
    'tokens.list': () => principals.list(),
    'tokens.raise': ({ id }) => principals.raise(id),
    'agents.letLoose': ({ forMs, ...request }) =>
      setAgentMode(undefined, { ...request, mode: 'bypass', ...(forMs === undefined ? {} : { until: Date.now() + forMs }) }),
    'tokens.revoke': ({ id }) => principals.revoke(id),
    'tokens.installed': ({ id, replaced }) => principals.installed(id, replaced),
    'tokens.forConfig': (file) => principals.installedAgents(file),
    'pair.start': (request) => ({
      ...principals.startPairing({ scopes: 'role' in request ? [...ROLES[request.role]] : request.scopes, ttlMs: request.ttlMs }),
      urls: remote.get().urls,
    }),
    'remote.get': () => remote.get(),
    'remote.set': (change) => remote.set(change),
    'lanShare.get': () => lanShareState(lanShare.get()),
    'lanShare.set': async (change) => lanShareState(await lanShare.set(change)),
    work,
    colabMove,
    async 'projects.downgrade'({ to, force = false }) {
      // What the open project would lose is read from its file, so a save still on its way must land first.
      await saved()
      return projects.downgrade(to, force, dataDir)
    },
  }
}

/** What a page is told of the share links' listener: its address is fixed, so only whether it is on, and where. */
const lanShareState = ({ enabled, port, urls, networks }: RemoteState): LanShareState => ({ enabled, port, urls, networks })
