import type { KernelParts } from '../parts'
import type { viewCalls } from '../shared/calls/view'
import { KernelError, type Handlers } from '../shared/rpc'

export function viewRoutes({ views }: Pick<KernelParts, 'views'>): Handlers<typeof viewCalls> {
  return {
    reportView: (view, ctx) => {
      // A view kept for no page could never be forgotten nor told apart from another's.
      if (!ctx.client) throw new KernelError('invalid', '没有说明是哪个页面的视图')
      views.report(ctx.client, view)
    },
  }
}
