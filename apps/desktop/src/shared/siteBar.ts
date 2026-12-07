/**
 * Between the shell and the bar above a model site's page. Apart from site.ts, which the page's preload loads, since a
 * sandboxed preload cannot load a chunk the build would split off for the two.
 */
export const siteBarChannels = {
  /** To the bar: where the page is and where it can go (`SiteBarState`). */
  state: 'site-bar:state',
  /** To the bar: put the caret in the address, as Ctrl+L does in a browser. */
  address: 'site-bar:address',
  /** From the bar: one of its buttons (`SiteNavigation`), or an address typed into it. */
  navigate: 'site-bar:navigate',
} as const

export type SiteNavigation = 'back' | 'forward' | 'reload' | 'stop' | 'close'

export interface SiteBarState {
  url: string
  back: boolean
  forward: boolean
  loading: boolean
}
