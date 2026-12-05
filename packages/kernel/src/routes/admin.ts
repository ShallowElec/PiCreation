import type { KernelParts } from '../parts'
import type { ADMIN_CALLS, McpLaunch, Work } from '../shared/admin'
import { ROLES } from '../shared/auth'
import type { Handlers } from '../shared/rpc'

/**
 * `saved` waits for the open project's last save, if a project is open; `work` reads what is under way; `mcpLaunch` is
 * `KernelOptions.mcpLaunch`.
 */
export function adminRoutes(
  { principals, projects, remote }: KernelParts,
  saved: () => Promise<void>,
  work: () => Promise<Work>,
  mcpLaunch?: () => McpLaunch,
): Handlers<typeof ADMIN_CALLS> {
  return {
    async 'tokens.create'(request) {
      const made = await principals.create(request)
      return request.kind === 'agent' && mcpLaunch ? { ...made, mcp: mcpLaunch() } : made
    },
    'tokens.list': () => principals.list(),
    'tokens.revoke': ({ id }) => principals.revoke(id),
    'pair.start': (request) => ({
      ...principals.startPairing({ scopes: 'role' in request ? [...ROLES[request.role]] : request.scopes, ttlMs: request.ttlMs }),
      urls: remote.get().urls,
    }),
    'remote.get': () => remote.get(),
    'remote.set': (change) => remote.set(change),
    work,
    async 'projects.downgrade'({ to, force = false }) {
      // What the open project would lose is read from its file, so a save still on its way must land first.
      await saved()
      return projects.downgrade(to, force)
    },
  }
}
