import type { KernelParts } from '../parts'
import type { accessCalls } from '../shared/calls/access'
import type { Handlers } from '../shared/rpc'

export function accessRoutes({ principals }: Pick<KernelParts, 'principals'>): Handlers<typeof accessCalls> {
  return {
    devices: () => principals.list(),
    revokeDevice: (id) => principals.revoke(id),
  }
}
