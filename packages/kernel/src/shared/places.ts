/**
 * Where the engine tasks of a picture's edit steps go, and what they ask there: what a check of the steps tells the
 * person, and a run they start carries, so that it goes nowhere dearer than they saw.
 */
import type { Cost } from '@picreation/plugin-api'
import { z } from 'zod'
import { money, recipeSchema, type Recipe } from './image'
import { costSchema, type Hourly } from './steps'

/** Where an engine task goes, as a check or a run named it (`Backends.named`), and what it asks there. */
export interface NamedPlace {
  backend: string
  /** The backend as the person reads it, who hears of it also once it is gone. */
  name: string
  model: string
  /** The quality the task is asked at there. */
  tier: string
  /** What the picture was made with then: the size the task is priced at, and the model and quality the person may change since. */
  card: Pick<Recipe, 'output' | 'model' | 'tier' | 'width' | 'height' | 'duration'>
  /** Of a place that costs money: what its check asks for the task, where it tells, and its price by the hour, if it has one. */
  paid?: { cost?: Cost; rate?: Cost }
}

/** By task, where it goes; one a model was chosen for stands apart from the same task without (`Backends.checkTask`). */
export type NamedPlaces = Record<string, NamedPlace>

export const placeSchema = z.object({
  backend: z.string(),
  name: z.string(),
  model: z.string(),
  tier: z.string(),
  card: recipeSchema.pick({ output: true, model: true, tier: true, width: true, height: true, duration: true }),
  paid: z.object({ cost: costSchema.optional(), rate: costSchema.optional() }).optional(),
}) satisfies z.ZodType<NamedPlace>

/** What a check says of one step's tasks, as `NamedPlaces` lists them: where each goes, or null for one that waits for an engine to start. */
export type StepPlaces = Record<string, NamedPlace | null>
/** What a page showed of one step: where its tasks go, and what the whole of it costs, by currency; nothing where no price is known. */
export interface ShownStep {
  places: StepPlaces
  cost: Cost[]
  /** What of `cost` moves by itself (`StepCheck.hourly`), which a run may cost more for and still keep to it. */
  hourly?: Hourly[] | undefined
}
/** What a page showed of a picture's steps, by step: another step may do the same task on a dearer model. */
export type ShownPlaces = Record<string, ShownStep>
const hourlySchema = z.object({
  on: z.string(),
  model: z.string(),
  prices: z.array(costSchema.extend({ tier: z.string(), per: z.enum(['run', 'second', 'megapixel', 'hour']) })),
  requests: z.int().positive(),
  each: costSchema,
}) satisfies z.ZodType<Hourly>
export const shownSchema = z.record(
  z.string(),
  z.object({
    places: z.record(z.string(), placeSchema.nullable()),
    cost: z.array(costSchema),
    hourly: z.array(hourlySchema).optional(),
  }),
) satisfies z.ZodType<ShownPlaces>
/** The places of `shown`, without the tasks that wait. */
export const placesShown = (shown: StepPlaces = {}): NamedPlaces =>
  Object.fromEntries(Object.entries(shown).flatMap(([task, place]) => (place ? [[task, place]] : [])))

/**
 * Where a run's edit steps may go: `tasks`, where each task goes for which nobody chose a model, and what the page that
 * started it `shown`. A run no page started has none of that, and goes where a model was chosen as its own check says.
 */
export interface RunPlaces {
  tasks: NamedPlaces
  shown?: ShownPlaces | undefined
}
export const runPlacesSchema = z.object({
  tasks: z.record(z.string(), placeSchema),
  shown: shownSchema.optional(),
}) satisfies z.ZodType<RunPlaces>

/**
 * Something that costs money, for the person to press: the place to change to, left out where it is the same once more,
 * what the step costs there, when known, and what the run they start by it carries of that step.
 */
export interface Offer {
  to?: string
  cost?: Cost
  places: NamedPlaces
}
export const offerSchema = z.object({
  to: z.string().optional(),
  cost: costSchema.optional(),
  places: z.record(z.string(), placeSchema),
}) satisfies z.ZodType<Offer>

/** What the button of an offer says: 改用 fal · US$0.04; several steps may cost money of two currencies. */
export const offerWords = ({ to, cost = [] }: { to?: string; cost?: Cost | Cost[] }): string =>
  `${to === undefined ? '重试' : `改用 ${to}`} · ${[cost].flat().map(money).join(' + ') || '价格未知'}`

/** That a step waits for an engine to start, in words for the person, and where it may go at once instead, for money. */
export interface EngineWait {
  why: string
  instead?: Offer
}

/** Whether a run that waits so ends for one that goes where `shown` says: the person pressed what it offers instead. */
export const givesWay = (waits: EngineWait | undefined, shown: ShownPlaces): boolean =>
  Object.keys(waits?.instead?.places ?? {}).some((task) => Object.values(shown).some(({ places }) => places[task]))

/** Why a run stops before what costs `costs`, by what changed (`why`): the place and price first, which a card has room for. */
export const dearerWords = ({ to, why }: { to?: string; why: string }, costs: Cost[]): string =>
  `重试${to === undefined ? '' : `将改用「${to}」，`}${costs.length ? `约 ${costs.map(money).join(' + ')}` : '按其价格计费'}。${why}`
