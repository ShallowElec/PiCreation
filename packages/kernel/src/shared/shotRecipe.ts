/** What a new card of a shot of a film starts with. */
import type { ProjectDocument } from '@picreation/core'
import type { Offering, Recipe } from './image'
import { shotLength } from './shotLength'
import { shotAt } from './shotPlaces'

/** The longest a recipe asks for, in seconds. */
const LONGEST = 60

/**
 * `recipe` as a new card of shot `shot` starts with it. A video is as long as its model's shortest that covers the shot, or
 * its longest when none does, since it is paid for by its length.
 */
export function shotRecipe(doc: ProjectDocument, shot: string | undefined, recipe: Recipe, { models }: Pick<Offering, 'models'>): Recipe {
  const place = shot === undefined ? undefined : shotAt(doc.nodes, shot)
  if (!place || recipe.output !== 'video') return recipe
  const { seconds } = shotLength(place.shot)
  const lengths = models.find(({ id }) => id === recipe.model)?.limits?.durations?.toSorted((a, b) => a - b)
  const duration = lengths?.find((length) => length >= seconds) ?? lengths?.at(-1) ?? Math.min(LONGEST, Math.ceil(seconds))
  return { ...recipe, duration }
}
