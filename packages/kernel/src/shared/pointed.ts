/**
 * What the person is at as they ask 小派 something: where "this" and "here" are. The page shows each part as a chip over
 * the line they write in and sends no more than the chips say; the kernel reads it in `../pointed.ts`.
 */
import { z } from 'zod'
import { boxSchema } from './finish'
import { PICTURE_ID } from './mediaId'

/** How many pictures go along with a question. */
export const PICTURES_SENT = 4
/** The longest side of one in px: enough to judge a picture by, at about 1,400 tokens on Claude for a square one. */
export const PICTURE_SENT_SIDE = 1024
/** A passage longer than this goes cut short. */
export const PASSAGE_SENT = 20_000

const PAGES = [
  'canvas',
  'picture',
  'script',
  'board',
  'edit',
  'models',
  'engines',
  'plugins',
  'settings',
  'members',
  'servers',
  'activity',
] as const

const PARTS = ['cards', 'shot', 'passage', 'clips', 'box', 'range', 'time'] as const
/** A part of what is pointed at, which the person can leave out of a question by itself. */
export type PointedPart = (typeof PARTS)[number]

const id = z.string().min(1).max(512)
const frame = z.int().nonnegative()
/** The picture a card showed as the question was sent. */
const asset = z.string().regex(PICTURE_ID).optional()

export const pointedSchema = z.strictObject({
  page: z.enum(PAGES).optional(),
  /** The cards selected, or on `picture` the one whose page is open. */
  cards: z.array(z.strictObject({ id, asset })).max(10_000).optional(),
  shot: z.strictObject({ id, episodeId: id, card: id.optional(), asset }).optional(),
  /** Of `length` characters when the text is only the first of them. */
  passage: z
    .strictObject({ episodeId: id, start: frame, end: frame, text: z.string().min(1).max(PASSAGE_SENT), length: z.int().optional() })
    .optional(),
  /** The place in the film editor: the frame on show, the items selected, the box drawn on that frame and the range marked. */
  cut: z
    .strictObject({
      episodeId: id,
      cutId: id,
      fps: z.number().positive(),
      frame: frame.optional(),
      selectedIds: z.array(id).max(10_000).optional(),
      box: boxSchema.optional(),
      range: z.strictObject({ start: frame, end: z.int().positive() }).optional(),
    })
    .optional(),
  /** The page was following 小派's edits, so what it showed besides is not what the person points at. */
  follows: z.literal(true).optional(),
  /** What the person had there and left out, which 小派 is told of but not what it was. */
  leftOut: z.array(z.enum(PARTS)).max(PARTS.length).optional(),
  /** The chips as the person read them, which the conversation shows with the question. */
  chips: z.array(z.string().min(1).max(200)).max(PARTS.length).optional(),
})
export type Pointed = z.infer<typeof pointedSchema>

/** The cards whose pictures go along: the first that show one, the shot's among them. */
export function picturesPointedAt({ cards = [], shot }: Pick<Pointed, 'cards' | 'shot'>): { card: string; asset: string }[] {
  const own = shot?.card !== undefined ? [{ id: shot.card, asset: shot.asset }] : []
  return [...own, ...cards].flatMap(({ id: card, asset }) => (asset ? [{ card, asset }] : [])).slice(0, PICTURES_SENT)
}
