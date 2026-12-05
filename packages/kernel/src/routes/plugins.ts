import { accountOf, EFFECT_SCOPE, originOf, requireScope } from '../auth'
import { jailed } from '../jail'
import type { KernelParts } from '../parts'
import { holdsTheirs } from '../personal'
import type { Payer } from '../pluginApi'
import type { pluginsCalls } from '../shared/calls/plugins'
import type { CallContext, Handlers } from '../shared/rpc'

export function pluginsRoutes({
  plugins,
  backends,
  contributions,
  current,
  spend,
}: Pick<KernelParts, 'plugins' | 'backends' | 'contributions' | 'current' | 'spend'>): Handlers<typeof pluginsCalls> {
  /**
   * Whether plugin `plugin`'s credentials are a person's: it declares backends and each is turned on and has said it
   * runs at a cloud provider, or it declares none but a model site or an agent provider. Any other plugin's, one whose
   * backends are turned off or one not found yet included, may be an engine's address and login on the machine.
   */
  const personal = (plugin: string) => {
    const of = (kind: 'backends' | 'sites' | 'agentProviders') => contributions.list(kind).filter((e) => e.plugin === plugin)
    const declared = of('backends')
    return declared.length > 0
      ? declared.every((b) => backends.inCloud(plugin, b.id))
      : of('sites').length + of('agentProviders').length > 0
  }
  // The calls on credentials need `own`; a plugin's that are not shown to be the person's are the machine's and need `admin` too.
  const mayTouchCredentials = (plugin: string, ctx: CallContext) => {
    if (!personal(plugin)) requireScope(ctx.principal, 'admin')
  }
  return {
    async savePluginSetting(plugin, key, value, ctx) {
      // A file setting and a folders one name paths on the kernel's machine, which the plugin goes on to read.
      const type = contributions.get('settings', plugin, key)?.data.type
      const jail = (v: unknown) => (typeof v === 'string' ? jailed(ctx.principal, v) : v)
      const paths =
        type === 'file' ? await jail(value) : type === 'folders' && Array.isArray(value) ? await Promise.all(value.map(jail)) : value
      return plugins.saveSetting(plugin, key, paths)
    },
    saveCredential: (plugin, key, value, ctx) => {
      mayTouchCredentials(plugin, ctx)
      return plugins.saveCredential(plugin, key, value)
    },
    credentialHint: (plugin, key, ctx) => {
      mayTouchCredentials(plugin, ctx)
      // The vault holds one person's keys, which give no hint to anyone else.
      return holdsTheirs(ctx.principal) ? plugins.credentialHint(plugin, key) : null
    },
    enablePlugin: (id, on) => plugins.enable(id, on),
    installPlugin: async (source, ctx) => plugins.install(await jailed(ctx.principal, source)),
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
        command.data.effect === 'run' ? (s) => spend.run({ ...s, ...originOf(ctx.principal), client: ctx.client }) : undefined
      return plugins.runCommand(command, args, payer, accountOf(ctx.principal))
    },
    pluginCall: (plugin, method, args) => plugins.pluginCall(plugin, method, args),
    pluginExecute: (plugin, { command, args, baseRev }, ctx) => {
      // As `execute`: a command that is not there needs `edit`, so a token that may not edit learns nothing of which ones are.
      requireScope(ctx.principal, EFFECT_SCOPE[current().effectOf(command) ?? 'edit'])
      const actor = plugins.pageActor(plugin)
      const s = current()
      // The person at the page is who the plugin's page edits for, so their undo takes it back.
      const account = s.stepAccount(accountOf(ctx.principal))
      return s.bus.execute({ command, args, actor, ...(baseRev === undefined ? {} : { baseRev }), ...account })
    },
  }
}
