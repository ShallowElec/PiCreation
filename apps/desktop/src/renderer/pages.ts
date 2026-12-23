/** Going between the pages of a film, 画布, 剧本, 分镜 and 剪辑, and the project page all projects are on. */
import { bringIntoSight, failed } from './actions'
import { allSaved } from './actions/commands'
import { chooseShot, holds, type Store, type Workspace } from './store'

interface Target {
  /** The page; left out, the canvas. */
  workspace?: Workspace
  /** The project page, which gives way to the canvas again. */
  home?: boolean
  /** The shot selected there (`chooseShot`); left out, the one selected now stays so. */
  shot?: string | null
  /** The card the canvas goes to and selects. */
  card?: string
  /** The cards the canvas selects. */
  cards?: readonly string[]
  /** What the canvas brings into sight as a whole. */
  sight?: readonly string[]
}

const isStory = (page: Workspace) => page === 'script' || page === 'board'

/**
 * Goes to a page once everything on this one is saved; resolves with whether it went. 剧本 and 分镜 are one editor, which
 * keeps what waits, and where its cards go, as it turns from one to the other. Who may not edit has nothing to save.
 */
export async function goTo(store: Store, { workspace = 'canvas', home = false, shot, card, cards, sight }: Target): Promise<boolean> {
  const turns = !home && isStory(workspace) && isStory(store.state.workspace)
  if (!turns && holds(store.state, 'edit') && !(await allSaved('切换'))) return false
  if (cards || shot !== undefined) chooseShot(store, shot ?? null)
  // All at once: the canvas takes its selection from here as it opens.
  store.set({
    workspace,
    home,
    exportDialog: null,
    ...(!turns && { storyAt: null }),
    ...(card !== undefined && { showNode: card }),
    ...(cards && { selected: new Set(cards) }),
  })
  if (sight?.length) void bringIntoSight(store, sight).catch(failed)
  return true
}
