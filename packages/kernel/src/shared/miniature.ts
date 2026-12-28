/**
 * What a project's card on the project page says of it: how much its canvas holds, and its film. The kernel makes it from
 * a saved project.json and the page from the open project's live document, so the open project shows exactly what its
 * pages do.
 */
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import type { ProjectSummary } from './api'
import { activeCut, filmId, readFilm, type Episode } from './film'
import { followCut } from './followCut'
import { IMAGE, isVideo, NOTHING_OFFERED, readImage, shownResult } from './image'
import { stillOf } from './media'
import { isPictureAsset } from './mediaId'
import { shotShows } from './shots'
import { filmLength, playedCut, type FilmSource } from './timeline'

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isPicture = (n: unknown): n is NodeRecord => isObject(n) && n['type'] === IMAGE

/** How many pictures `nodes` hold, and how many of them are videos. */
export function picturesIn(nodes: readonly unknown[]): Pick<ProjectSummary, 'pictures' | 'videos'> {
  const images = nodes.filter(isPicture)
  const videos = images.filter((node) => {
    const p = readImage(node)
    return p !== null && isVideo(p)
  }).length
  return { pictures: images.length, videos }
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
  const cuts = episodes.map((episode) => playedCut(followCut(doc, episode, activeCut(episode), NOTHING_OFFERED)))
  const exports = episodes.flatMap((episode) => episode.exports.filter((e) => e.cutId === episode.activeCut))
  const cover =
    first(episodes, ofShots) ??
    first(
      cuts,
      (cut) => first(cut.clips, ({ source }) => source && stillIn(source)) ?? first(cut.overlays ?? [], ({ source }) => stillIn(source)),
    ) ??
    first(exports, ({ stills: [still] }) => still && stillIn(still)) ??
    // Nodes keep the order they were added in, so the last is the newest.
    first(cards.toReversed(), stillOn)
  const playable = cuts.filter(
    (cut) => cut.overlays?.length || cut.sounds.length || cut.captions.length || cut.clips.some((clip) => clip.source),
  )
  return {
    cover,
    words: cover ? undefined : first(episodes, ({ story }) => story.script.trim().slice(0, WORDS) || undefined),
    shots: written.length ? written.reduce((shots, { story }) => shots + story.shots.length, 0) : undefined,
    duration: playable.reduce((seconds, cut) => seconds + filmLength(cut) / cut.fps, 0) || undefined,
    episodes: episodes.length > 1 ? episodes.length : undefined,
  }
}
