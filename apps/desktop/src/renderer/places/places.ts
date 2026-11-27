/**
 * Where the window is: on the canvas, or in one of the places beside it that hold what is not drawing (the model
 * library, the engines and platforms, the plugins, the settings). Each of the app's and the plugins' settings sections
 * (chrome/settings/sections.ts) belongs to one place, which shows it as a page of its own.
 */

type Place = 'canvas' | 'models' | 'engines' | 'plugins' | 'settings'
export type Away = Exclude<Place, 'canvas'>

export interface Where {
  place: Place
  /** The section shown; absent, or one the place does not hold, shows the place's first. */
  section?: string
  /** A plugin whose settings the section shows unfolded, as a model needing its key asks. */
  plugin?: string
}

export const CANVAS: Where = { place: 'canvas' }

/** Each place's name, as its page heading and its ✦ icon say it. */
export const PLACE_NAMES: Record<Away, string> = { models: '模型库', engines: '引擎与平台', plugins: '插件', settings: '设置' }

/** The sections that live outside settings, by id; every other one, a plugin's too, is a setting. */
const HOMES = new Map<string, Away>([
  ['models', 'models'],
  ['downloads', 'models'],
  ['sites', 'models'],
  ['engine', 'engines'],
  ['components', 'engines'],
  ['plugins', 'plugins'],
  ['external-agents', 'plugins'],
])

const placeOf = (section: string): Away => HOMES.get(section) ?? 'settings'

/** Where opening `section` goes: its place, at it. */
export const placeAt = (section: string, plugin?: string): Where => ({
  place: placeOf(section),
  section,
  ...(plugin !== undefined && { plugin }),
})

/** The sections `where` holds, in their order, and the one it shows; none for the canvas or a place left empty. */
export function sectionsAt<S extends { id: string }>(where: Where, sections: readonly S[]): { list: S[]; current: S | undefined } {
  const list = where.place === 'canvas' ? [] : sections.filter((s) => placeOf(s.id) === where.place)
  return { list, current: list.find((s) => s.id === where.section) ?? list[0] }
}
