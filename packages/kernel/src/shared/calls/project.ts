/** Calls that open, name, place, list and trash projects, say which app version ran before, and save what the user likes. */
import { z } from 'zod'
import type { Install, MovedProject, Navigation, ProjectSummary } from '../api'
import { preferencesPatchSchema, settingsSchema } from '../prefs'
import { absolutePath, call, type CallTable } from '../rpc'

/**
 * A project in the trash: `<name>-<yyyymmddHHMMss>` in UTC, with `-<n>` when two of one name were trashed in one
 * second. No separator, so a batch can only name a folder in the trash.
 */
export const TRASH_BATCH = /^([^/\\]+)-(\d{14})(?:-\d+)?$/

export const NEW_PROJECT = '未命名项目'

/** A name a new project is given, `未命名项目` or `未命名项目 2`…, which renaming the project replaces. */
export const UNTITLED = new RegExp(`^${NEW_PROJECT}( \\d+)?$`)

export const projectCalls = {
  /** Opens a new project; pages hear `project` and load it, or on a server the page goes to the address answered. */
  newProject: call('own').returns<Navigation | null>({
    title: '新建项目',
    at: 'projects',
    risks: ['interrupt'],
    undo: 'none',
    note: '当前项目随即关闭',
  }),
  /**
   * Opens the project in `dir`, making one there when the folder holds none and is not on the list, and refuses a
   * folder that is not there; pages hear `project` and load it, or on a server the page goes to the address answered.
   * `missing` is the listed project whose folder is gone and which the person says is in `dir` now: `dir` has to hold
   * a project, and the list, the project's share links, the people it is shared with and the runs kept for it follow it
   * there. When it is back where it was, that is opened instead; and when `dir` is another project of the list, that
   * one is opened and `missing` stays listed.
   */
  openProject: call('own', absolutePath('项目文件夹'), absolutePath('项目文件夹').optional()).returns<Navigation | null>({
    title: '打开项目',
    at: 'projects',
    risks: ['interrupt'],
    undo: 'again',
    note: '当前项目随即关闭',
  }),
  /** Renames the project in `dir`, the open one without it. */
  renameProject: call('own', z.string().trim().min(1, 'a project needs a name'), absolutePath('项目文件夹').optional()).returns({
    title: '重命名项目',
    at: 'projects',
    risks: [],
    undo: 'again',
  }),
  /**
   * Makes new projects in `dir` from now on; returns it. Whatever would put a project in it while it is gone is refused
   * with `folder-gone`: only the app's own projects folder is made.
   */
  moveProjects: call('own', absolutePath('项目位置')).returns<string>({
    title: '更改项目位置',
    at: 'settings',
    risks: [],
    undo: 'again',
    note: '已有项目保留在原位置',
  }),
  /**
   * Moves the projects in `dirs` into `folder`, each under its own folder name or one free there, and answers where each
   * went; the open project and one another kernel has open stay where they are. Not on a server.
   */
  relocateProjects: call('own', z.array(absolutePath('项目文件夹')).min(1), absolutePath('项目位置')).returns<MovedProject[]>({
    title: '移动项目',
    at: 'settings',
    risks: [],
    undo: 'again',
  }),
  /** Every project in the projects folder and every one opened from elsewhere, those opened last first. */
  listProjects: call('own').returns<ProjectSummary[]>({ title: '项目列表', at: 'projects', risks: [], undo: 'look' }),
  /** The folders of the projects in `folder`, as the projects folder's are found: in the one it was before, say. */
  projectsIn: call('own', absolutePath('项目位置')).returns<string[]>({
    plumbing: 'Counts the projects left in the former folder',
    of: 'relocateProjects',
  }),
  /** Moves a project in the projects folder, not the open one, to its trash; `batch` brings it back. */
  trashProject: call('own', absolutePath('项目文件夹')).returns<{ batch: string }>({
    title: '删除项目',
    at: 'projects',
    risks: ['interrupt'],
    undo: { by: 'restoreProject' },
    note: '移到回收站；在服务器上，正在使用它的成员会退出',
  }),
  /** Moves a trashed project back, under another name when its own was taken since. */
  restoreProject: call('own', z.string().regex(TRASH_BATCH, '回收站里没有这个项目')).returns({
    title: '恢复项目',
    at: 'projects',
    risks: [],
    undo: { by: 'trashProject' },
  }),
  /** Leaves a project out of those opened last, without touching its folder. */
  forgetProject: call('own', absolutePath('项目文件夹')).returns({
    title: '从列表移除',
    at: 'projects',
    risks: ['rights', 'interrupt'],
    undo: 'none',
    note: '项目的文件夹保留在原处；在服务器上，共享给成员的权限会一并失去，正在使用的人会退出',
  }),
  /** The app version run before this one, with the project format it wrote; null when no other ran here. */
  installs: call('view').returns<Install | null>({ plumbing: 'Which version ran before, for its notice' }),
  /** Changes the defaults for new pictures named and leaves the others as they are, as `savePreferences` does. */
  saveSettings: call('own', settingsSchema.partial()).returns({ title: '更改新图片的默认参数', at: 'settings', risks: [], undo: 'again' }),
  /**
   * Changes the preferences named and leaves the others as they are, of `taskModels` the tasks named, null for one taken
   * back; the person's pages hear all of them on `person`, and again as they were when they could not be kept.
   */
  savePreferences: call('own', preferencesPatchSchema).returns({ title: '更改偏好设置', at: 'settings', risks: 'fields', undo: 'again' }),
} satisfies CallTable
