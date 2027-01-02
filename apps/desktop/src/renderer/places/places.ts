/**
 * Where the window is: on the canvas, or in one of the places beside it that hold what is not drawing (the model
 * library, the engines and platforms, the plugins, 活动, the settings, on a server its owner's 成员, and in the desktop app
 * the servers the window can move to, chrome/servers/Servers.tsx; that and 活动, activity/Activity.tsx, hold no sections and lay out their own page).
 * Each of the app's and the plugins' settings sections (chrome/settings/sections.ts) belongs to one place, which shows
 * it as a page of its own; a plugin's belong to 插件, with the rest of what the plugin brings.
 */
import type { PersonalForm } from '@picreation/kernel/shared/view'
import type { Store } from '../store'

type Place = 'canvas' | 'models' | 'engines' | 'plugins' | 'settings' | 'members' | 'servers' | 'activity'
export type Away = Exclude<Place, 'canvas'>

export interface Where {
  place: Place
  /** The section shown; absent, or one the place does not hold, shows the place's first. */
  section?: string
  /** A plugin whose own page 插件 shows, as a model needing its key asks. */
  plugin?: string
  /** A setting the section scrolls to and marks, as a search's result names it (chrome/settings/settingsIndex.ts). */
  setting?: string
  /** What the 模型库 searches for as it opens, as a message that names a model leads to it. */
  search?: string
  /** The exact model to open among those results when the picker knows its library id. */
  model?: string
  /** A model page's address the 模型库's 获取模型 tab reads as it opens, as a missing model's source leads to it. */
  page?: string
  /** The job or request to point out to the server owner, not to act on. */
  row?: string
  /** A suggestion for the person to review, never the result of submitting the form. */
  form?: PersonalForm
  /** An entry of the task 活动 shows, as 每一步 leads to it. */
  entry?: string
  /** The one source the log shows as it opens, as an error leads to the lines of what it came from (the log's `source`). */
  log?: string
  /**
   * Where 返回 and Escape go instead of the canvas or the place's list, as a settings search's result in another place
   * goes back to the search; going on from the page drops it.
   */
  from?: Where
}

export const CANVAS: Where = { place: 'canvas' }

/** Each place's name, as its page heading and its entry in the sidebar say it. */
export const PLACE_NAMES: Record<Away, string> = {
  models: '模型库',
  engines: '引擎与平台',
  plugins: '插件',
  settings: '设置',
  members: '成员',
  servers: '服务器',
  activity: '活动',
}

/** The sections that live outside settings, by id; every other one, a plugin's too, is a setting. */
const HOMES = new Map<string, Away>([
  ['models', 'models'],
  ['downloads', 'models'],
  ['sites', 'models'],
  ['engine', 'engines'],
  ['plugins', 'plugins'],
  ['catalog', 'plugins'],
  ['members', 'members'],
  ['queue', 'members'],
  ['server', 'members'],
])

// A plugin's section is named `<plugin id>.<id>`; the app's have no dot.
const placeOf = (section: string): Away => HOMES.get(section) ?? (section.includes('.') ? 'plugins' : 'settings')

/** The places whose sections are tabs over one wide page, as the 模型库 needs its width for a grid, not a list beside it. */
export const TABBED: ReadonlySet<Away> = new Set(['models'])

/** Where opening `section` goes: its place, at it. */
export const placeAt = (section: string, plugin?: string): Where => ({
  place: placeOf(section),
  section,
  ...(plugin !== undefined && { plugin }),
})

/**
 * Opens `to` as a link from the canvas or from one place into another does: its page offers 返回 to where the window
 * was (`Where.from`), which finds the canvas with its camera and selection as they were, as the canvas stays mounted
 * under the places (Stage.tsx). A link within one place keeps the way back the place had. A settings search left
 * showing is over, so settings, opened by this link or later, show their sections rather than its old results.
 */
export function jump(store: Store, to: Where): void {
  const here = store.state.place
  const from = here.place === to.place ? here.from : here
  store.set({ place: from ? { ...to, from } : to, settingsQuery: '' })
}

/** Opening `place` again, as its entry in the sidebar does: at the section it showed last, or its first. */
const reopen = (place: Away, last: Partial<Record<Away, string>>): Where => {
  const section = last[place]
  return section === undefined ? { place } : { place, section }
}

/** Opens `place` as its entry in the sidebar does; the 模型库's tab is saved too, so the first visit after a restart opens where the last one left it. */
export function openPlace(store: Store, place: Away): void {
  store.set({ place: reopen(place, { models: store.state.preferences.modelsTab, ...store.state.lastSection }) })
}

/** The sections `where` holds, in their order, and the one it shows; none for the canvas or a place left empty. */
export function sectionsAt<S extends { id: string }>(where: Where, sections: readonly S[]): { list: S[]; current: S | undefined } {
  const list = where.place === 'canvas' ? [] : sections.filter((s) => placeOf(s.id) === where.place)
  return { list, current: list.find((s) => s.id === where.section) ?? list[0] }
}
