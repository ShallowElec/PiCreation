import { equal } from '@picreation/core'
import { accountOf, EFFECT_SCOPE, originOf, requireScope } from '../auth'
import { jailed } from '../jail'
import type { KernelParts } from '../parts'
import type { Payer } from '../pluginApi'
import { personalCredentials } from '../pluginManager'
import type { pluginsCalls } from '../shared/calls/plugins'
import type { CallContext, Handlers } from '../shared/rpc'

export function pluginsRoutes({
  plugins,
  backends,
  contributions,
  current,
  spend,
  ownActivity,
}: Pick<KernelParts, 'plugins' | 'backends' | 'contributions' | 'current' | 'spend' | 'ownActivity'>): Handlers<typeof pluginsCalls> {
  // The calls on credentials need `own`; a plugin's that are not shown to be the person's are the machine's and need `admin` too.
  const mayTouchCredentials = (plugin: string, ctx: CallContext) => {
    if (!personalCredentials(plugin, contributions, backends)) requireScope(ctx.principal, 'admin')
  }
  return {
    async savePluginSetting(plugin, key, value, ctx) {
      // A file setting and a folders one name paths on the kernel's machine, which the plugin goes on to read.
      const type = contributions.get('settings', plugin, key)?.data.type
      const jail = (v: unknown) => (typeof v === 'string' ? jailed(ctx.principal, v) : v)
      const paths =
        type === 'file' ? await jail(value) : type === 'folders' && Array.isArray(value) ? await Promise.all(value.map(jail)) : value
      const setting = plugins
        .info()
        .plugins.find((p) => p.id === plugin)
        ?.settings.find((s) => s.key === key)
      const before = setting?.value
      await plugins.saveSetting(plugin, key, paths)
      if (!equal(before, paths))
        await ownActivity.record(ctx.principal, [ownActivity.change(`plugin.${plugin}.${key}`, before, paths, setting?.title)])
    },
    async saveCredential(plugin, key, value, ctx) {
      mayTouchCredentials(plugin, ctx)
      await plugins.saveCredential(plugin, key, value, accountOf(ctx.principal))
      const title = contributions.get('credentials', plugin, key)?.data.title
      await ownActivity.record(ctx.principal, [
        {
          field: `credential.${plugin}.${key}`,
          title: [plugins.name(plugin), title].filter(Boolean).join(' '),
          secret: value.trim() ? 'replaced' : 'removed',
        },
      ])
    },
    credentialHint: (plugin, key, ctx) => {
      mayTouchCredentials(plugin, ctx)
      return plugins.credentialHint(plugin, key, accountOf(ctx.principal))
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
