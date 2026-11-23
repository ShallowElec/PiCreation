import type { PluginContext } from '@picreation/plugin-api'

export function activate(context: PluginContext): void {
  context.log('hello from the plugin host')
}
