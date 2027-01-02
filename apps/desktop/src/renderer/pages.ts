/** Going between the pages of a film, 画布, 剧本, 分镜 and 剪辑, and the project page all projects are on. */
import { useLayoutEffect } from 'react'
import { UNTITLED } from '@picreation/kernel/shared/calls/project'
import { activeEpisode, filmId, openFilm, readFilm, type Opened } from '@picreation/kernel/shared/film'
import { shotShows } from '@picreation/kernel/shared/shots'
import { bringIntoSight, failed } from './actions'
import { videoDraftIssue } from './actions/image'
import { stayed } from './modal'
import { CANVAS } from './places/places'
import { shotSelection, type VideoSetup } from './state/workspace'
import { holds, personOf, shotAmong, type State, type Store, type Workspace } from './store'
import { toast } from './toast'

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
  /** The script page opens to be written on (`State.writeScript`). */
  writeScript?: boolean
  /** Start an empty board with a single editable shot. */
  firstShot?: boolean
  /** Open this step in the picture editor on arrival. */
  edit?: State['editNode']
  /** The card the canvas goes to and selects. */
  card?: string
  /** The cards the canvas selects. */
  cards?: readonly string[]
  /** Open the canvas's 图生视频 draft or its model chooser, never a run. */
  video?: NonNullable<State['draftVideo']>
  /** What the canvas brings into sight as a whole. */
  sight?: readonly string[]
  /** The episode and cuts to have open there; left out, those open now stay so. */
  opened?: Opened
  /** Where the playhead goes in the cut; null drops one still on its way. */
  seek?: State['agentSeek']
}

/** What a project can start with. */
export type Start = NonNullable<State['homeAction']>

/** The page `action` starts on. */
export const pageOf = (action: Start | 'agent'): Workspace => (action === 'script' || action === 'board' ? action : 'canvas')

/** Opens an editor on the loaded project. Only the editor's own submit action starts work. */
export function startFromHome(store: Store, action: Start | 'agent'): void {
  if (holds(store.state, 'edit')) open(store, { workspace: pageOf(action) }, action)
}

/** Select the shot's still on arrival. A later camera reveal would take the selection back from the draft. */
export function videoFromShot(store: Store, card: string, setup: VideoSetup = {}): void {
  const { state } = store
  if (state.workspace !== 'board' || !holds(state, 'edit')) return
  const episode = activeEpisode(openFilm(readFilm(state.doc.nodes).film, state.opened))
  const shot = shotAmong(state, episode.story.shots)?.id
  const shown = shot && shotShows(state.doc, shot)
  if (!shot || !shown || shown.card !== card || shown.source.kind !== 'image') return
  const issue = videoDraftIssue(state.backend, setup)
  if (issue) return void toast(issue)
  goTo(store, { shot, cards: [card], video: { ...setup, card, shot, asset: shown.source.asset } })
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

/**
 * Goes to a page at once: what is not saved yet waits with the film's one writer (`film/project.ts`), which outlives the
 * page it was made on. From a place it goes there too, unless a page of the place keeps the window (`stayed`).
 */
export function goTo(
  store: Store,
  target: Target,
  {
    around = (move) => void move(),
    agreed,
  }: {
    /** Makes the move with what belongs to it, once it is agreed to; `move` says whether it was made. */
    around?(move: () => boolean): void
    /** The person has said yes to leaving already. */
    agreed?: boolean
  } = {},
): void {
  const go = () => around(() => open(store, target))
  const what = agreed ? undefined : leaves(store.state, target)
  if (what) leave(store, go, what)
  else go()
}

/** What the person would do by a move, in the words of the question about it. */
export type Leaving = '切换版本' | '离开此页' | '撤销' | '重做'

const openAt = ({ nodes }: State['doc'], opened: Opened) => {
  const { id, activeCut } = activeEpisode(openFilm(readFilm(nodes).film, opened))
  return { id, activeCut }
}

/** What of the page shown `target` takes away: the page or its episode, or in 剪辑 the cut alone. */
function leaves({ workspace, doc, opened }: State, target: Target): Leaving | undefined {
  if (target.home || (target.workspace ?? 'canvas') !== workspace) return '离开此页'
  if (!target.opened) return undefined
  const [now, next] = [openAt(doc, opened), openAt(doc, target.opened)]
  if (now.id !== next.id) return '离开此页'
  return workspace === 'edit' && now.activeCut !== next.activeCut ? '切换版本' : undefined
}

/** What the page shown would lose by being left, and how it asks about that. */
interface Kept {
  loses(): boolean
  ask(go: () => void, what: Leaving): void
}
let kept: Kept | undefined

/** Whether the page shown has something at work or waiting that ends with it: nothing but the person may leave it then. */
export const keepsPage = (): boolean => !!kept?.loses()

/**
 * The one gate of whatever opens another cut, episode or page: goes on with `go` once nothing would be lost by it, or
 * the person agrees. The question is on the page, so a place or 导出 over it gives way first.
 */
export function leave(store: Store, go: () => void, what: Leaving = '离开此页'): void {
  if (!kept?.loses()) return go()
  if (store.state.place.place !== 'canvas' && stayed()) return
  store.set({ place: CANVAS, exportDialog: null })
  kept.ask(go, what)
}

export function useAskToLeave(page: Kept): void {
  useLayoutEffect(() => {
    kept = page
    return () => {
      kept = undefined
    }
  })
}

/**
 * Asks before the person's next undo or redo where that is of a cut: in the one open in 剪辑, or in what that plays and the
 * film around it, it changes what the job works on, or takes the version away, and for another the page turns to it
 * (`showChanged`). `go` is told whether they were asked.
 */
export async function leaveToUndo(store: Store, way: 'undo' | 'redo', go: (agreed: boolean) => Promise<void>): Promise<void> {
  if (!keepsPage()) return go(false)
  const { history, doc, opened, workspace, home, place } = store.state
  const [cuts = [], over = []] = way === 'undo' ? [history.undoCuts, history.undoOver] : [history.redoCuts, history.redoOver]
  const { id, activeCut } = openAt(doc, opened)
  const cut = filmId('cut', id, activeCut)
  const isHere = cuts.includes(cut) || (!cuts.length && over.includes(cut))
  if ((!isHere && !cuts.length) || workspace !== 'edit' || home || place.place !== 'canvas') return go(false)
  const rev = way === 'undo' ? history.undoRev : history.redoRev
  const word = way === 'undo' ? '撤销' : '重做'
  const step = () => {
    const now = store.state.history
    // Another step landed while the question was open, perhaps the job's own: it is not the one agreed to.
    if ((way === 'undo' ? now.undoRev : now.redoRev) !== rev) toast(`项目已改动，请再次${word}`)
    else void go(true).catch(failed)
  }
  leave(store, step, isHere ? word : '切换版本')
}

function open(store: Store, target: Target, action?: Start | 'agent'): boolean {
  const away = store.state.place.place !== 'canvas'
  if (away && stayed()) return false
  const { workspace = 'canvas', home = false, shot, card, cards, sight, edit } = target
  // Publish the destination and its selection together. Only the last destination owns outstanding reveal requests.
  store.set({
    workspace,
    home,
    ...(away && { place: CANVAS }),
    homeAction: action === 'agent' ? null : (action ?? null),
    ...(action && { openAgent: action === 'agent' }),
    exportDialog: null,
    scriptJump: !home && workspace === 'script' ? (target.passage ?? (shot ? { shot } : null)) : null,
    ...(target.opened && { opened: target.opened }),
    ...(target.seek !== undefined && { agentSeek: target.seek }),
    ...((home || workspace !== 'edit') && { agentSeek: null }),
    writeScript: target.writeScript ?? false,
    firstShot: target.firstShot ?? false,
    showNode: card ?? null,
    editNode: edit ?? null,
    draftVideo: target.video ?? null,
    bringIntoSight: null,
    ...((cards || shot !== undefined) && shotSelection(store.state, shot ?? null, target.clip)),
    ...(cards && { selected: new Set(cards) }),
  })
  if (sight?.length) void bringIntoSight(store, sight).catch(failed)
  return true
}
