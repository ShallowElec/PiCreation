/**
 * Where the engine tasks of a picture's edit steps go, and what they ask there: what a check of the steps tells the
 * person, and a run they start carries, so that it goes nowhere dearer than they saw.
 */
import type { CheckResult, Cost } from '@picreation/plugin-api'
import { z } from 'zod'
import { inputSchema, money, recipeSchema, type Recipe } from './image'
import { costSchema, listedSchema, type Hourly, type StepCheck } from './steps'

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
  /**
   * Of a place that costs money: what its check asks for the task, or that it was `untold`, and its price by the hour, if
   * it has one. With none of these its check was not asked.
   */
  paid?: {
    cost?: Cost
    untold?: true
    rate?: Cost
    /** Separate approvals by ordinal in a step that can send different inputs to the same task. */
    calls?: Record<string, { cost?: Cost; inputPictures?: number }>
  }
}

/** By task, where it goes; one a model was chosen for stands apart from the same task without (`Backends.checkTask`). */
export type NamedPlaces = Record<string, NamedPlace>

export const placeSchema = z.object({
  backend: z.string(),
  name: z.string(),
  model: z.string(),
  tier: z.string(),
  card: recipeSchema.pick({ output: true, model: true, tier: true, width: true, height: true, duration: true }),
  paid: z
    .object({
      cost: costSchema.optional(),
      untold: z.literal(true).optional(),
      rate: costSchema.optional(),
      calls: z.record(z.string(), z.object({ cost: costSchema.optional(), inputPictures: z.int().min(0).optional() })).optional(),
    })
    .optional(),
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
const hourlySchema = listedSchema.extend({ requests: z.int().positive(), each: costSchema }) satisfies z.ZodType<Hourly>
export const shownSchema = z.record(
  z.string(),
  z.object({
    places: z.record(z.string(), placeSchema.nullable()),
    cost: z.array(costSchema),
    hourly: z.array(hourlySchema).optional(),
  }),
) satisfies z.ZodType<ShownPlaces>
/** Where the steps of `checks` go and what they cost, by step, as a run that they are shown for carries it. */
export const stepsShown = (checks: readonly StepCheck[]): ShownPlaces =>
  Object.fromEntries(checks.flatMap((c) => (c.shown ? [[c.id, { places: c.shown, cost: c.costs, hourly: c.hourly }]] : [])))

/** What a check of a picture says: besides the answer, what an hour costs where it runs, on a server that charges by the time. */
export interface JobCheck extends CheckResult {
  rate?: Cost
  /** A shot's effective clip request, without copying the prompt or model fields into the price record. */
  videoKey?: string
}

/** A storyboard's confirmation applies to this first frame and these controls, not a later selection waiting in the queue. */
const videoSchema = z.object({
  shot: z.string(),
  first: inputSchema.pick({ node: true, asset: true }),
  on: z.string(),
  key: z.string().regex(/^[0-9a-f]{64}$/),
})

/**
 * What a page showed of making a picture, without its edit steps: what all that the run is to make cost together, left
 * out where the page said that the price is not known, and on a server that charges by the time, what an hour costs
 * there and which pictures `cost` is of, as what one takes there moves with each run.
 */
export interface ShownPrice {
  cost?: Cost
  hourly?: { rate: Cost; card: NamedPlace['card'] & Pick<Recipe, 'count'> }
  video?: z.infer<typeof videoSchema>
}
/** What `count` pictures of `recipe` cost where a check says so of one, as a page shows it and the run it starts is held to. */
export function priceOf(recipe: Recipe, count: number, { cost, rate }: Pick<JobCheck, 'cost' | 'rate'>): ShownPrice {
  const { output, model, tier, width, height, duration } = recipe
  return {
    ...(cost && { cost: { ...cost, amount: cost.amount * count } }),
    ...(rate && { hourly: { rate, card: { output, model, tier, width, height, duration, count } } }),
  }
}
export const shownPriceSchema = z.object({
  cost: costSchema.optional(),
  video: videoSchema.optional(),
  hourly: z.object({ rate: costSchema, card: placeSchema.shape.card.extend({ count: recipeSchema.shape.count }) }).optional(),
}) satisfies z.ZodType<ShownPrice>

/** What a page showed of a whole run of a picture: making it, where that costs something, and the edit steps after. */
export interface ShownRun {
  price?: ShownPrice
  steps: ShownPlaces
}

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
 * what the step or the picture costs there, when known, and what the run they start by it carries of that step. `all`
 * is what each picture costs that it runs, where one press had started several and they stopped together: `cost` is
 * theirs then. With `missing`, the press was for shots without a picture, and one that has got one since is left out again.
 */
export interface Offer extends ShownPrice {
  to?: string
  places: NamedPlaces
  all?: Record<string, ShownPrice>
  missing?: true
}
export const offerSchema = shownPriceSchema.extend({
  to: z.string().optional(),
  places: z.record(z.string(), placeSchema),
  all: z.record(z.string(), shownPriceSchema).optional(),
  missing: z.literal(true).optional(),
}) satisfies z.ZodType<Offer>

/** The offer to run pictures `all` again, each at its price: money of one currency, or nobody knows what any costs. */
export function offerOfAll(all: Record<string, ShownPrice>, missing?: true): Offer {
  const [first, ...rest] = Object.values(all)
  if (!rest.length) return { ...first, places: {}, ...(missing && { missing }) }
  const amount = rest.reduce((sum, { cost }) => sum + (cost?.amount ?? 0), first?.cost?.amount ?? 0)
  return { ...(first?.cost && { cost: { ...first.cost, amount } }), places: {}, all, ...(missing && { missing }) }
}

/** What the button of an offer says: 改用 fal · US$0.04; several steps may cost money of two currencies. */
export const offerWords = ({ to, cost = [], all }: { to?: string; cost?: Cost | Cost[]; all?: unknown }): string =>
  `${to !== undefined ? `改用 ${to}` : all ? '全部重试' : '重试'} · ${[cost].flat().map(money).join(' + ') || '价格未知'}`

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
