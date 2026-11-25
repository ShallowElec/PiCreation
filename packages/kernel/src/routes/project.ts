import { basename } from 'node:path'
import type { KernelParts } from '../parts'
import type { projectCalls } from '../shared/calls/project'
import type { Handlers } from '../shared/rpc'

export function projectRoutes({ current, prefs, workspace, openProject }: KernelParts): Handlers<typeof projectCalls> {
  return {
    async newProject() {
      const name = await workspace.freeName()
      await openProject(workspace.dirOf(name), name)
    },
    openProject: (dir) => openProject(dir, basename(dir)),
    async renameProject(name) {
      const s = current()
      s.project.name = name
      await s.project.save(s.bus.document)
    },
    async moveProjects(dir) {
      workspace.projects = dir
      await prefs.update({ projects: workspace.projects })
      return workspace.projects
    },
    saveSettings: (next) => prefs.update({ settings: next }),
    savePreferences: (next) => prefs.update({ preferences: next }),
  }
}
