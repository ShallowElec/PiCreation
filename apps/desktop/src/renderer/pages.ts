/** Going between the pages of a film, 画布, 剧本, 分镜 and 剪辑, and the project page all projects are on. */
import { useLayoutEffect } from 'react'
import { UNTITLED } from '@picreation/kernel/shared/calls/project'
import { bringIntoSight, failed } from './actions'
import { stayed } from './modal'
import { CANVAS } from './places/places'
import { shotSelection } from './state/workspace'
import { holds, personOf, type State, type Store, type Workspace } from './store'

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

/** What a project can start with. */
export type Start = NonNullable<State['homeAction']>

/** The page `action` starts on. */
export const pageOf = (action: Start | 'agent'): Workspace => (action === 'script' || action === 'board' ? action : 'canvas')

/** Opens an editor on the loaded project. Only the editor's own submit action starts work. */
export function startFromHome(store: Store, action: Start | 'agent'): void {
  if (holds(store.state, 'edit')) open(store, { workspace: pageOf(action) }, action)
}

/** Where a page keeps, over the reload, what the new project it opens starts with; per tab, as the reload is. */
const START_NEXT = 'picreation.startNext'

/** What the person asked for with a new project: `action`, if anything, and the words not sent yet. */
interface NextStart {
  action?: Start | undefined
  draft: string
  /** Whose the words are, as another may sign in here before a page loads. */
  by: string
  /** The address of the new project's page, on a server. */
  at?: string | undefined
}

/** Has the page that loads next, with a new project open, start with `action`, and with what is typed for the assistant. */
export function startNext({ state }: Store, action?: Start, at?: string): void {
  const next: NextStart = { action, draft: state.agentDraft, by: personOf(state), at }
  // The project is made by now, so the page goes to it even so.
  try {
    sessionStorage.setItem(START_NEXT, JSON.stringify(next))
  } catch (error) {
    console.error('[pages] what the new project starts with could not be kept for its page:', error)
  }
}

/**
 * Starts with what the page before this one was asked for, once, and has the words stand unsent in 问小派. Another project
 * may have opened instead, as when the new one's page did not load: neither is for it. A single-user kernel does not say
 * which project it made, so there a new one is told by its name and by holding nothing.
 */
export function startAsked(store: Store): void {
  let next: NextStart | null = null
  try {
    next = JSON.parse(sessionStorage.getItem(START_NEXT) ?? 'null') as NextStart | null
    sessionStorage.removeItem(START_NEXT)
  } catch (error) {
    console.error('[pages] what this project starts with could not be read:', error)
  }
  if (!next || next.by !== personOf(store.state)) return
  const { project, doc } = store.state
  if ((next.at && next.at !== location.pathname) || !UNTITLED.test(project.name) || Object.keys(doc.nodes).length) return
  store.set({ agentDraft: next.draft })
  if (next.action) startFromHome(store, next.action)
  // An earlier project in its folder may have been left on another page.
  else goTo(store, {})
}

const isStory = (page: Workspace) => page === 'script' || page === 'board'

/**
 * Goes to a page at once: what is not saved yet waits with the film's one writer (`film/project.ts`), which outlives the
 * page it was made on. From a place it goes there too, unless a page of the place keeps the window (`stayed`). 剧本 and 分镜 are one editor, which keeps where its cards go as it turns from one to the other.
 */
export function goTo(store: Store, target: Target): void {
  if (target.workspace === store.state.workspace && !target.home) open(store, target)
  else leave(() => open(store, target))
}

/** What the page shown asks before it is left, while something on it would end with it. */
let asks: ((go: () => void) => void) | undefined

/** Goes on with `go`, which takes the page shown or the episode open on it away, once nothing would be lost by it. */
export function leave(go: () => void): void {
  if (asks) asks(go)
  else go()
}

export function useAskToLeave(ask: (go: () => void) => void): void {
  useLayoutEffect(() => {
    asks = ask
    return () => {
      asks = undefined
    }
  })
}

function open(store: Store, target: Target, action?: Start | 'agent'): void {
  const away = store.state.place.place !== 'canvas'
  if (away && stayed()) return
  const { workspace = 'canvas', home = false, shot, card, cards, sight, edit } = target
  const turns = !home && !store.state.home && isStory(workspace) && isStory(store.state.workspace)
  // Publish the destination and its selection together. Only the last destination owns outstanding reveal requests.
  store.set({
    workspace,
    home,
    ...(away && { place: CANVAS }),
    homeAction: action === 'agent' ? null : (action ?? null),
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
