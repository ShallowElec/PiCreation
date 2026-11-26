import type { KernelParts } from '../parts'
import type { ADMIN_CALLS } from '../shared/admin'
import type { Handlers } from '../shared/rpc'

/** `saved` waits for the open project's last save, if a project is open. */
export function adminRoutes({ principals, projects }: KernelParts, saved: () => Promise<void>): Handlers<typeof ADMIN_CALLS> {
  return {
    'tokens.create': (request) => principals.create(request),
    'tokens.list': () => principals.list(),
    'tokens.revoke': ({ id }) => principals.revoke(id),
    async 'projects.downgrade'({ to, force = false }) {
      // What the open project would lose is read from its file, so a save still on its way must land first.
      await saved()
      return projects.downgrade(to, force)
    },
  }
}
