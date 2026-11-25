/** Calls that open, name and place projects, and save what the user likes. */
import { z } from 'zod'
import { preferencesSchema, settingsSchema } from '../prefs'
import { absolutePath, call, type CallTable } from '../rpc'

export const projectCalls = {
  /** Opens a new project; pages hear `project` and load it. */
  newProject: call().returns(),
  /** Opens the project in `dir`, making one there when it has none; pages hear `project` and load it. */
  openProject: call(absolutePath('项目文件夹')).returns(),
  renameProject: call(z.string().trim().min(1, 'a project needs a name')).returns(),
  /** Makes new projects in `dir` from now on; returns it. */
  moveProjects: call(absolutePath('项目位置')).returns<string>(),
  saveSettings: call(settingsSchema).returns(),
  savePreferences: call(preferencesSchema).returns(),
} satisfies CallTable
