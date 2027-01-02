/** Chinese words for a model that reads only English: telling where they are, and sending the English kept beside them. */
import type { ModelChoice } from '@picreation/plugin-api'
import type { Recipe } from './image'

/** Words of a recipe as a run of it would send them, and the same in English. */
export type EnglishWords = NonNullable<Recipe['english']>[number]

/** What a picture shows written in it is to stay as the person put it. */
const QUOTED = /“[^”]*”|"[^"]*"|「[^」]*」|『[^』]*』|‘[^’]*’/gu
const CHINESE = /\p{Script=Han}/u

/** Whether `text` has Chinese in it besides what is to be written in the picture. */
export const hasChinese = (text: string): boolean => CHINESE.test(text.replace(QUOTED, ''))

type Words = Pick<Recipe, 'prompt' | 'negative' | 'english'>

const englishOf = ({ english }: Pick<Recipe, 'english'>, words: string) => english?.find(({ of }) => of === words)?.text

/** `words`, of a run of `recipe`, as the model is sent them: in English where the recipe has that for just these words. */
export const sentWords = (recipe: Pick<Recipe, 'english'>, words: string): string => englishOf(recipe, words) ?? words

/** `recipe`, as it runs (`runRecipe`), with the words its model is sent, as files and comparisons have it. */
export function sentRecipe(recipe: Recipe): Recipe {
  const { english: _, ...rest } = recipe
  return { ...rest, prompt: sentWords(recipe, recipe.prompt), negative: sentWords(recipe, recipe.negative) }
}

/** Whether `model` is known not to read Chinese; one of which nothing is known is not. */
export const readsNoChinese = (model: Pick<ModelChoice, 'promptLanguages'> | undefined): boolean =>
  !!model?.promptLanguages && !model.promptLanguages.includes('zh')

/** The words of `recipe`, as it runs, that `model` cannot read and that have no English yet; `taken` is what it takes. */
export function unreadWords(recipe: Words, model: ModelChoice | undefined, taken: { prompt: boolean; negative: boolean }): string[] {
  if (!readsNoChinese(model)) return []
  return [taken.prompt ? recipe.prompt : '', taken.negative ? recipe.negative : ''].filter(
    (words) => hasChinese(words) && englishOf(recipe, words) === undefined,
  )
}

/** `recipe`, as it runs, with what of `english` is of its words; `own` is the recipe to keep it in. */
export function withEnglish<R extends Words>(own: R, runs: Words, english: readonly EnglishWords[]): R {
  const kept = [...english, ...(runs.english ?? [])].filter(
    ({ of }, i, all) => (of === runs.prompt || of === runs.negative) && all.findIndex((one) => one.of === of) === i,
  )
  return kept.length || own.english ? { ...own, english: kept } : own
}
