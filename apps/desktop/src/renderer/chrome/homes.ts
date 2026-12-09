/**
 * Where each entry of menu `star.row` goes in the clusters around the canvas: the tool rail's tool group, which holds
 * the ways to bring a project in while the library shows instead of the canvas's tools, its finding group and its
 * history group, the rail's ⋯ menu, the ✦'s places, the project at the top left and the people at the top right.
 * Anything not listed, every plugin's entry with it, goes to ⋯, so no entry is ever left without a place.
 */
import type { AppCommand } from '@picreation/kernel/shared/appContributions'

export type Home = 'tools' | 'find' | 'history' | 'more' | 'places' | 'project' | 'people'

const HOMES: Partial<Record<AppCommand | 'update', Home>> = {
  library: 'project',
  openElsewhere: 'tools',
  importProject: 'tools',
  undo: 'history',
  redo: 'history',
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
