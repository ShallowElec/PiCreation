import { accountOf } from '../auth'
import type { KernelParts } from '../parts'
import type { activityCalls } from '../shared/calls/activity'
import type { Handlers } from '../shared/rpc'

export function activityRoutes({ current, ownActivity }: Pick<KernelParts, 'current' | 'ownActivity'>): Handlers<typeof activityCalls> {
  return {
    activity: (query, ctx) => current().activityFor(accountOf(ctx.principal), query),
    ownActivity: (query, ctx) => ownActivity.list(accountOf(ctx.principal), query),
  }
}
