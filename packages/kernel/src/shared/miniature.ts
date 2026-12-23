/**
 * What stands for a project outside it: its miniature, as its island in the library shows it, and what its card on the
 * project page says of its film. The kernel makes them from a saved project.json and the page from the open project's
 * live document, so the open project shows exactly what its pages do.
 */
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { LAYOUT_LIMIT, type ProjectSummary } from './api'
import { activeCut, filmId, readFilm, type Episode } from './film'
import { followCut } from './followCut'
import { IMAGE, isPictureAsset, isVideo, nodeRect, NOTHING_OFFERED, readImage, shownResult, stillOf } from './image'
import { shotShows } from './shots'
import { pictureLength, type FilmSource } from './timeline'

const NOWHERE = { x: 0, y: 0, w: 0, h: 0 }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isPicture = (n: unknown): n is NodeRecord => isObject(n) && n['type'] === IMAGE

/**
 * How many pictures `nodes` hold and how many of them are videos, the box around them, and the largest of them, the
 * newest first among equals.
 */
export function miniatureOf(nodes: readonly unknown[]): Pick<ProjectSummary, 'pictures' | 'videos' | 'bounds' | 'layout'> {
  const images = nodes.filter(isPicture)
  // Nodes keep the order they were added in, so a later one is a newer one.
  const boxes = images.flatMap((node, order) => {
    const p = readImage(node)
    if (!p) return []
    const shown = shownResult(p)
    return [{ ...nodeRect(node, p), thumb: (shown && stillOf(shown)) ?? null, order }]
  })
  const x = Math.min(...boxes.map((b) => b.x))
  const y = Math.min(...boxes.map((b) => b.y))
  const bounds = boxes.length
    ? { x, y, w: Math.max(...boxes.map((b) => b.x + b.w)) - x, h: Math.max(...boxes.map((b) => b.y + b.h)) - y }
    : NOWHERE
  const layout = boxes
    .sort((a, b) => b.w * b.h - a.w * a.h || b.order - a.order)
    .slice(0, LAYOUT_LIMIT)
    .map(({ x, y, w, h, thumb }) => ({ x, y, w, h, thumb }))
  const videos = images.filter((node) => {
    const p = readImage(node)
    return p !== null && isVideo(p)
  }).length
  return { pictures: images.length, videos, bounds, layout }
}

/** How much of a script stands in for a picture, in characters: about what the largest cover has room for. */
const WORDS = 160

const stillIn = (source: FilmSource): string | undefined => {
  const asset = source.kind === 'image' ? source.asset : source.poster
  return asset && isPictureAsset(asset) ? asset : undefined
}

const stillOn = (card: NodeRecord): string | undefined => {
  const image = readImage(card)
  const shown = image && shownResult(image)
  return shown ? stillOf(shown) : undefined
}

/** What `look` first finds something in, of `items` in order; the rest, which may be thousands of cards, are not read. */
function first<T>(items: readonly T[], look: (item: T) => string | undefined): string | undefined {
  for (const item of items) {
    const found = look(item)
    if (found !== undefined) return found
  }
}

/**
 * What a project's card says of its film, all its episodes together, in their order. The cover is the picture the film
 * opens with: what the first shot to have one shows, as 剪辑 places it; without any, that of a cut or of a cut's last
 * export. Any other project's is the newest picture on its canvas, and without a picture
 * there are the first words of its script. Of each episode's cuts the first counts, as which one is open is each
 * person's own.
 */
export function filmSummary(doc: ProjectDocument): Pick<ProjectSummary, 'cover' | 'words' | 'shots' | 'duration' | 'episodes'> {
  const { episodes } = readFilm(doc.nodes).film
  const written = episodes.filter((episode) => doc.nodes[filmId('story', episode.id)])
  const cards = Object.values(doc.nodes).filter(isPicture)
  const ofShots = ({ story }: Episode) =>
    first(story.shots, ({ id }) => {
      const shown = shotShows(doc, id)
      return shown && stillIn(shown.source)
    })
  const cuts = episodes.map((episode) => followCut(doc, episode, activeCut(episode), NOTHING_OFFERED))
  const clips = cuts.flatMap((cut) => cut.clips.filter((clip) => !clip.excluded))
  const exports = episodes.flatMap((episode) => episode.exports.filter((e) => e.cutId === episode.activeCut))
  const cover =
    first(episodes, ofShots) ??
    first(clips, ({ source }) => source && stillIn(source)) ??
    first(exports, ({ stills: [still] }) => still && stillIn(still)) ??
    // Nodes keep the order they were added in, so the last is the newest.
    first(cards.toReversed(), stillOn)
  const playable = cuts.filter((cut) => cut.clips.some((clip) => !clip.excluded && clip.source))
  return {
    cover,
    words: cover ? undefined : first(episodes, ({ story }) => story.script.trim().slice(0, WORDS) || undefined),
    shots: written.length ? written.reduce((shots, { story }) => shots + story.shots.length, 0) : undefined,
    duration: playable.reduce((seconds, cut) => seconds + pictureLength(cut) / cut.fps, 0) || undefined,
    episodes: episodes.length > 1 ? episodes.length : undefined,
  }
}
