/**
 * Between the shell and the button and the menu on a model site's page. Apart from shell.ts and siteBar.ts so that the
 * preloads share no module: a sandboxed preload cannot load a chunk the build would split off for several.
 */
export const siteChannels = {
  /** To the page: whether it is a model's page that can be installed. */
  model: 'site:model',
  /** To the page: why its lookup failed, shown in the button's place. */
  problem: 'site:problem',
  /** To the page: how handing a file over goes (`SiteNote`). */
  note: 'site:note',
  /** From the page, invoked: the button was pressed; answers the menu of what the page offers, or null. */
  menu: 'site:menu',
  /** From the page: the menu's item of this id was picked. */
  pick: 'site:pick',
} as const

/** How handing a file over goes: under way, done, or failed, each in a word on the button. */
export interface SiteNote {
  text: string
  state: 'busy' | 'done' | 'failed'
}

/** One thing to install from the menu: a group, a file or an example, by an id the shell made. */
interface SiteMenuItem {
  id: string
  label: string
  /** Its figures, each a chip of its own: how many files, how big. */
  facts: string[]
  /** It is in the library already. */
  have?: boolean
}

/** What a model's page offers, as its menu lists it: the model's name, then each kind of thing under its heading. */
export interface SiteMenu {
  title: string
  sections: { heading: string; items: SiteMenuItem[] }[]
}
