/**
 * Where each entry of menu `star.row` goes: the canvas's tool rail, its ⋯ menu, the sidebar's places (entries.tsx), or
 * the header, whose own buttons undo, redo and 问小派 are. Anything not listed, every plugin's entry with it, goes to ⋯,
 * so no entry is ever left without a place.
 */
import type { AppCommand } from '@picreation/kernel/shared/appContributions'

export type Home = 'rail' | 'header' | 'more' | 'places'

const HOMES: Partial<Record<AppCommand, Home>> = {
  undo: 'header',
  redo: 'header',
  agent: 'header',
  search: 'rail',
  onlyLiked: 'rail',
  models: 'places',
  engines: 'places',
  plugins: 'places',
  activity: 'places',
  settings: 'places',
  members: 'places',
  servers: 'places',
}

/** The home of entry `key`: an app command's bare id, or a plugin command's `<plugin>.<id>`. */
export const homeOf = (key: string): Home => (key.includes('.') ? 'more' : (HOMES[key as AppCommand] ?? 'more'))
