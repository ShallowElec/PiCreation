/**
 * Where the person is as they write to 小派: what they have selected, or the shot or moment on show. Each part is a chip
 * over the line, and a question carries what its chips say and no more (`Pointed`).
 */
import { equal } from '@picreation/core'
import { activeEpisode, openFilm, readFilm } from '@picreation/kernel/shared/film'
import { readImage, shownResult, titleAt } from '@picreation/kernel/shared/image'
import { stillOf } from '@picreation/kernel/shared/media'
import { PASSAGE_SENT, picturesPointedAt, type Pointed, type PointedPart } from '@picreation/kernel/shared/pointed'
import { cardOfShot, shotShows } from '@picreation/kernel/shared/shots'
import { shotDisplayNumber } from '@picreation/kernel/shared/storyboard'
import { providerInUse } from '../chrome/settings/Agent'
import { timecode } from '../film/assemble'
import { shotAmong, type State, type Store } from '../store'
import type { SelectionSpan } from '../storyboard/ScriptWorkspace'
import { pageTurn } from './follow'
import { momentOf, type Scope } from './promptScope'

export interface Point {
  part: PointedPart
  label: string
  /** What it is of, in a few words, where the label only counts or numbers it. */
  tip?: string
  sends: Pointed
  /** The pictures that go along with it, by their files. */
  pictures: string[]
  /** The passage as the person selected it, which may have been rewritten since. */
  drawn?: SelectionSpan
}

const TIP = 60
const briefly = (text: string) => (text.length > TIP ? `${text.slice(0, TIP)}…` : text)

const point = (part: PointedPart, label: string, sends: Pointed, tip?: string): Point => ({
  part,
  label,
  ...(tip && { tip: briefly(tip) }),
  sends,
  pictures: picturesPointedAt(sends).map(({ asset }) => asset),
})

const clock = (frame: number, fps: number) => {
  const seconds = Math.floor(frame / fps)
  return [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, '0')).join(':')
}

/** The film editor's, apart, as a box on the picture can matter where the clip selected does not. */
function inCut(scope: Scope): Point[] {
  const { episodeId, cut, at, box, range, selectedIds } = scope
  // With nothing in it there is no place in it either.
  if (![cut.clips, cut.overlays, cut.sounds, cut.captions].some((track) => track?.length)) return []
  const { id: cutId, fps } = cut
  const sends = (part: Omit<NonNullable<Pointed['cut']>, 'episodeId' | 'cutId' | 'fps'>) => ({ cut: { episodeId, cutId, fps, ...part } })
  return [
    // A box holds for the frame it is on, which then is the moment.
    box
      ? point('box', `画面选框 ${timecode(at, fps)}`, sends({ frame: at, box }))
      : point('time', `剪辑 ${clock(at, fps)}`, sends({ frame: at })),
    ...(selectedIds.length ? [point('clips', `已选 ${selectedIds.length} 项`, sends({ selectedIds }))] : []),
    ...(range ? [point('range', `选段 ${timecode(range.start, fps)} – ${timecode(range.end, fps)}`, sends({ range }))] : []),
  ]
}

function pointsAt(state: State, scope: Scope | undefined): Point[] {
  const { doc, workspace, place, edited, selected, opened, scriptSelection } = state
  if (place.place !== 'canvas') return []
  if (workspace === 'edit') return scope ? inCut(scope) : []
  if (workspace === 'canvas') {
    const ids = (edited ? [edited.node] : [...selected]).filter((id) => doc.nodes[id])
    if (!ids.length) return []
    const cards = ids.map((id) => {
      const p = readImage(doc.nodes[id])
      const result = p && shownResult(p)
      // Its own page can show another state, or what its tool works on.
      const asset = edited ? edited.asset : result && stillOf(result)
      return { id, ...(asset && { asset }) }
    })
    const name = edited && titleAt(doc, edited.node)
    const unit = ids.every((id) => readImage(doc.nodes[id])) ? '张' : '项'
    return [
      point(
        'cards',
        name || `已选 ${ids.length} ${unit}`,
        { cards },
        name
          ? undefined
          : ids
              .slice(0, TIP)
              .flatMap((id) => titleAt(doc, id) || [])
              .join('、'),
      ),
    ]
  }
  const episode = activeEpisode(openFilm(readFilm(doc.nodes).film, opened))
  if (workspace === 'script' && scriptSelection) {
    const { start, end, text, drawn = { start, end, text } } = scriptSelection
    const isCut = text.length > PASSAGE_SENT
    const sent = isCut ? { text: text.slice(0, PASSAGE_SENT), length: text.length } : { text }
    const label = isCut ? `剧本 前 ${PASSAGE_SENT} 字，共 ${text.length} 字` : `剧本 ${text.length} 字`
    const passage = point('passage', label, { passage: { episodeId: episode.id, start, end, ...sent } }, text.trim())
    return [{ ...passage, drawn }]
  }
  const { shots } = episode.story
  const shot = shotAmong(state, shots)
  if (!shot) return []
  const shows = shotShows(doc, shot.id)
  const card = shows?.card ?? cardOfShot(doc, shot.id)
  const asset = shows && stillOf(shows.source)
  return [
    point(
      'shot',
      `分镜 ${shotDisplayNumber(shot, shots.indexOf(shot))}`,
      {
        shot: { id: shot.id, episodeId: episode.id, ...(card !== undefined && { card }), ...(asset && { asset }) },
      },
      shot.action.trim(),
    ),
  ]
}

const last = new WeakMap<Store, Point[]>()

/** What the page shows now that a question can point at, the same list while that stays the same. */
export function pointsOf(store: Store, scope: Scope | undefined): Point[] {
  const now = pointsAt(store.state, scope)
  const before = last.get(store)
  if (before && equal(before, now)) return before
  last.set(store, now)
  return now
}

/** Whether the model that gets the question can be shown pictures: the running turn's, or the one the next would take. */
export function seesPictures(state: State): boolean {
  const sees = pageTurn(state)?.sees
  if (sees !== undefined) return sees
  const providers = state.agent?.providers ?? []
  if (!providers.some(({ blind }) => blind)) return true
  const prefs = state.preferences.agent
  const provider = providerInUse(providers, prefs)
  const model = prefs.provider && prefs.model ? prefs.model : provider?.latest
  return !model || !provider?.blind?.includes(model)
}

/** What tells the card or shot pointed at from another is neither the picture it shows now nor that it has one. */
const SHOWS = new Set(['asset', 'card'])

/** The same thing pointed at, though the film played on, its picture was made again or the passage was rewritten. */
export const pointKey = ({ part, sends, drawn }: Point): string =>
  part === 'time' ? part : JSON.stringify([part, drawn ?? sends], (key, value: unknown) => (SHOWS.has(key) ? undefined : value))

/** What a question carries: the page's name, and of `points` those that `goes` says; `isOut` tells which the person took out. */
export function pointedBy(
  store: Store,
  points: readonly Point[],
  goes: (point: Point) => boolean,
  isOut: (point: Point) => boolean,
): Pointed {
  const { workspace, place, edited } = store.state
  const page = place.place !== 'canvas' ? place.place : workspace === 'canvas' && edited ? 'picture' : workspace
  const pointed: Pointed = { page }
  for (const one of points.filter(goes)) {
    const { cut, ...sends } = one.sends
    Object.assign(pointed, sends)
    if (cut) pointed.cut = { ...pointed.cut, ...cut, ...(cut.frame !== undefined && { frame: momentOf(store) ?? cut.frame }) }
  }
  const out = points.filter(isOut).map(({ part }) => part)
  const follows = points.some((one) => !goes(one) && !isOut(one))
  const chips = points.filter(goes).map(({ label }) => label.slice(0, 200))
  return { ...pointed, ...(follows && { follows }), ...(out.length && { leftOut: out }), ...(chips.length && { chips }) }
}
