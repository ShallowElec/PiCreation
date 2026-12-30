/** Going between the pages of a film, 画布, 剧本, 分镜 and 剪辑, and the project page all projects are on. */
import { bringIntoSight, failed } from './actions'
import { stayed } from './modal'
import { CANVAS } from './places/places'
import { shotSelection } from './state/workspace'
import { holds, type State, type Store, type Workspace } from './store'

export interface Target {
  /** The page; left out, the canvas. */
  workspace?: Workspace
  /** The project page, which gives way to the canvas again. */
  home?: boolean
  /** The shot selected there (`chooseShot`); left out, the one selected now stays so. */
  shot?: string | null
  /** A passage to select in the current draft, only if the same words are still there. */
  passage?: Extract<State['scriptJump'], { text: string }>
  /** A particular clip of the shot, retained on the way back from the board. */
  clip?: string
  /** Where a script begun on the canvas puts its cards. */
  storyAt?: State['storyAt']
  /** Start an empty board with a single editable shot. */
  firstShot?: boolean
  /** Open this step in the picture editor on arrival. */
  edit?: State['editNode']
  /** The card the canvas goes to and selects. */
  card?: string
  /** The cards the canvas selects. */
  cards?: readonly string[]
  /** What the canvas brings into sight as a whole. */
  sight?: readonly string[]
}

type Shortcut = NonNullable<State['homeAction']> | 'edit' | 'agent'

/** Shortcuts open editors on the loaded project. Only the editor's own submit action starts work. */
export function startFromHome(store: Store, action?: Shortcut): void {
  if (!action) return goTo(store, { workspace: store.state.workspace })
  if (action !== 'edit' && !holds(store.state, 'edit')) return
  const workspace = action === 'image' || action === 'video' || action === 'agent' ? 'canvas' : action
  open(store, { workspace }, action)
}

const isStory = (page: Workspace) => page === 'script' || page === 'board'

/**
 * Goes to a page at once: what is not saved yet waits with the film's one writer (`film/project.ts`), which outlives the
 * page it was made on. From a place it goes there too, unless a page of the place keeps the window (`stayed`). 剧本 and 分镜 are one editor, which keeps where its cards go as it turns from one to the other.
 */
export function goTo(store: Store, target: Target): void {
  open(store, target)
}

function open(store: Store, target: Target, action?: Shortcut): void {
  const away = store.state.place.place !== 'canvas'
  if (away && stayed()) return
  const { workspace = 'canvas', home = false, shot, card, cards, sight, edit } = target
  const turns = !home && !store.state.home && isStory(workspace) && isStory(store.state.workspace)
  // Publish the destination and its selection together. Only the last destination owns outstanding reveal requests.
  store.set({
    workspace,
    home,
    ...(away && { place: CANVAS }),
    homeAction: action === 'agent' || action === 'edit' ? null : (action ?? null),
    ...(action && { openAgent: action === 'agent' }),
    exportDialog: null,
    scriptJump: !home && workspace === 'script' ? (target.passage ?? (shot ? { shot } : null)) : null,
    ...((home || workspace !== 'edit') && { agentSeek: null }),
    storyAt: target.storyAt ?? (turns ? store.state.storyAt : null),
    firstShot: target.firstShot ?? false,
    showNode: card ?? null,
    editNode: edit ?? null,
    bringIntoSight: null,
    ...((cards || shot !== undefined) && shotSelection(store.state, shot ?? null, target.clip)),
    ...(cards && { selected: new Set(cards) }),
  })
  if (sight?.length) void bringIntoSight(store, sight).catch(failed)
}
