import type { KernelParts } from '../parts'
import type { logsCalls } from '../shared/calls/logs'
import type { Handlers } from '../shared/rpc'

export function logsRoutes({ logs }: KernelParts): Handlers<typeof logsCalls> {
  return {
    logs: () => logs.state(),
    markLogsSeen: () => logs.markSeen(),
    logPageError: (where, message) => logs.add('page', 'error', `${where}: ${message}`),
  }
}
