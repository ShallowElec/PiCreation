import type { PluginContext } from '@picreation/plugin-api'

export function activate(context: PluginContext): void {
  context.handle('double', (n) => (typeof n === 'number' ? n * 2 : null))
}
