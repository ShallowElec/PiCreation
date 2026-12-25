import { equal } from '@picreation/core'
import { accountOf, EFFECT_SCOPE, originOf, requireScope } from '../auth'
import { jailed } from '../jail'
import type { KernelParts } from '../parts'
import type { Payer } from '../pluginApi'
import { personalCredentials } from '../pluginManager'
import type { pluginsCalls } from '../shared/calls/plugins'
import type { CallContext, Handlers, WorkerCalls } from '../shared/rpc'

type MachineParts = Pick<KernelParts, 'plugins' | 'backends' | 'contributions'>

export function machinePluginsRoutes(
  { plugins, backends, contributions }: MachineParts,
  ownActivity?: KernelParts['ownActivity'],
): Handlers<WorkerCalls<typeof pluginsCalls>> {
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
      const setting =
        ownActivity &&
        plugins
          .info()
          .plugins.find((p) => p.id === plugin)
          ?.settings.find((s) => s.key === key)
      const before = setting?.value
      await plugins.saveSetting(plugin, key, paths)
      if (ownActivity && !equal(before, paths))
        await ownActivity.record(ctx.principal, [ownActivity.change(`plugin.${plugin}.${key}`, before, paths, setting?.title)])
    },
    async saveCredential(plugin, key, value, ctx) {
      mayTouchCredentials(plugin, ctx)
      await plugins.saveCredential(plugin, key, value, accountOf(ctx.principal))
      if (!ownActivity) return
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
      const account = accountOf(ctx.principal)
      // A short key has no safe suffix but is still present. No part of a key is shown to an agent.
      if (ctx.agent)
        return plugins.credentialsInfo(plugin, account).some((c) => c.key === key && c.type === 'secret' && c.saved) ? 'saved' : null
      return plugins.credentialHint(plugin, key, account)
    },
    enablePlugin: (id, on) => plugins.enable(id, on),
    installPlugin: async (source, ctx) => plugins.install(await jailed(ctx.principal, source)),
    removePlugin: (id) => plugins.remove(id),
    pluginCatalog: () => plugins.catalog(),
    installFromCatalog: (id) => plugins.installFromCatalog(id),
    updatePlugin: (id) => plugins.updatePlugin(id),
  }
}

export function pluginsRoutes(parts: MachineParts & Pick<KernelParts, 'current' | 'spend' | 'ownActivity'>): Handlers<typeof pluginsCalls> {
  const { plugins, current, spend, ownActivity } = parts
  return {
    ...machinePluginsRoutes(parts, ownActivity),
    runPluginCommand: async (id, args, ctx) => {
      const command = plugins.command(id)
      requireScope(ctx.principal, EFFECT_SCOPE[command.data.effect])
      // A run spends as whoever asked for the command, through the same allowance as their other calls.
      const { agent } = ctx
      const payer: Payer | undefined = agent
        ? (s) => {
            requireScope(ctx.principal, 'run')
            return agent.spend(s)
          }
        : command.data.effect === 'run'
          ? (s) => spend.run({ ...s, ...originOf(ctx.principal), client: ctx.client })
          : undefined
      const acting = agent && (ctx.principal?.acting ?? { actor: agent.actor })
      return plugins.runCommand(command, args, payer, accountOf(ctx.principal), acting)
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
