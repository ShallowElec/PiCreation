import { basename, resolve } from 'node:path'
import { equal } from '@picreation/core'
import type { AgentService } from '../agentService'
import { accountOf, OWNER, refusal, requireScope } from '../auth'
import { jailed, ownersOnly } from '../jail'
import type { SetMode } from '../modeSetter'
import type { KernelParts } from '../parts'
import { BUILTIN } from '../shared/agentMode'
import type { projectCalls } from '../shared/calls/project'
import { withPreferences } from '../shared/prefs'
import { KernelError, type Handlers } from '../shared/rpc'

export function projectRoutes(
  {
    version,
    current,
    prefs,
    persons,
    workspace,
    projects,
    leave,
    openProject,
    machines,
    machinePreferences,
    gateway,
    settings,
    preferences,
    ownActivity,
  }: Pick<
    KernelParts,
    | 'version'
    | 'current'
    | 'prefs'
    | 'persons'
    | 'workspace'
    | 'projects'
    | 'leave'
    | 'openProject'
    | 'machines'
    | 'machinePreferences'
    | 'gateway'
    | 'settings'
    | 'preferences'
    | 'ownActivity'
  >,
  setAgentMode: SetMode,
  agent: Pick<AgentService, 'state'>,
): Handlers<typeof projectCalls> {
  return {
    async newProject(ctx) {
      // On a server the new project gets a page of its own, which the gateway makes.
      if (gateway) return gateway.ask('create', { account: accountOf(ctx.principal) })
      const account = accountOf(ctx.principal)
      const leaving = await leave(ctx)
      const dir = await projects.make(account, version)
      try {
        return await openProject(dir, basename(dir), ctx, leaving)
      } catch (error) {
        // Asked for once more, it is to be the only one made.
        await projects.removeEmpty(dir, account)
        throw error
      }
    },
    async openProject(given, missing, ctx) {
      const dir = resolve(await jailed(ctx.principal, given, true))
      if (missing === undefined) return openProject(dir, basename(dir), ctx)
      const account = accountOf(ctx.principal)
      if (gateway) {
        // Its own kernel, which would be stopped, is this one, still to answer the page.
        if (await projects.isOpen(missing)) throw new KernelError('refused', '先打开其他项目')
        return gateway.ask('open', { account, dir, missing: resolve(missing) })
      }
      const at = await projects.locate(resolve(missing), dir, account, version)
      return openProject(at, basename(at), ctx)
    },
    async renameProject(name, given, ctx) {
      // The open project too, which on a server may be one only shared with the person: its owner names it.
      if (given === undefined) ownersOnly(ctx.principal, '重命名这个项目')
      const dir = await jailed(ctx.principal, given ?? current().project.dir)
      if (given !== undefined && !(await projects.isOpen(dir))) {
        // Another kernel of a server's may have it open, and its next save would write the old name back.
        if (gateway) {
          await gateway.ask('rename', { account: accountOf(ctx.principal), dir, name })
          return
        }
        await projects.other(dir, version, { rename: name })
        return
      }
      if (given !== undefined) ownersOnly(ctx.principal, '重命名这个项目')
      const s = current()
      s.project.name = name
      await s.project.save(s.bus.document)
      if (gateway) await gateway.ask('renamed', { name })
      else await projects.named({ [await projects.shownDir(s.project.dir)]: name }, accountOf(ctx.principal))
    },
    async moveProjects(given, ctx) {
      const folder = await jailed(ctx.principal, given)
      const account = accountOf(ctx.principal)
      // The kernel's projects folder is its owner's; anyone else's is theirs to keep.
      if (account === OWNER) workspace.projects = folder
      const before = persons.get(account).projects
      await persons.patch(account, { projects: folder })
      await ownActivity.record(ctx.principal, [ownActivity.change('projects', before, folder)])
      return folder
    },
    relocateProjects: async (dirs, folder, ctx) =>
      projects.relocate(
        await Promise.all(dirs.map((dir) => jailed(ctx.principal, dir))),
        await jailed(ctx.principal, folder),
        accountOf(ctx.principal),
      ),
    listProjects: (ctx) => projects.list(accountOf(ctx.principal)),
    projectsIn: async (folder, ctx) => projects.projectsIn(await jailed(ctx.principal, folder)),
    trashProject: async (dir, ctx) => projects.trash(await jailed(ctx.principal, dir), accountOf(ctx.principal)),
    restoreProject: (batch, ctx) => projects.restore(batch, accountOf(ctx.principal)),
    forgetProject: (dir, ctx) => projects.forget(dir, accountOf(ctx.principal)),
    installs: () => prefs.value.installs?.findLast((i) => i.version !== version) ?? null,
    async saveSettings(next, ctx) {
      const account = accountOf(ctx.principal)
      const before = settings(account)
      await persons.patch(account, { settings: next })
      await ownActivity.record(ctx.principal, ownActivity.changes({ ...before }, next, 'new.'))
    },
    async savePreferences(patch, ctx) {
      // Some are the machine's and change it for everyone, so only a principal who may change the machine changes them;
      // from anyone else they are left out rather than refuse the person's own.
      if (ctx.principal?.kind === 'agent' && (patch.remoteMachines !== undefined || patch.pluginsNoticed !== undefined))
        requireScope(ctx.principal, 'admin')
      const now = machinePreferences()
      const { remoteMachines = now.remoteMachines, pluginsNoticed = now.pluginsNoticed, agentMode, ...own } = patch
      const machine = { remoteMachines, pluginsNoticed }
      const changes =
        refusal(ctx.principal, 'admin') === null && !(remoteMachines === now.remoteMachines && pluginsNoticed === now.pluginsNoticed)
      const account = accountOf(ctx.principal)
      const before = preferences(account)
      // The model picker pins the provider it is showing: with an automatic provider a turn ignores a named model.
      if (own.agent?.model && !own.agent.provider) {
        let provider = own.agent.provider === null ? null : before.agent.provider
        if (provider === null) {
          const shown = (await agent.state(account)).providers.find((p) => p.loggedIn !== null)
          if (!shown?.models.includes(own.agent.model))
            throw new KernelError(
              'refused',
              'Choose a model from the current provider or give agent.provider with agent.model. See agentState in read_app.',
            )
          provider = shown.id
        }
        own.agent = { ...own.agent, provider }
      }
      const save = async () => {
        if (agentMode && !equal(agentMode, before.agentMode)) {
          const { is, until } = agentMode
          await setAgentMode(ctx.principal, { agent: BUILTIN, mode: is, here: false, ...(until === undefined ? {} : { until }) })
        }
        // Before the person's own, which has their pages told of both.
        if (changes) await prefs.update({ machine })
        await persons.patch(account, { preferences: own })
        // Activity compares the whole agent group and stores the list of disabled animations for undo.
        const recorded = { ...own, ...(changes ? machine : {}) }
        if (own.agent) recorded.agent = withPreferences(before, { agent: own.agent }).agent
        if (own.still && !Array.isArray(own.still)) recorded.still = withPreferences(before, { still: own.still }).still
        await ownActivity.record(ctx.principal, ownActivity.changes({ ...before }, recorded))
      }
      if (ctx.agent && changes && remoteMachines && !now.remoteMachines) return machines.enable(ctx.agent, save)
      await save()
      if (changes) await machines.sync()
    },
  }
}
