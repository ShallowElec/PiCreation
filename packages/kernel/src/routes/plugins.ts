import { EFFECT_SCOPE, requireScope } from '../auth'
import type { KernelParts } from '../parts'
import type { Payer } from '../pluginApi'
import type { pluginsCalls } from '../shared/calls/plugins'
import type { CallContext, Handlers } from '../shared/rpc'

export function pluginsRoutes({
  plugins,
  backends,
  current,
  spend,
}: Pick<KernelParts, 'plugins' | 'backends' | 'current' | 'spend'>): Handlers<typeof pluginsCalls> {
  // The calls on credentials need `own`, as a cloud platform's key, an agent provider's or a site's is the person's; a
  // plugin's that runs an engine on the machine is the machine's, its address and login, and needs `admin` too.
  const mayTouchCredentials = (plugin: string, ctx: CallContext) => {
    if (backends.runsEngine(plugin)) requireScope(ctx.principal, 'admin')
  }
  return {
    savePluginSetting: (plugin, key, value) => plugins.saveSetting(plugin, key, value),
    saveCredential: (plugin, key, value, ctx) => {
      mayTouchCredentials(plugin, ctx)
      return plugins.saveCredential(plugin, key, value)
    },
    credentialHint: (plugin, key, ctx) => {
      mayTouchCredentials(plugin, ctx)
      return plugins.credentialHint(plugin, key)
    },
    enablePlugin: (id, on) => plugins.enable(id, on),
    installPlugin: (source) => plugins.install(source),
    removePlugin: (id) => plugins.remove(id),
    pluginCatalog: () => plugins.catalog(),
    installFromCatalog: (id) => plugins.installFromCatalog(id),
    updatePlugin: (id) => plugins.updatePlugin(id),
    runPluginCommand: async (id, args, ctx) => {
      const command = plugins.command(id)
      requireScope(ctx.principal, EFFECT_SCOPE[command.data.effect])
      // A command that may spend spends as the person who ran it, as a run they start does; the money of any other is
      // the plugin's, which the person is asked about.
      const payer: Payer | undefined =
        command.data.effect === 'run' ? (s) => spend.run({ ...s, actor: 'user', client: ctx.client }) : undefined
      return plugins.runCommand(command, args, payer)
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
