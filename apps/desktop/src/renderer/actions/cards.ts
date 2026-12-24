/** What people write and set on the canvas's cards, as the page's one writer (`film/project.ts`) takes and saves it. */
import { equal, isPlainObject } from '@picreation/core'
import { filmPlace, type FilmEdit } from '@picreation/kernel/shared/film'
import { nameFromPrompt } from '@picreation/kernel/shared/image'
import { withDrafts, type Step } from '@picreation/kernel/shared/steps'
import type { Held } from '../film/edits'

/**
 * What one command each saves of a card, by the params it holds. Each is a record of its own to the writer, named by
 * the card and the part, so that two edits which take different commands never become one. What a run stores in a card
 * is in none.
 */
const PARTS = {
  recipe: ['recipe', 'name'],
  steps: ['steps'],
  rest: ['name', 'text', 'textMode', 'collapsed', 'w', 'h'],
} as const
const parts = Object.keys(PARTS) as (keyof typeof PARTS)[]

/** The steps of a picture's `params`, which one that a plugin made may leave out. */
export const stepsIn = (params: Held) => (params?.['steps'] ?? []) as Step[]

/** The card whose part the record `id` is; undefined for a record of the film. */
export const cardOf = (id: string): string | undefined => (filmPlace(id) ? undefined : id.slice(0, id.lastIndexOf('#')))

/**
 * The records a card's `params` are to the writer of person `who`, by their ids. A picture's name goes with its recipe,
 * which it can follow. Among its steps stands what the person's own tool is set to, and nobody else's (`Step.draft`).
 */
export function partsOf(card: string, params: Record<string, unknown>, who: string): Record<string, Record<string, unknown>> {
  const valueOf = (key: string) =>
    key === 'steps' ? stepsIn(params).filter(({ draft }) => draft === undefined || draft === who) : params[key]
  const isIn = (key: string, part: string) =>
    key === 'steps' ? 'recipe' in params : key in params && (key !== 'name' || !!params['recipe'] === (part === 'recipe'))
  return Object.fromEntries(
    parts.map((part) => [
      `${card}#${part}`,
      Object.fromEntries(PARTS[part].filter((key) => isIn(key, part)).map((key) => [key, valueOf(key)])),
    ]),
  )
}

/** A card's `params` with `parts`, the records of it that edits of person `who` are made on, in their places. */
export function withParts(params: Record<string, unknown>, parts: readonly Held[], who: string): Record<string, unknown> {
  const all = Object.assign({ ...params }, ...parts) as Record<string, unknown>
  if (all['steps'] === params['steps']) return all
  const others = stepsIn(params).filter(({ draft }) => draft !== who)
  return { ...all, steps: withDrafts(all['steps'] as Step[], others) }
}

/** The fields of a card that hold prose, as `Clash.field` names them. */
export const CARD_PROSE = [
  'recipe.prompt',
  'recipe.negative',
  'text',
  ...['prompt', 'negative', 'instruction', 'text'].map((key) => `steps.settings.${key}`),
]

/** The fields `is` has otherwise than `was`. */
const changed = (was: Record<string, unknown>, is: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(is).filter(([key, value]) => !equal(was[key], value)))

/**
 * What a command is to be sent to make the steps `is` of `was`: the one tool set, or run at once as the step it becomes;
 * else all of them, with the tool only where it changed too. `set` is the setting a tool's change is named for.
 */
function stepsSent(was: readonly Step[], is: readonly Step[], set: string | undefined): Record<string, unknown> {
  const [had, tool] = [was, is].map((steps) => steps.find(({ draft }) => draft !== undefined))
  const [before, after] = [was, is].map((steps) => steps.filter(({ draft }) => draft === undefined)) as [Step[], Step[]]
  const ran = tool
    ? undefined
    : after.find(
        (s) =>
          s.on &&
          equal(
            after.filter((other) => other !== s),
            before,
          ),
      )
  const put = equal(before, after) ? tool : ran
  if (!put) return { steps: equal(had, tool) ? after : is }
  const stands = is.slice(0, is.indexOf(put)).findLast(({ draft }) => draft === undefined)
  return { after: stands?.id ?? null, step: put, ...(put === tool && set !== undefined && { set }) }
}

/** What a command is to be sent to make `is` of the part `was` of a card: of a recipe only the fields that change. */
export function changesOf(was: Record<string, unknown>, is: Record<string, unknown>, set?: string): Record<string, unknown> {
  const { recipe, steps, ...rest } = changed(was, is)
  if (steps) return stepsSent(was['steps'] as Step[], steps as Step[], set)
  return isPlainObject(recipe) && isPlainObject(was['recipe']) ? { ...rest, recipe: changed(was['recipe'], recipe) } : rest
}

/** Which edits of the records `id` one command can save: all of the film's, and the recipes of several cards. */
export const commandFor = (id: string): string => (!cardOf(id) ? 'film' : id.endsWith('#recipe') ? 'recipe' : id)

/** The command that saves what `goes` of an edit. */
export function commandOf(goes: FilmEdit): { command: string; args: unknown } {
  const items = goes.put.flatMap(({ id, params }) => {
    const card = cardOf(id)
    return card ? [{ id: card, params }] : []
  })
  const [first] = items
  if (!first) return { command: 'film.save', args: { ...goes } }
  const { id, params } = first
  if ('steps' in params) return { command: 'image.setSteps', args: { id, ...params } }
  if ('step' in params) return { command: 'image.putStep', args: { id, ...params } }
  if (items.length === 1)
    return 'recipe' in params
      ? { command: 'image.setRecipe', args: { id, ...params } }
      : { command: 'node.setParams', args: { id, params } }
  return { command: 'image.setRecipes', args: { items: items.map((item) => ({ id: item.id, recipe: {}, ...item.params })) } }
}

/** `params` of a picture with '' for the name its prompt gives it: it goes on being named so, whatever becomes of that. */
export function unnamed(params: Held): Held {
  const recipe = params?.['recipe']
  const prompt = isPlainObject(recipe) && recipe['prompt']
  return typeof prompt === 'string' && params!['name'] === nameFromPrompt(prompt) ? { ...params, name: '' } : params
}

/** `params` with the name its prompt gives it in place of '' (`unnamed`). */
export function named(params: Held): Held {
  if (params?.['name'] !== '' || !isPlainObject(params['recipe'])) return params
  return { ...params, name: nameFromPrompt(String(params['recipe']['prompt'])) }
}
