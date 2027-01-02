/** What a new card of a shot of a film starts with, and which of its cards have another shape than the film. */
import type { ProjectDocument } from '@picreation/core'
import { z } from 'zod'
import type { Episode } from './film'
import { clipsInCut } from './followCut'
import { fitChange, initialSampling, recipeSchema, shownResult, takes, USUAL_SIZES, type Offering, type Recipe } from './image'
import { newVideoSeconds } from './shotLength'
import { shotAt, type ShotPlace } from './shotPlaces'
import { askedSeconds, cardsOf, shotShows } from './shots'

type Size = Pick<Recipe, 'width' | 'height'>

/** The longest a recipe asks for, in seconds, and the least and the most of a side, in pixels. */
const LONGEST = 60
const SIDE = { min: 64, max: 4096 }

/** Shapes this near to each other are one, as a model's sizes are rounded to its grid: 832×480 is its 16:9. */
const SAME_SHAPE = 0.03

/** The pixels that the sides of a picture go by, where neither its model nor the menu lists a size of its shape. */
const GRID = 16

/** How far the shapes of `a` and `b` are apart. */
const apart = (a: Size, b: Size) => Math.abs(Math.log((a.width * b.height) / (a.height * b.width)))
const area = ({ width, height }: Size) => width * height

/**
 * `recipe` at the size nearest the shape of `cut` that its model offers, with about as many pixels as it has. For a model
 * that does not say which sizes it makes it is the size menu's own of that shape, so that the shape picked there and the
 * film's are one size, and the shape itself where the menu has none, as for 21:9.
 */
export function shapedRecipe(recipe: Recipe, cut: Size, offering: Offering): Recipe {
  if (recipe.output === 'audio' || !takes(offering, recipe).size) return recipe
  const { sizes = [], pixels, side = SIDE.max } = offering.models.find(({ id }) => id === recipe.model)?.limits ?? {}
  const nearest = Math.max(SAME_SHAPE, Math.min(...sizes.map((size) => apart(size, cut))))
  const [size] = sizes
    .filter((size) => apart(size, cut) <= nearest)
    .toSorted((a, b) => Math.abs(Math.log(area(a) / area(recipe))) - Math.abs(Math.log(area(b) / area(recipe))))
  if (size) return { ...recipe, width: size.width, height: size.height }
  if (apart(recipe, cut) <= SAME_SHAPE) return recipe
  const max = pixels?.max ?? Infinity
  const usual = USUAL_SIZES.find((size) => apart(size, cut) <= SAME_SHAPE && area(size) <= max && Math.max(size.width, size.height) <= side)
  if (usual) return { ...recipe, ...usual }
  const most = Math.min(area(recipe), max)
  const scale = Math.min(Math.sqrt(most / area(cut)), side / Math.max(cut.width, cut.height))
  const drawn = (length: number) => Math.max(SIDE.min, Math.floor((length * scale) / GRID) * GRID)
  return { ...recipe, width: drawn(cut.width), height: drawn(cut.height) }
}

/**
 * How long a new video of a shot has to be: as long as the shot, or, once somebody has edited the cut, as its clips there
 * play of one that nobody has trimmed yet.
 */
function neededSeconds(doc: ProjectDocument, { episode, shot }: ShotPlace, offering: Offering): number {
  const clips = clipsInCut(doc, shot.id)?.filter(({ source }) => !source)
  if (!clips?.length) return newVideoSeconds(doc, shot, offering)
  const last = Math.max(...clips.map(({ from = 0, frames, speed }) => from + frames * speed))
  const seconds = Math.round((last / episode.cuts[0]!.fps) * 1000) / 1000
  // A file is often a frame longer than was asked for. Where the last one is long enough, another of its length is as well.
  const covers = seconds <= (shotShows(doc, shot.id)?.source.duration ?? 0)
  return Math.min(seconds, covers ? (askedSeconds(doc, shot.id, offering) ?? Infinity) : Infinity)
}

/**
 * `recipe` as a new card of shot `shot` starts with it: in the shape of the first cut of its episode. A video is as long as
 * its model's shortest that covers the shot, or its longest when none does, since it is paid for by its length.
 */
export function shotRecipe(doc: ProjectDocument, shot: string | undefined, recipe: Recipe, offering: Offering): Recipe {
  const place = shot === undefined ? undefined : shotAt(doc.nodes, shot)
  if (!place) return recipe
  const shaped = shapedRecipe(recipe, place.episode.cuts[0]!, offering)
  if (recipe.output !== 'video') return shaped
  const seconds = neededSeconds(doc, place, offering)
  const lengths = offering.models.find(({ id }) => id === recipe.model)?.limits?.durations?.toSorted((a, b) => a - b)
  const duration = lengths?.find((length) => length >= seconds) ?? lengths?.at(-1) ?? Math.min(LONGEST, Math.ceil(seconds))
  return { ...shaped, duration }
}

/**
 * `usual`, what a person's new picture starts with, with the model and 质量 that the storyboard of `episode` used last: those
 * of the card that came to a shot of it last, of a model offered here. Its steps and CFG are that model's: the usual ones
 * were nobody's choice, and the last card's were for that card.
 */
export function boardRecipe(doc: ProjectDocument, episode: Pick<Episode, 'story'>, usual: Recipe, offering: Offering): Recipe {
  const [last] = episode.story.shots
    .flatMap(({ id }) => cardsOf(doc.nodes, id))
    .filter(({ p: { recipe } }) => recipe?.output === 'image' && offering.models.some(({ id }) => id === recipe.model))
    .toSorted((a, b) => (b.p.shotSince ?? 0) - (a.p.shotSince ?? 0))
  const { model, tier } = last?.p.recipe ?? usual
  return model === usual.model && tier === usual.tier ? usual : initialSampling(fitChange(usual, { model, tier }, offering), offering)
}

/** What a person last chose to make shots with, on a storyboard; its size only where they picked one other than the film's. */
const boardPick = z.object({
  model: z.string(),
  tier: z.string(),
  size: z.object({ width: z.number().positive(), height: z.number().positive() }).optional(),
  /** A choice for this shot alone. An explicit random seed differs from leaving it to the cast. */
  seed: recipeSchema.shape.seed.optional(),
})
export type BoardPick = z.infer<typeof boardPick>

/** The same by episode: for `all` its shots, and for each of the `shots` that is to differ from them. */
export const boardPicksSchema = z.record(z.string(), z.object({ all: boardPick.optional(), shots: z.record(z.string(), boardPick) }))
export type BoardPicks = z.infer<typeof boardPicksSchema>

/**
 * What a new card of shot `shot` starts with: the choice for that shot, else the one for all of `episode`, while its model
 * is offered here, else what the storyboard used last (`boardRecipe`); in the size picked, or the film's (`shotRecipe`).
 * It makes one picture, however many a person's others draw: a storyboard has many shots, and more come from the card.
 */
export function pickedRecipe(
  doc: ProjectDocument,
  episode: Pick<Episode, 'id' | 'story'>,
  shot: string,
  { usual, picks, offering }: { usual: Recipe; picks: BoardPicks; offering: Offering },
): Recipe {
  const { all, shots } = picks[episode.id] ?? {}
  const pick = [shots?.[shot], all].find((one) => one && offering.models.some(({ id }) => id === one.model))
  const one = { ...usual, count: 1 }
  const start = pick
    ? initialSampling(fitChange(one, { model: pick.model, tier: pick.tier }, offering), offering)
    : boardRecipe(doc, episode, one, offering)
  return { ...shotRecipe(doc, shot, start, offering), ...pick?.size }
}

/** A card that would have another shape once made again in that of the film. */
interface OtherShape extends Size {
  card: string
  /** It shows something, in the shape it was made in; else it is only set to another. */
  made: boolean
}

/** The cards of the shots of `episode` whose shape is not that of its first cut, each with the size its model offers for that. */
export function otherShape(doc: ProjectDocument, episode: Episode, offering: Offering): OtherShape[] {
  const cut = episode.cuts[0]!
  return episode.story.shots.flatMap((shot) =>
    cardsOf(doc.nodes, shot.id).flatMap(({ id, p }) => {
      if (!p.recipe) return []
      const { width, height } = shapedRecipe(p.recipe, cut, offering)
      const shown = shownResult(p)
      const from = shown ?? p.recipe
      // One whose model has nothing nearer the film's shape stays as it is.
      const nearer = apart(from, cut) > SAME_SHAPE && apart({ width, height }, cut) < apart(from, cut)
      return nearer ? [{ card: id, made: shown !== undefined, width, height }] : []
    }),
  )
}
