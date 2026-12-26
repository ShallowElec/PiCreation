/**
 * 素材库 as pages see it: the pictures, videos and sounds a person keeps for all their projects. A material is what they
 * keep of one file, and the file is known by the SHA-256 of its bytes: the same bytes are never kept twice. What their
 * projects made is found here too, each result where it lies, and is a material only once they keep it.
 */
import type { MediaKind } from '@picreation/plugin-api'
import { z } from 'zod'
import { recipeSchema, type Recipe } from './image'
import { MEDIA_ID } from './mediaId'
import { absolutePath } from './rpc'

/** The files 素材库 takes, by the extension it keeps them under, with what each is and the media type it is served as. */
export const MATERIAL_FORMATS: Record<string, { kind: MediaKind; type: string }> = {
  png: { kind: 'image', type: 'image/png' },
  jpg: { kind: 'image', type: 'image/jpeg' },
  webp: { kind: 'image', type: 'image/webp' },
  gif: { kind: 'image', type: 'image/gif' },
  avif: { kind: 'image', type: 'image/avif' },
  heic: { kind: 'image', type: 'image/heic' },
  tif: { kind: 'image', type: 'image/tiff' },
  bmp: { kind: 'image', type: 'image/bmp' },
  svg: { kind: 'image', type: 'image/svg+xml' },
  psd: { kind: 'image', type: 'image/vnd.adobe.photoshop' },
  jxl: { kind: 'image', type: 'image/jxl' },
  mp4: { kind: 'video', type: 'video/mp4' },
  mov: { kind: 'video', type: 'video/quicktime' },
  webm: { kind: 'video', type: 'video/webm' },
  mkv: { kind: 'video', type: 'video/matroska' },
  avi: { kind: 'video', type: 'video/x-msvideo' },
  wav: { kind: 'audio', type: 'audio/wav' },
  mp3: { kind: 'audio', type: 'audio/mpeg' },
  m4a: { kind: 'audio', type: 'audio/mp4' },
  aac: { kind: 'audio', type: 'audio/aac' },
  flac: { kind: 'audio', type: 'audio/flac' },
  ogg: { kind: 'audio', type: 'audio/ogg' },
  aiff: { kind: 'audio', type: 'audio/aiff' },
}

/** What to take from a material, its 参考内容: the marks, by the word pages show, prompts use and a search finds them by. */
export const ASPECTS = {
  composition: '构图',
  light: '光影',
  colour: '配色',
  clothing: '服装',
  texture: '质感',
  style: '风格',
} as const
export type Aspect = keyof typeof ASPECTS
const aspects = z.array(z.enum(Object.keys(ASPECTS) as [Aspect, ...Aspect[]]))

/**
 * What 素材库 filters by. `shape`: `wide` from 2:1 on, `square` within a tenth, else `landscape` or `portrait`. `size`, by
 * the longer side in pixels: `small` under 1000, `medium` under 2000, `large` under 4000, else `huge`. `length`, of videos
 * and sounds: up to 5, 15 or 60 seconds, else `longer`. `liked`, of results: `liked`, when a card has it marked 喜欢. The
 * others count under what they are.
 */
export const MATERIAL_FACETS = ['kind', 'shape', 'size', 'format', 'licence', 'length', 'liked'] as const
export type MaterialFacet = (typeof MATERIAL_FACETS)[number]

/** Names a result: the key of its project in the project list, its card and its asset, with `/` between them. */
const resultId = z.string().refine((id) => MEDIA_ID.test(id.slice(id.lastIndexOf('/') + 1)), '不是结果的编号')
export const materialId = z.union([z.uuid(), resultId])

/**
 * A search of 素材库. A material passes a facet when it has any of the values asked for it, and every facet asked. `text`
 * matches when each word is somewhere in its name, note, marks, prompt, source, author, file name or 合集; of a result, in
 * its card's name, its prompt, the names of the models it was made with, its seed or its project's name.
 */
const search = {
  /**
   * The list searched: everything kept, what is in no 合集 yet, the 回收站, one 合集 with those inside it, one linked folder,
   * or what the person's projects made, which counts as kept in none of the others. What only a linked folder holds is not
   * waiting to be sorted, so 未分类 leaves it out.
   */
  in: z
    .union([z.enum(['all', 'unsorted', 'bin', 'results']), z.strictObject({ collection: z.uuid() }), z.strictObject({ folder: z.uuid() })])
    .default('all'),
  text: z.string().max(1000).default(''),
  facets: z.partialRecord(z.enum(MATERIAL_FACETS), z.array(z.string())).default({}),
  /** A colour to be near, as `#rrggbb`. */
  colour: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .optional(),
  /** What to look like: another material or result, or any picture by its look (`materialLook`). */
  like: z.union([z.strictObject({ id: materialId }), z.strictObject({ look: z.string().regex(/^[0-9a-f]{16}$/) })]).optional(),
  /** Added, or made, from this moment on, and before this one, in ms since the epoch. */
  since: z.number().optional(),
  until: z.number().optional(),
  /** `closest` when a colour or a likeness is asked, else `newest`; `bytes` has the largest file first. */
  order: z.enum(['newest', 'oldest', 'name', 'bytes', 'closest']).optional(),
}
const savedSearchSchema = z.strictObject(search)
export const materialQuerySchema = z.strictObject({
  ...search,
  offset: z.int().min(0).default(0),
  limit: z.int().min(1).max(1000).default(200),
})
/** A search with its defaults filled in, and one kept among the 合集. */
export type MaterialSearch = z.output<typeof materialQuerySchema>
export type SavedSearch = z.output<typeof savedSearchSchema>

/**
 * Whether a file has been read for its size, colours and the rest. A failed one has a `reason`, and so has one that waits
 * for more than its turn, such as an FFmpeg that is not there.
 */
export type FileState = 'waiting' | 'ready' | 'failed'

/** How far `MaterialTile.similar` counts: one with so many may have more, which 找相似 finds. */
export const MOST_SIMILAR = 100

/** What a grid shows of a material or a result. */
export interface MaterialTile {
  id: string
  kind: MediaKind
  name: string
  /** Its file, by which that and its small pictures are served (`materialUrl`, `materialThumbUrl`). */
  hash: string
  width?: number
  height?: number
  /** Seconds, of a video or sound. */
  duration?: number
  /** Of a sound: up to 200 peaks over its length, 0 to 255 for the loudest. */
  wave?: number[]
  /** How many others look like it, up to `MOST_SIMILAR`. */
  similar: number
  state: FileState
  reason?: string
  /** Its file is in linked folders alone: deleting it leaves the file there. */
  linked?: true
  /** None of those folders is there now, so its small picture is all there is to show or use of it. */
  away?: true
  /** Of a result: a card has it marked 喜欢. */
  liked?: true
}

/** A card of a project: the key the project list gives the project, the project's name, and the card's node. */
const projectCard = z.strictObject({ key: z.string(), name: z.string(), node: z.string() })
export type ProjectCard = z.output<typeof projectCard>

/** One time a material was brought in: how, and what was said of it then. */
export interface MaterialSource {
  how: 'dropped' | 'pasted' | 'chosen' | 'web' | 'frame' | 'result'
  at: number
  /** The file's name. */
  name?: string
  page?: string
  title?: string
  author?: string
  licence?: string
  /** The material a frame of it was taken from. */
  from?: string
  /** The card whose result it was, `title` being that card's name. */
  project?: ProjectCard
}

/** Where a file lies in a linked folder: the folder's id, and the path from there, with `/`. */
export interface MaterialPlace {
  folder: string
  path: string
}

/** What the file of a material says of its rights, beside its author and licence. */
export interface MaterialRights {
  copyright?: string
  /** What it may be used for, in its owner's words. */
  terms?: string
  /** Where its licence can be read, or got. */
  url?: string
  /** Whether AI made it, as it is marked: all of it, a part, or perhaps. */
  ai?: 'made' | 'partly' | 'maybe'
}

/** Everything a page shows of one material, or of one result, which nothing is noted of. */
export interface MaterialDetail extends MaterialTile {
  format: string
  bytes: number
  /** When it was added, or made. */
  added: number
  /** When it went into the 回收站. */
  deleted?: number
  note: string
  aspects: Aspect[]
  /** Up to five, as `#rrggbb`, with the share of the picture each has, the largest first. */
  colours: { hex: string; share: number }[]
  /**
   * The prompt it was made with, empty for none, as its card or its file said, and the importer that read it in the file,
   * by name. Without it, nothing is known to make the material anew from.
   */
  made?: { prompt: string; from?: string }
  /** The whole recipe it was kept with. */
  recipe?: Recipe
  /** As a person or the page it came from said, else as its file does. */
  author?: string
  licence?: string
  rights?: MaterialRights
  /** The newest first; none for one that is only in linked folders. */
  sources: MaterialSource[]
  places: MaterialPlace[]
  /** The 合集 it is in, by id. */
  collections: string[]
  /** Those that look like it, the closest first. */
  alike: MaterialTile[]
  /** Of a result alone: where it is, the model it was made with, and the material that has the same file. */
  result?: { project: ProjectCard; asset: string; model?: string; seed?: number; material?: string }
}

export interface MaterialsPage {
  tiles: MaterialTile[]
  /** How many match in all. */
  total: number
  /** By facet and value, how many would match with that value asked in place of the facet's others. */
  facets: Record<MaterialFacet, Record<string, number>>
}

/** A 合集, or a search kept among them. */
export interface MaterialCollection {
  id: string
  name: string
  /** The 合集 it stands in. */
  parent: string | null
  /** The file its cover shows: the one chosen, else its newest that has a picture. */
  cover: string | null
  /** Those in it and in the 合集 inside it, each once. How many a kept search finds, `countSavedSearches` tells. */
  count?: number
  /** Of a kept search, what it searches. */
  query?: SavedSearch
}

/** A folder a person linked, whose files are listed where they lie, never copied, moved or changed. */
export interface LinkedFolder {
  id: string
  /** On the kernel's machine. */
  path: string
  /** How many of its files the library lists. */
  count: number
  /** It is being looked through. */
  looking?: true
  /** It cannot be opened, as when its drive is not connected. What is in it stays listed. */
  missing?: true
  /** Why it is missing, or what is wrong with it. */
  reason?: string
}

/** How the library stands, as the `materials` channel tells it. */
export interface MaterialsState {
  /** Raised by every change, so that a page knows when to search again. */
  revision: number
  /** How many each list holds. */
  counts: Record<'all' | 'unsorted' | 'bin' | 'results', number>
  /** The person's projects are being looked through for what they made. */
  looking?: true
  /** In the order they were made. */
  collections: MaterialCollection[]
  /** In the order they were linked. */
  folders: LinkedFolder[]
  /** Files not read yet, and files that could not be. */
  left: number
  failed: number
  /** Of those not read yet, how many wait for more than their turn, by what they wait for. */
  held: { reason: string; count: number }[]
  /**
   * The index was damaged, or the app ended before it was closed: how many files that it did not list were taken in again.
   * In the place of a damaged one is its copy, which has all that was sorted until `from`, or a new one, if that is null.
   */
  restored?: { from?: number | null; found: number }
}

/** A file 素材库 could not read. */
export interface MaterialProblem {
  /** The material or result whose file it is, or for one that got no further than being found in a linked folder, where. */
  id?: string
  place?: MaterialPlace
  name: string
  reason: string
}

const line = (max: number) => z.string().trim().min(1).max(max)
const note = z.string().max(10_000)

/** What may be said of a file when it is brought in. */
const said = {
  /** The file's name. */
  name: line(300).optional(),
  how: z.enum(['dropped', 'pasted', 'chosen', 'web', 'result']).default('dropped'),
  page: z
    .url({ protocol: /^https?$/ })
    .max(4000)
    .optional(),
  title: line(500).optional(),
  author: line(300).optional(),
  licence: line(300).optional(),
  note: note.optional(),
  /** What it was made with, when its file does not say. */
  recipe: recipeSchema.optional(),
  /** The video it is a frame of. */
  from: z.uuid().optional(),
  /** The card whose result it is. */
  project: projectCard.optional(),
}
/**
 * A file to keep: one sent to `POST /materials`, by the id that answered, one on the kernel's machine, or a result, which
 * brings its card's name, its recipe and where it was made along.
 */
export const materialEntrySchema = z.union([
  z.strictObject({ upload: z.uuid(), ...said }),
  z.strictObject({ path: absolutePath('素材文件'), ...said }),
  z.strictObject({
    result: resultId.describe(
      'Selected generation id from inspect_item or tiles[].id from queryMaterials in:"results", not the asset filename or hash.',
    ),
  }),
])
export type MaterialEntry = z.output<typeof materialEntrySchema>

/**
 * What became of a file to keep: a new material, one that was there already, one brought back from the 回收站, or the
 * reason it was not taken.
 */
export type AddedMaterial = { id: string; was: 'new' | 'there' | 'bin' } | { reason: string }

const changes = <T extends z.ZodType>(list: T) => z.strictObject({ add: list, remove: list }).partial()
/** What to change on materials, on every one of them alike. */
export const materialChangeSchema = z
  .strictObject({ name: line(300), note, aspects: changes(aspects), collections: changes(z.array(z.uuid())) })
  .partial()
export type MaterialChange = z.output<typeof materialChangeSchema>

/** A 合集 to make, or with its `id` to change: what is left out stays, and null empties. One with a `query` is a kept search. */
export const collectionSchema = z
  .strictObject({
    id: z.uuid().optional(),
    name: line(100).describe('Required for a new collection. Supply id to update an existing one.').optional(),
    parent: z.uuid().nullable().optional(),
    cover: z.uuid().nullable().optional(),
    query: savedSearchSchema.optional(),
  })
  .refine(({ id, name }) => id !== undefined || name !== undefined, '合集需要名称')
export type CollectionChange = z.output<typeof collectionSchema>
