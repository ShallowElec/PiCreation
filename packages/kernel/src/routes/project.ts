import { basename } from 'node:path'
import { jailed } from '../jail'
import type { KernelParts } from '../parts'
import type { projectCalls } from '../shared/calls/project'
import type { Handlers } from '../shared/rpc'
import { NEW_PROJECT } from '../workspace'

export function projectRoutes({
  version,
  current,
  prefs,
  workspace,
  projects,
  openProject,
  machines,
}: KernelParts): Handlers<typeof projectCalls> {
  return {
    async newProject(ctx) {
      const name = await workspace.freeName(NEW_PROJECT)
      await openProject(workspace.dirOf(name), name, ctx)
    },
    async openProject(given, ctx) {
      const dir = await jailed(ctx.principal, given, true)
      await openProject(dir, basename(dir), ctx)
    },
    async renameProject(name, given, ctx) {
      const dir = given === undefined ? undefined : await jailed(ctx.principal, given)
      if (dir !== undefined && !projects.isOpen(dir)) {
        const other = await projects.other(dir, version)
        other.name = name
        await other.save(other.document)
        return
      }
      const s = current()
      s.project.name = name
      await s.project.save(s.bus.document)
    },
    async moveProjects(given, ctx) {
      workspace.projects = await jailed(ctx.principal, given)
      await prefs.update({ projects: workspace.projects })
      return workspace.projects
    },
    listProjects: () => projects.list(),
    trashProject: async (dir, ctx) => projects.trash(await jailed(ctx.principal, dir)),
    restoreProject: (batch) => projects.restore(batch),
    forgetProject: (dir) => projects.forget(dir),
    installs: () => prefs.value.installs?.findLast((i) => i.version !== version) ?? null,
    saveSettings: (next) => prefs.update({ settings: next }),
    async savePreferences(next) {
      await prefs.update({ preferences: next })
      await machines.sync()
    },
  }
}
