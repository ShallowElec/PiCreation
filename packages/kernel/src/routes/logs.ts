import type { KernelParts } from '../parts'
import type { logsCalls } from '../shared/calls/logs'
import { KernelError, type Handlers } from '../shared/rpc'

export function logsRoutes({ logs, plugins }: Pick<KernelParts, 'logs' | 'plugins'>): Handlers<typeof logsCalls> {
  return {
    logs: () => logs.state(),
    markLogsSeen: () => logs.markSeen(),
    logPageError: (where, message, level = 'error') => logs.add('page', level, `${where}: ${message}`),
    pluginLog: (plugin, message) => {
      // Only a plugin's id names its file, so no other path can be written.
      if (!plugins.info().plugins.some((p) => p.id === plugin)) throw new KernelError('not-found', `没有插件 ${plugin}`)
      logs.addForPlugin(plugin, 'error', `page: ${message}`)
    },
  }
}
