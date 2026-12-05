/**
 * Where each entry of the ✦ row (menu `star.row`) goes on the 2D canvas (the `canvas2d` preference), which splits the
 * one row into clusters around the canvas: the tool rail's finding group and its history group, the rail's ⋯ menu, the
 * ✦'s places, the project at the top left and the people at the top right. The camera's history and the view are the
 * zoom pill's menu, the model sites a tab of 模型库 and the log a part of 引擎与平台, so those leave the row (`none`). Anything not listed, every
 * plugin's entry with it, goes to ⋯, so no entry is ever left without a place.
 */
import type { AppCommand } from '@picreation/kernel/shared/appContributions'

export type Home = 'find' | 'history' | 'more' | 'places' | 'project' | 'people' | 'none'

const HOMES: Partial<Record<AppCommand | 'update', Home>> = {
  library: 'project',
  undo: 'history',
  redo: 'history',
  back: 'none',
  forward: 'none',
  zoomMenu: 'none',
  sites: 'none',
  logs: 'none',
  search: 'find',
  agent: 'find',
  onlyLiked: 'find',
  queue: 'find',
  models: 'places',
  engines: 'places',
  plugins: 'places',
  settings: 'places',
  members: 'places',
  servers: 'places',
  update: 'places',
  presence: 'people',
}

/** The home of the row's entry `key`: an app command's bare id, `update`, or a plugin command's `<plugin>.<id>`. */
export const homeOf = (key: string): Home => (key.includes('.') ? 'more' : (HOMES[key as AppCommand] ?? 'more'))
