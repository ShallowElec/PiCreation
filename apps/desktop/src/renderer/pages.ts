/** Going between the pages of a film, 画布, 剧本, 分镜 and 剪辑, and the project page all projects are on. */
import { bringIntoSight, failed } from './actions'
import { chooseShot, holds, type State, type Store, type Workspace } from './store'

export interface Target {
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

/** Shortcuts open editors on the loaded project. Only the editor's own submit action starts work. */
export function startFromHome(store: Store, action: NonNullable<State['homeAction']> | 'edit' | 'agent'): void {
  if (action !== 'edit' && !holds(store.state, 'edit')) return
  store.set({
    home: false,
    workspace: action === 'image' || action === 'video' || action === 'agent' ? 'canvas' : action,
    homeAction: action === 'agent' || action === 'edit' ? null : action,
    openAgent: action === 'agent',
  })
}

const isStory = (page: Workspace) => page === 'script' || page === 'board'

/**
 * Goes to a page at once: what is not saved yet waits with the film's one writer (`film/project.ts`), which outlives the
 * page it was made on. 剧本 and 分镜 are one editor, which keeps where its cards go as it turns from one to the other.
 */
export function goTo(store: Store, { workspace = 'canvas', home = false, shot, card, cards, sight }: Target): void {
  const turns = !home && isStory(workspace) && isStory(store.state.workspace)
  if (cards || shot !== undefined) chooseShot(store, shot ?? null)
  // All at once: the canvas takes its selection from here as it opens.
  store.set({
    workspace,
    home,
    homeAction: null,
    exportDialog: null,
    ...(!turns && { storyAt: null }),
    ...(card !== undefined && { showNode: card }),
    ...(cards && { selected: new Set(cards) }),
  })
  if (sight?.length) void bringIntoSight(store, sight).catch(failed)
}
