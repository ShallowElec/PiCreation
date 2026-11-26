/**
 * Between the shell and the button a model site's window shows on a model's page. Apart from shell.ts so that the two
 * preloads share no module: a sandboxed preload cannot load a chunk the build would split off for both.
 */
export const siteChannels = {
  /** To the page: whether it is a model's page that can be installed. */
  model: 'site:model',
  /** To the page: why its lookup failed, shown in the button's place. */
  problem: 'site:problem',
  /** To the page: a word on how installing went. */
  note: 'site:note',
  /** From the page: the button was pressed. */
  install: 'site:install',
} as const
