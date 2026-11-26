/** Calls that open, name, place, list and trash projects, say which app version ran before, and save what the user likes. */
import { z } from 'zod'
import type { Install, ProjectSummary } from '../api'
import { preferencesSchema, settingsSchema } from '../prefs'
import { absolutePath, call, type CallTable } from '../rpc'

/**
 * A project in the trash: `<name>-<yyyymmddHHMMss>` in UTC, with `-<n>` when two of one name were trashed in one
 * second. No separator, so a batch can only name a folder in the trash.
 */
export const TRASH_BATCH = /^([^/\\]+)-(\d{14})(?:-\d+)?$/

export const projectCalls = {
  /** Opens a new project; pages hear `project` and load it. */
  newProject: call('manage').returns(),
  /** Opens the project in `dir`, making one there when it has none; pages hear `project` and load it. */
  openProject: call('manage', absolutePath('项目文件夹')).returns(),
  /** Renames the project in `dir`, the open one without it. */
  renameProject: call('manage', z.string().trim().min(1, 'a project needs a name'), absolutePath('项目文件夹').optional()).returns(),
  /** Makes new projects in `dir` from now on; returns it. */
  moveProjects: call('manage', absolutePath('项目位置')).returns<string>(),
  /** Every project in the projects folder and every one opened from elsewhere, those opened last first. */
  listProjects: call('manage').returns<ProjectSummary[]>(),
  /** Moves a project in the projects folder, not the open one, to its trash; `batch` brings it back. */
  trashProject: call('manage', absolutePath('项目文件夹')).returns<{ batch: string }>(),
  /** Moves a trashed project back, under another name when its own was taken since. */
  restoreProject: call('manage', z.string().regex(TRASH_BATCH, '回收站里没有这个项目')).returns(),
  /** Leaves a project out of those opened last, without touching its folder. */
  forgetProject: call('manage', absolutePath('项目文件夹')).returns(),
  /** The app version run before this one, with the project format it wrote; null when no other ran here. */
  installs: call('view').returns<Install | null>(),
  saveSettings: call('manage', settingsSchema).returns(),
  savePreferences: call('manage', preferencesSchema).returns(),
} satisfies CallTable
