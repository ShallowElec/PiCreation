/** Where on the project's pages a person sees what an undo or a redo changed. */
import { equal, type NodeRecord, type ProjectDocument } from '@picreation/core'
import { activeCut, activeEpisode, filmPlace, openFilm, readFilm, type FilmPlace } from '@picreation/kernel/shared/film'
import { followCut } from '@picreation/kernel/shared/followCut'
import { hasPanel } from '../panels'
import type { State, Workspace } from '../store'

/** The pages that show a change, the first the one to go to for it, and the episode and cut to have open there. */
export interface Spot {
  pages: readonly [Workspace, ...Workspace[]]
  episode?: string
  cut?: string | undefined
  /**
   * It may not have shown on any of `pages`, so the person is told even there: nothing differs, as when a change was undone
   * before the page heard of it, or it is in a panel that is closed.
   */
  isUnsure?: boolean
}

type Pages = Spot['pages']

/** 剧本 lists the shots beside its text; 分镜 shows them under the title and has no text. */
function storyPages(id: string, before: ProjectDocument, doc: ProjectDocument): Pages {
  const read = ({ nodes }: ProjectDocument) => ({ title: '', script: '', shots: [], ...nodes[id]?.params })
  const [was, now] = [read(before), read(doc)]
  // A cut follows the shots, so 剪辑 may have shown what nothing tells of.
  if (equal(was, now)) return ['script', 'board', 'edit']
  if (was.script === now.script) return equal(was.shots, now.shots) ? ['script', 'board'] : ['board', 'script']
  return equal(was.shots, now.shots) && was.title === now.title ? ['script'] : ['script', 'board']
}

/** Whether `id` only lies elsewhere: 剧本 and 分镜 show what the cards of their shots hold, not where they are. */
const isMoved = (was: NodeRecord | undefined, now: NodeRecord | undefined) =>
  !!was && !!now && equal({ ...was, position: now.position }, now)

/**
 * Where what changed in the nodes `ids` from `before` to the page's document shows, in their order, and whether the page
 * the person is on shows any of it. None of them named is a change of lines alone, which only the canvas draws.
 */
export function changedAt(state: State, before: ProjectDocument, ids: readonly string[]): { spots: Spot[]; seen: boolean } {
  const { doc, opened, workspace, backend } = state
  const [was, now] = [openFilm(readFilm(before.nodes).film, opened), openFilm(readFilm(doc.nodes).film, opened)]
  const [old, open] = [activeEpisode(was), activeEpisode(now)]
  const isSame = (id: string) => equal(before.nodes[id], doc.nodes[id])
  const isSeries = was.episodes.length > 1 || now.episodes.length > 1

  /** 分镜 has the settings of its shots, and any page has them in 设定与素材 while that is open. */
  const showsSetting = (id: string | undefined) =>
    hasPanel(state, 'left') ||
    (workspace === 'board' && [old, open].some(({ shots }) => shots.some((s) => s.references.some((r) => r.entityId === id))))

  const pagesOf = ({ type }: FilmPlace, id: string): Pages => {
    switch (type) {
      case 'story':
        return storyPages(id, before, doc)
      case 'story-version':
      case 'suggestion':
      case 'story-request':
        return ['script']
      case 'shot':
        return ['board', 'script', ...(isSame(id) ? (['edit'] as const) : [])]
      case 'episode':
        // The page's head names the open one of several, on the canvas too.
        return ['script', 'board', 'edit', ...(isSeries ? (['canvas'] as const) : [])]
      case 'entity':
      case 'material':
        // 设定与素材 opens beside every page, so no page is the one to go to.
        return [workspace]
      case 'cut':
      case 'review':
      case 'export':
      case 'preference':
        return ['edit']
    }
  }

  const spotOf = (id: string): Spot => {
    const place = filmPlace(id)
    if (!place) {
      const [had, has] = [before.nodes[id], doc.nodes[id]]
      if (isSame(id)) return { pages: ['canvas', 'board', 'script', 'edit'], isUnsure: true }
      const shot = (has ?? had)?.params['shotId']
      const isShown = open.story.shots.some((s) => s.id === shot) && !isMoved(had, has)
      return { pages: isShown ? ['canvas', 'board', 'script'] : ['canvas'] }
    }
    const pages = pagesOf(place, id)
    if (place.type === 'entity' || place.type === 'material') return { pages, isUnsure: !showsSetting(place.item) }
    // What was in an episode that is gone shows by that being gone.
    const episode = now.episodes.find((e) => e.id === place.episode)
    if (!episode) return { pages: place.episode === undefined ? pages : pagesOf({ type: 'episode' }, id) }
    // A comment or an export is of a cut too, which its record names.
    const cut = place.type === 'cut' ? place.item : (doc.nodes[id] ?? before.nodes[id])?.params['cutId']
    return { pages, episode: episode.id, cut: episode.cuts.find((c) => c.id === cut)?.id, isUnsure: isSame(id) }
  }

  const spots: Spot[] = ids.length ? ids.map(spotOf) : [{ pages: ['canvas'] }]
  const isOpen = ({ pages, episode, cut = open.activeCut, isUnsure }: Spot) =>
    !isUnsure && pages.includes(workspace) && (episode === undefined || (episode === open.id && cut === open.activeCut))
  // A cut plays what the storyboard and the cards hold, so it can show a change of those.
  const replays = () =>
    old.id === open.id &&
    old.activeCut === open.activeCut &&
    !equal(followCut(before, old, activeCut(old), backend), followCut(doc, open, activeCut(open), backend))
  return { spots, seen: spots.some(isOpen) || (workspace === 'edit' && replays()) }
}
