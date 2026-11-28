import { EFFECT_SCOPE, requireScope } from '../auth'
import type { KernelParts } from '../parts'
import type { pluginsCalls } from '../shared/calls/plugins'
import type { Handlers } from '../shared/rpc'

export function pluginsRoutes({ plugins, current }: KernelParts): Handlers<typeof pluginsCalls> {
  return {
    savePluginSetting: (plugin, key, value) => plugins.saveSetting(plugin, key, value),
    saveCredential: (plugin, key, value) => plugins.saveCredential(plugin, key, value),
    credentialHint: (plugin, key) => plugins.credentialHint(plugin, key),
    enablePlugin: (id, on) => plugins.enable(id, on),
    installPlugin: (source) => plugins.install(source),
    removePlugin: (id) => plugins.remove(id),
    pluginCatalog: () => plugins.catalog(),
    installFromCatalog: (id) => plugins.installFromCatalog(id),
    updatePlugin: (id) => plugins.updatePlugin(id),
    runPluginCommand: async (id, args, ctx) => {
      const command = plugins.command(id)
      requireScope(ctx.principal, EFFECT_SCOPE[command.data.effect])
      return plugins.runCommand(command, args)
    },
    pluginCall: (plugin, method, args) => plugins.pluginCall(plugin, method, args),
    pluginExecute: (plugin, { command, args, baseRev }, ctx) => {
      // As `execute`: a command that is not there needs `edit`, so a token that may not edit learns nothing of which ones are.
      requireScope(ctx.principal, EFFECT_SCOPE[current().effectOf(command) ?? 'edit'])
      const actor = plugins.pageActor(plugin)
      return current().bus.execute({ command, args, actor, ...(baseRev === undefined ? {} : { baseRev }) })
    },
  }
}
