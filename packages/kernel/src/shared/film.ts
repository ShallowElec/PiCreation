/**
 * A film is kept as one record for each thing people edit, so an undo, a refused save and a damaged record each concern
 * that thing alone. A record's id says what it is: its type, the episode it belongs to and the item. `readFilm` puts the
 * records together as the `Film` the interface works with, and `filmEdit` takes an edit of one apart again.
 */
import { equal, type NodeRecord, type Restate } from '@picreation/core'
import { outputOptions } from './calls/film'
import { z } from 'zod'
import { findingSchema, preferenceSchema, type CreativePreference } from './finish'
import { isFilmType, type FilmType } from './nodeTypes'
import { rateAt, sourceAt } from './retime'
import { storySchema, type StoryDraft } from './story'
import { suggestionSchema, type StorySuggestion } from './storySuggestions'
import { boardClips, cutRecordSchema, emptyCut, laidOut, sourceSchema, tied } from './timeline'
import type { CutRecord, DrawnSound, PlayedClip, SoundClip, StoredCut } from './timeline'

const id = z.string().min(1).max(256)
const title = z.string().trim().min(1).max(128)
const created = z.int().nonnegative()
const unique = (items: readonly { id: string }[]) => new Set(items.map((item) => item.id)).size === items.length

export const entityKinds = ['character', 'place', 'prop', 'voice', 'world', 'style'] as const
const revision = z.strictObject({
  id,
  created,
  notes: z.string(),
  avoid: z.string(),
  references: z.array(sourceSchema),
  variant: z.string(),
})
export type EntityRevision = z.infer<typeof revision>
const reference = z.strictObject({ entityId: id, revisionId: id })
type Reference = z.infer<typeof reference>

/** What a record of each type holds. Its item's id and its episode are in its own id, so they are not repeated here. */
export const filmRecords = {
  episode: z.strictObject({ name: title, created }),
  story: storySchema,
  'story-version': z.strictObject({ name: title, created, story: storySchema }),
  suggestion: suggestionSchema.omit({ id: true }),
  'story-request': z
    .strictObject({
      id,
      agentId: id,
      scene: z.string().trim().min(1).max(256),
      source: z.string().min(1).max(6000),
      anchor: z.strictObject({ start: z.int().nonnegative(), end: z.int().nonnegative() }),
    })
    .refine((request) => request.anchor.end - request.anchor.start === request.source.length, '选区长度不符'),
  shot: z.strictObject({
    references: z.array(reference),
    /** Whether a person said what it has; false while that is what its words name (`shotNames.ts`). */
    chosen: z.boolean().optional(),
    /** The card chosen to show the shot (`shots.ts` `shotShows`). */
    card: id.optional(),
    /**
     * Every shot that was joined to this one, with the card that showed it (`shotPlaces.ts` `shotNow`): a clip, a comment or a
     * card of somebody who did not know can still name it.
     */
    joined: z.array(z.strictObject({ shot: id, card: id.optional() })).optional(),
  }),
  cut: cutRecordSchema,
  preference: preferenceSchema,
  review: z.strictObject({
    finding: findingSchema
      .extend({ itemFile: sourceSchema.shape.asset.optional(), referenceFile: sourceSchema.shape.asset.optional() })
      .optional(),
    cutId: id,
    created,
    /**
     * Seconds from the start of the cut, so that the comment stays at its moment whatever the cut's rate. It is there while no
     * clip has its picture: where it was made or, once an edit took the last such clip out, where it was shown until then.
     */
    time: z.number().nonnegative(),
    /** The picture it is about (`reviews.ts`). */
    clip: z
      .strictObject({
        id,
        shot: id.optional(),
        file: sourceSchema.shape.asset.optional(),
        /** Seconds into the clip. */
        time: z.number().nonnegative(),
        /** The second of the file, which a video shows wherever its clip is trimmed or slipped to and however fast it plays. */
        second: z.number().nonnegative().optional(),
      })
      .optional(),
    text: z.string(),
    author: z.string(),
    assignee: z.string(),
    status: z.enum(['open', 'changed', 'approved']),
  }),
  export: z.strictObject({
    ...outputOptions.pick({ range: true, quality: true }).shape,
    cutId: id,
    name: title,
    created,
    video: sourceSchema,
    frames: z.int().positive(),
    fps: z.int().positive(),
    stills: z.array(sourceSchema).length(3),
    audio: z.boolean(),
    black: z.array(z.strictObject({ start: z.number().nonnegative(), end: z.number().nonnegative() })),
    warnings: z
      .array(
        z.strictObject({
          code: z.enum([
            'black',
            'silence',
            'duration-drift',
            'encoder',
            'incomplete-media',
            'caption-size',
            'caption-height',
            'black-border',
            'subject-crop',
            'caption-cover',
            'visual-unchecked',
          ]),
          message: z.string(),
          start: z.number().optional(),
          end: z.number().optional(),
        }),
      )
      .optional(),
    subtitles: z.string().optional(),
  }),
  entity: z
    .strictObject({
      name: title,
      kind: z.enum(entityKinds),
      revisions: z.array(revision).min(1).refine(unique),
      current: id,
      created,
    })
    .refine((e) => e.revisions.some((r) => r.id === e.current), '找不到当前设定'),
  material: z.strictObject({ source: sourceSchema, tags: z.array(z.string()), collection: z.string(), origin: z.string(), created }),
} satisfies Record<FilmType, z.ZodType>

/** The fields of the records that hold prose, in which several people can write at once; see `NodeTypeDef.prose`. */
export const filmProse: Partial<Record<FilmType, readonly string[]>> = {
  story: ['script', 'shots.action', 'shots.source', 'shots.sound', 'shots.references'],
  cut: ['direction', 'captions.text', 'sounds.transcript'],
  review: ['text'],
  preference: ['text'],
  entity: ['revisions.notes', 'revisions.avoid'],
}

/** What people call a record of each type. */
export const filmTypeNames: Record<FilmType, string> = {
  episode: '剧集',
  story: '剧本与分镜',
  'story-version': '剧本版本',
  suggestion: '分镜建议',
  'story-request': '分镜请求',
  shot: '镜头',
  cut: '剪辑',
  review: '批注',
  preference: '创作偏好',
  export: '导出记录',
  entity: '设定',
  material: '素材',
}

type Item<T extends FilmType> = { id: string } & z.infer<(typeof filmRecords)[T]>
export type Material = Item<'material'>
export type Entity = Omit<Item<'entity'>, 'created'>
export type Review = Item<'review'>
export type FilmExport = Item<'export'>
export type ExportWarning = NonNullable<FilmExport['warnings']>[number]

export function visualRisk(code: ExportWarning['code']): boolean {
  return code === 'black-border' || code === 'subject-crop' || code === 'caption-cover' || code === 'visual-unchecked'
}

export interface Episode {
  id: string
  name: string
  story: StoryDraft
  history: Item<'story-version'>[]
  suggestions?: StorySuggestion[]
  storyRequest?: z.infer<(typeof filmRecords)['story-request']>
  /** As they are stored: what one plays is worked out from the storyboard and the cards (`followCut.ts`). */
  cuts: StoredCut[]
  /** The cut open: the first, unless whoever reads the film has another open (`openFilm`). */
  activeCut: string
  shots: Item<'shot'>[]
  reviews: Review[]
  exports: FilmExport[]
}

export interface Film {
  episodes: Episode[]
  entities: Entity[]
  materials: Material[]
  preferences?: CreativePreference[]
}

/** The types an episode has one record of, whose id ends with the episode's. */
const SINGLE: ReadonlySet<FilmType> = new Set(['episode', 'story', 'story-request'])
/** The types the whole series shares. */
const SHARED: ReadonlySet<FilmType> = new Set(['entity', 'material', 'preference'])

/** The episode a film and the cut an episode start with. Whoever writes to one first gives it the same id. */
const FIRST_EPISODE = 'episode-1'
export const FIRST_CUT = 'cut-1'

/** The id of the record of `type` for what `path` leads to: the episode, the item, or the one and then the other. */
export const filmId = (type: FilmType, ...path: string[]): string => [type, ...path].join('/')

export interface FilmPlace {
  type: FilmType
  episode?: string
  item?: string
}

/** What the record `id` is, or null when the id is not one of a film's. An episode's own id never holds a slash. */
export function filmPlace(id: string): FilmPlace | null {
  const [type, first, ...rest] = id.split('/')
  if (!isFilmType(type) || !first) return null
  if (SHARED.has(type)) return { type, item: [first, ...rest].join('/') }
  if (SINGLE.has(type)) return rest.length === 0 ? { type, episode: first } : null
  const item = rest.join('/')
  return item ? { type, episode: first, item } : null
}

export function emptyEpisode(id: string, name: string): Episode {
  return {
    id,
    name,
    story: { title: '', script: '', shots: [] },
    history: [],
    cuts: [emptyCut(FIRST_CUT)],
    activeCut: FIRST_CUT,
    shots: [],
    reviews: [],
    exports: [],
  }
}

type Params = Record<string, unknown>
/** A document's nodes, or what stands in their place in a project file nobody has checked yet. */
type Nodes = Readonly<Record<string, unknown>>
const paramsOf = (nodes: Nodes, id: string) => (nodes[id] as { params?: Params } | undefined)?.params

interface Read {
  id: string
  place: FilmPlace
  created: number
  /** The item the record stands for, or undefined when its type refuses what it holds. */
  value?: unknown
}

/** Records never change once stored, so each is checked once. */
const reads = new WeakMap<object, Read | null>()

function readRecord(id: string, node: unknown): Read | null {
  if (typeof node !== 'object' || node === null || !isFilmType((node as { type?: unknown }).type)) return null
  const known = reads.get(node)
  if (known !== undefined) return known
  const { type, params } = node as { type: FilmType; params: Params }
  const place = filmPlace(id)
  const read =
    place?.type !== type
      ? null
      : filmRecords[type].safeParse(params).success
        ? { id, place, created: Number(params['created'] ?? 0), value: valueOf(place, params) }
        : { id, place, created: 0 }
  reads.set(node, read)
  return read
}

/** The item of a record: what it holds under its item's id, without what only keeps its place in a list. */
function valueOf({ type, item }: FilmPlace, params: Params): unknown {
  if (item === undefined) return params
  if (type !== 'cut' && type !== 'entity') return { id: item, ...params }
  const { created: _, ...own } = params
  return type === 'cut' ? cutOf(item, own as Omit<CutRecord, 'created'>) : { id: item, ...own }
}

/**
 * The cut a record holds, without what says nothing in it, as undoing one step among others can leave it: which sound a
 * caption belongs to when that is gone.
 */
function cutOf(id: string, cut: Omit<CutRecord, 'created'>): StoredCut {
  const sounds = new Set(cut.sounds.map((sound) => sound.id))
  return {
    id,
    ...cut,
    captions: cut.captions.map(({ soundId, ...caption }) =>
      soundId !== undefined && sounds.has(soundId) ? { ...caption, soundId } : caption,
    ),
  }
}

/**
 * What a write made of a shot's record where others changed since which shots are joined to it: then no merge takes one of
 * those out, nor the card named to show the shot, without which another's picture could. The storyboards tell which of them
 * are shots of their own again (`shots.ts` `joinsFollowed`).
 */
export const restateJoins: Restate<NodeRecord> = (ends, versions) => {
  const recordOf = ({ params }: NodeRecord) => params as z.infer<typeof filmRecords.shot>
  const first = versions[0]!
  const { card: named, joined: there = [] } = recordOf(versions.at(-1)!)
  if (equal(there, recordOf(first).joined ?? [])) return ends
  const say = (node: NodeRecord): NodeRecord => {
    const { card: own, joined: had = [], ...params } = recordOf(node)
    const isFirst = node === first
    const card = isFirst ? named && own : (own ?? named)
    const all = [...Map.groupBy([...there, ...had], ({ shot }) => shot).values()]
    const joined = isFirst ? there : all.map((same) => same.find((one) => one.card !== undefined) ?? same[0]!)
    return { ...node, params: { ...params, ...(card !== undefined && { card }), ...(joined.length && { joined }) } }
  }
  return [say(ends[0]), say(ends[1])]
}

/**
 * What a write made of a cut, with every start that nobody moved since written as in the last of `versions` (`Restate`). An
 * edit of the picture writes anew what stands on it, and one of a sound the captions there.
 */
export const restateStarts: Restate<NodeRecord> = ([before, after], versions) => {
  const starts = versions.map(startsOf)
  const say = (node: NodeRecord, other: NodeRecord): NodeRecord => {
    // What the write left as it was is no part of it.
    const same = new Set<unknown>(itemsOf(other))
    const anew = <T extends CutRecord['sounds' | 'captions'][number]>(item: T): T => {
      if (same.has(item)) return item
      let start: SoundClip['start'] = item.start
      for (const [i, version] of starts.entries()) {
        const [was, now] = [starts[i - 1]?.get(item.id), version.get(item.id)]
        if (was && now && equal(start, was.place) && stayed(was, now)) start = now.place
      }
      return start === item.start ? item : { ...item, start }
    }
    const { sounds, captions } = node.params as CutRecord
    return { ...node, params: { ...node.params, sounds: sounds.map(anew), captions: captions.map(anew) } }
  }
  return [say(before, after), say(after, before)]
}

const itemsOf = ({ params }: NodeRecord) => [...(params as CutRecord).sounds, ...(params as CutRecord).captions]

/** A start as it is written, the frame of the cut it reads, the clip or the sound it stands on, and the clip that has the file of that. */
interface Standing {
  place: SoundClip['start']
  frame: number
  on: PlayedClip | DrawnSound | undefined
  clip: PlayedClip | undefined
  clips: ReadonlyMap<string, PlayedClip>
}

/** Whether nobody moved what stood at `was` and stands at `now`: it reads the same frame, or is still on the same picture. */
function stayed(was: Standing, now: Standing): boolean {
  const [from, to] = [tied(was.place)?.[0], tied(now.place)?.[0]]
  // Someone has linked the sound, let go of it or linked it to another clip. A clip that is split takes it to a new one.
  if (from !== to && (!from || !to || (was.clips.has(to) && now.clips.has(from)))) return false
  if (was.frame === now.frame) return true
  const [a, b] = [was.on, now.on]
  if (!a || a.id !== b?.id) return false
  const [first, then] = inPoints(was, now)
  // While its clip stays as it was, another place on it is another picture.
  if (first === then && a.frames === b.frames && a.speed === b.speed && equal(a.retime, b.retime)) return false
  // In-points are whole frames of the file, and places whole frames of the cut.
  const off = Math.abs(pictureAt(b, now.frame, then) - pictureAt(a, was.frame, first))
  return off < 1 || off <= Math.abs(rateAt(b, now.frame - b.start)) / 2
}

/**
 * From which frame of its file on what `was` and `now` stand on plays; none for a still. The record of a cut does not say
 * which version a clip that follows its shot plays: it is the one in which that was trimmed in between, if it was.
 */
function inPoints(was: Standing, now: Standing): (number | undefined)[] {
  const [a, b] = [was.clip, now.clip]
  if (!a || !b || a.source || b.source)
    return [was, now].map(({ on }) => (on!.source && on!.source.kind !== 'image' ? on!.inFrame : undefined))
  const at = (clip: PlayedClip, file: string) => clip.trims?.[file] ?? clip.from ?? 0
  const file = Object.keys({ ...a.trims, ...b.trims }).find((file) => at(a, file) !== at(b, file))
  if (!file && !a.retime && !b.retime) return [undefined, undefined]
  return [was, now].map(({ on, clip }) => {
    // For a ramp or a reverse, laidOut has already sliced a detached sound's source window.
    const offset = clip!.retime ? on!.inFrame - clip!.inFrame : (on!.start - clip!.start) * clip!.speed
    return (file === undefined ? (clip!.from ?? 0) : at(clip!, file)) + offset
  })
}

/** The frame of its file that `item` shows or plays at a frame of the cut, from its in-point on. A still counts back from its end. */
const pictureAt = (item: PlayedClip | DrawnSound, frame: number, inPoint: number | undefined) => {
  const local = frame - item.start
  if (inPoint === undefined || item.retime?.freeze) return (local - item.frames) * item.speed
  return sourceAt(item, local) + (inPoint - item.inFrame)
}

const placed = new WeakMap<NodeRecord, ReadonlyMap<string, Standing>>()

/** Every start in the record of a cut that says where something is played or left out. */
function startsOf(node: NodeRecord) {
  const known = placed.get(node)
  if (known) return known
  const cut = node.params as CutRecord
  const { clips, sounds, captions } = laidOut({ ...cut, clips: cut.clips.map((clip) => ({ name: '', inFrame: 0, ...clip })) })
  const standing = ({ item: { start: place }, start: frame }: { item: { start: SoundClip['start'] }; start: number }): Standing => {
    const id = typeof place === 'number' ? '' : place[0]
    const sound = sounds.get(id)
    const clip = clips.get(sound && !sound.item.source ? tied(sound.item.start)![0] : id)
    return { place, frame, on: clips.get(id) ?? sound?.drawn, clip, clips }
  }
  const starts = new Map([...sounds, ...captions].map(([id, laid]) => [id, standing(laid)]))
  placed.set(node, starts)
  return starts
}

export interface FilmRead {
  film: Film
  /** The ids of the records left out, as their types refuse what they hold. */
  unreadable: string[]
}

/** The film read last. An edit of a card changes the document and no record of the film, which then stays the same object. */
let last: { records: readonly Read[]; read: FilmRead } | undefined

/**
 * The film `nodes` hold. An undo or a deletion by someone else can leave any set of its records, so each is read by
 * itself: an episode is there while any record of it is, and what refers to something gone refers to nothing.
 */
export function readFilm(nodes: Nodes): FilmRead {
  const records = Object.entries(nodes).flatMap(([id, node]) => readRecord(id, node) ?? [])
  if (last?.records.length !== records.length || last.records.some((record, i) => record !== records[i]))
    last = { records, read: assemble(records) }
  return last.read
}

const byTime = (a: { created: number; id: string }, b: { created: number; id: string }) =>
  a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

function assemble(records: readonly Read[]): FilmRead {
  const lists = Map.groupBy(records.filter((record) => record.value !== undefined).sort(byTime), ({ place: { type, episode } }) =>
    episode === undefined ? type : filmId(type, episode),
  )
  const list = <T>(type: FilmType, episode?: string) =>
    (lists.get(episode === undefined ? type : filmId(type, episode)) ?? []).map((record) => record.value as T)

  const entities = list<Entity>('entity')
  const preferences = list<CreativePreference>('preference')
  const revisions = new Map(entities.map((entity) => [entity.id, new Set(entity.revisions.map((r) => r.id))]))
  const there = (ref: Reference) => revisions.get(ref.entityId)?.has(ref.revisionId) ?? false

  const ids = new Set(records.flatMap(({ place }) => place.episode ?? []))
  // Adding an episode gives each one a record of its own, so until one has such a record the film has its first episode.
  if (!records.some(({ place }) => place.type === 'episode')) ids.add(FIRST_EPISODE)
  const own = (episode: string) => lists.get(filmId('episode', episode))?.[0]
  const places = [...ids]
    // One whose own record is gone comes after those whose records say when they were made.
    .map((id) => ({ id, created: own(id)?.created ?? (id === FIRST_EPISODE ? 0 : Number.MAX_SAFE_INTEGER) }))
    .sort(byTime)
  const episodes = places.map(({ id }, i): Episode => {
    const name = (own(id)?.value as { name: string } | undefined)?.name ?? `第 ${i + 1} 集`
    const empty = emptyEpisode(id, name)
    const stored = list<StoredCut>('cut', id)
    const cuts = stored.length ? stored : empty.cuts
    const suggestions = list<StorySuggestion>('suggestion', id)
    const [storyRequest] = list<NonNullable<Episode['storyRequest']>>('story-request', id)
    return {
      id,
      name,
      story: list<StoryDraft>('story', id)[0] ?? empty.story,
      history: list('story-version', id),
      ...(suggestions.length ? { suggestions } : {}),
      ...(storyRequest ? { storyRequest } : {}),
      cuts,
      activeCut: cuts[0]!.id,
      shots: list<Item<'shot'>>('shot', id).map((shot) =>
        shot.references.every(there) ? shot : { ...shot, references: shot.references.filter(there) },
      ),
      reviews: list('review', id),
      exports: list<FilmExport>('export', id).reverse(),
    }
  })
  return {
    film: { episodes, entities, materials: list('material'), ...(preferences.length && { preferences }) },
    unreadable: records.flatMap((record) => (record.value === undefined ? record.id : [])),
  }
}

/** What a person has open: the episode and, in each episode, the cut. It is their own view, which no project holds. */
export const openedSchema = z.strictObject({ episode: z.string().optional(), cuts: z.record(z.string(), z.string()) })
export type Opened = z.infer<typeof openedSchema>

export interface OpenFilm extends Film {
  activeEpisode: string
}

/** `film` with what `opened` says is open. What was never chosen, or is gone since, opens as the first. */
export function openFilm(film: Film, opened: Opened): OpenFilm {
  const episodes = film.episodes.map((episode) => {
    const cut = opened.cuts[episode.id]
    return cut !== episode.activeCut && episode.cuts.some((c) => c.id === cut) ? { ...episode, activeCut: cut! } : episode
  })
  return { ...film, episodes, activeEpisode: (episodes.find((e) => e.id === opened.episode) ?? episodes[0]!).id }
}

export const activeEpisode = (film: OpenFilm) => film.episodes.find((e) => e.id === film.activeEpisode)!
export const activeCut = (episode: Episode) => episode.cuts.find((c) => c.id === episode.activeCut)!

export function replaceEpisode<F extends Film>(film: F, episode: Episode): F {
  return { ...film, episodes: film.episodes.map((e) => (e.id === episode.id ? episode : e)) }
}

/** The bin reopens in creation order. Equal timestamps would let random IDs reorder a sequence imported in one tick. */
export function newMaterials(existing: readonly Material[], incoming: readonly Material[]): Material[] {
  const seen = new Set(existing.map((item) => item.source.asset))
  let last = existing.at(-1)?.created ?? -1
  const added: Material[] = []
  for (const item of incoming) {
    if (seen.has(item.source.asset)) continue
    seen.add(item.source.asset)
    last = Math.max(last + 1, item.created)
    added.push(item.created === last ? item : { ...item, created: last })
  }
  return added
}

/** A shot an edit makes one with the shot `to`, whose cards on the canvas it has from then on. */
export interface JoinedShot {
  shot: string
  to: string
}

/** What `film.save` takes: the records to store, the ids of those to remove, and the shots it makes one, which its step is named by. */
export interface FilmEdit {
  put: { id: string; params: Params }[]
  remove: string[]
  joined?: JoinedShot[]
}

/** A comparison must see exactly the same optional fields as the saved record, even before the person accepts it. */
export function cutInEdit(edit: FilmEdit, episode: string, item: string): StoredCut | undefined {
  const id = filmId('cut', episode, item)
  const record = edit.put.find((entry) => entry.id === id)
  return record && (valueOf({ type: 'cut', item }, record.params) as StoredCut)
}

/** What each record of `film` holds, by the record's id, but for when an episode, a cut or an entity was made. */
function recordsOf(film: Film): Map<string, Params> {
  const records = new Map<string, Params>()
  const add = (type: FilmType, path: string[], items: readonly { id: string }[]) => {
    for (const { id, ...params } of items) records.set(filmId(type, ...path, id), params)
  }
  add('entity', [], film.entities)
  add('material', [], film.materials)
  add('preference', [], film.preferences ?? [])
  for (const episode of film.episodes) {
    records.set(filmId('episode', episode.id), { name: episode.name })
    records.set(filmId('story', episode.id), { ...episode.story })
    if (episode.storyRequest) records.set(filmId('story-request', episode.id), episode.storyRequest)
    add('story-version', [episode.id], episode.history)
    add('suggestion', [episode.id], episode.suggestions ?? [])
    add('shot', [episode.id], episode.shots)
    add('cut', [episode.id], episode.cuts)
    add('review', [episode.id], episode.reviews)
    add('export', [episode.id], episode.exports)
  }
  return records
}

/**
 * What the film `nodes` hold shows by itself in the place of a record whenever they do not hold it, as that record would
 * hold it: an episode has a script and, until a cut of it is stored, a first cut, a film without a stored episode has a
 * first one, and a shot is bound to nothing. The first cut has the clips of the storyboard that its record says it took.
 */
export function shownRecord({ id, params }: { id: string; params: Params }, nodes: Nodes): Params | undefined {
  const place = filmPlace(id)
  if (place?.type === 'shot') return { references: [] }
  const first = id === filmId('episode', FIRST_EPISODE)
  if (!place || !(first || place.type === 'story' || place.type === 'cut')) return undefined
  const { [id]: _, ...others } = nodes
  if (first && Object.values(others).some((node) => (node as { type?: unknown }).type === 'episode')) return undefined
  const episode = readFilm(others).film.episodes.find((e) => e.id === place.episode) ?? emptyEpisode(place.episode!, '')
  const shown = recordsOf({ episodes: [episode], entities: [], materials: [] }).get(id)
  const { board } = place.type === 'cut' ? (params as CutRecord) : {}
  const taken = board && { board, clips: boardClips(board) }
  return shown && 'created' in params ? { ...shown, ...taken, created: params['created'] } : shown
}

/** The records to write to `nodes` for an edit that made `to` of `from`: what it changed and nothing else. */
export function filmEdit(from: Film, to: Film, nodes: Nodes, now: number): FilmEdit {
  // A new episode is compared with what reading shows of one that has nothing yet, so its empty script and first cut are
  // stored by whoever first writes to them, and undoing the new episode leaves what others wrote in it.
  const old = new Map(from.episodes.map((episode) => [episode.id, episode]))
  for (const { id } of to.episodes) if (!old.has(id)) old.set(id, emptyEpisode(id, ''))
  const before = recordsOf({ ...from, episodes: [...old.values()] })
  const after = recordsOf(to)
  const changed = new Set<string>()
  for (const [id, params] of after) {
    if (equal(params, before.get(id))) continue
    // As the document will hold it: a field the interface set to undefined is none there, which alone changes nothing.
    const held = JSON.parse(JSON.stringify(params)) as Params
    after.set(id, held)
    if (!equal(held, before.get(id))) changed.add(id)
  }
  // These lists read in the order their items were made: one that is new comes after the one it follows, whatever the
  // clock of the computer that made that one said. A list that got longer or shorter ends what the film only showed in it by
  // itself, which then needs a record to stay.
  const ordered = (type: FilmType, path: string[], items: readonly { id: string }[], had: readonly { id: string }[], first?: string) => {
    const other = items.length !== had.length || items.some((item) => !had.some(({ id }) => id === item.id))
    let time = -1
    for (const item of items) {
      const id = filmId(type, ...path, item.id)
      time = Number(paramsOf(nodes, id)?.['created'] ?? (item.id === first ? 0 : Math.max(now, time + 1)))
      if (other && !nodes[id]) changed.add(id)
      if (changed.has(id)) after.set(id, { ...after.get(id), created: time })
    }
  }
  ordered('entity', [], to.entities, from.entities)
  ordered('episode', [], to.episodes, from.episodes, FIRST_EPISODE)
  for (const { id, cuts } of to.episodes) ordered('cut', [id], cuts, old.get(id)!.cuts, FIRST_CUT)
  return {
    put: [...changed].map((id) => ({ id, params: after.get(id)! })).filter(({ id, params }) => !equal(params, paramsOf(nodes, id))),
    remove: [...before.keys()].filter((id) => !after.has(id) && nodes[id]),
  }
}

/** The record `id` of `nodes` as people know it, also one its type refuses: 「第 2 集」的剧本, 剪辑「预告片」, 设定「林晚」. */
export function filmName(nodes: Nodes, id: string): string {
  const { type, episode: of, item } = filmPlace(id)!
  const episode = readFilm(nodes).film.episodes.find((e) => e.id === of)
  const quoted = (value: unknown) => (typeof value === 'string' && value.trim() ? `「${value.trim().slice(0, 20)}」` : '')
  const at = quoted(episode?.name)
  if (type === 'episode') return `剧集${at}`
  if (type === 'story') return `${at}的剧本`
  if (type === 'shot') {
    const index = episode?.story.shots.findIndex((shot) => shot.id === item) ?? -1
    return `${at}的镜头${index < 0 ? '' : ` ${episode!.story.shots[index]!.number.trim() || index + 1}`}`
  }
  const params = paramsOf(nodes, id)
  const source = params?.['source'] as { name?: unknown } | undefined
  const name = quoted(params?.['name'] ?? params?.['title'] ?? params?.['text'] ?? source?.name)
  return name ? filmTypeNames[type] + name : `${at && `${at}的`}${filmTypeNames[type]}`
}
