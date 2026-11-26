import { EFFECT_SCOPE, requireScope } from '../auth'
import type { KernelParts } from '../parts'
import type { pluginsCalls } from '../shared/calls/plugins'
import type { Handlers } from '../shared/rpc'

export function pluginsRoutes({ plugins }: KernelParts): Handlers<typeof pluginsCalls> {
  return {
    savePluginSetting: (plugin, key, value) => plugins.saveSetting(plugin, key, value),
    saveCredential: (plugin, key, value) => plugins.saveCredential(plugin, key, value),
    enablePlugin: (id, on) => plugins.enable(id, on),
    installPlugin: (source) => plugins.install(source),
    removePlugin: (id) => plugins.remove(id),
    runPluginCommand: async (id, args, ctx) => {
      const command = plugins.command(id)
      requireScope(ctx.principal, EFFECT_SCOPE[command.data.effect])
      return plugins.runCommand(command, args)
    },
    pluginCall: (plugin, method, args) => plugins.pluginCall(plugin, method, args),
  }
}
