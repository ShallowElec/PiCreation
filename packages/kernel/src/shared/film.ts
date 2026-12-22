/** Work shared by a series lives outside the individual episodes. Only the open episode uses the live story node. */
import { z } from 'zod'
import { storySchema, type StoryDraft } from './story'
import { suggestionSchema } from './storySuggestions'
import { cutSchema, emptyCut, sourceSchema } from './timeline'

const id = z.string().min(1).max(256)
const title = z.string().trim().min(1).max(128)
const created = z.int().nonnegative()
const unique = (items: readonly { id: string }[]) => new Set(items.map((item) => item.id)).size === items.length

const material = z.strictObject({
  id,
  source: sourceSchema,
  tags: z.array(z.string()),
  collection: z.string(),
  origin: z.string(),
  created,
})
export type Material = z.infer<typeof material>

export const entityKinds = ['character', 'place', 'prop', 'voice', 'world', 'style'] as const
const revision = z.strictObject({
  id,
  created,
  notes: z.string(),
  avoid: z.string(),
  references: z.array(sourceSchema),
  variant: z.string(),
})
const entity = z
  .strictObject({
    id,
    name: title,
    kind: z.enum(entityKinds),
    revisions: z.array(revision).min(1).refine(unique),
    current: id,
  })
  .refine((e) => e.revisions.some((r) => r.id === e.current), '找不到当前设定')
export type Entity = z.infer<typeof entity>
export type EntityRevision = z.infer<typeof revision>

const reference = z.strictObject({ entityId: id, revisionId: id })
const take = z.strictObject({
  id,
  shotId: id,
  source: sourceSchema,
  created,
  references: z.array(reference),
  notes: z.string(),
  by: z.string(),
})
export type Take = z.infer<typeof take>
const review = z.strictObject({
  id,
  cutId: id,
  created,
  frame: z.int().nonnegative(),
  text: z.string(),
  author: z.string(),
  assignee: z.string(),
  status: z.enum(['open', 'changed', 'approved']),
})
export type Review = z.infer<typeof review>
const render = z.strictObject({
  id,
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
        code: z.enum(['black', 'silence', 'duration-drift', 'encoder']),
        message: z.string(),
        start: z.number().optional(),
        end: z.number().optional(),
      }),
    )
    .optional(),
  subtitles: z.string().optional(),
})
export type FilmExport = z.infer<typeof render>

const snapshot = z.strictObject({ id, name: title, created, story: storySchema })
const storyRequest = z
  .strictObject({
    id,
    agentId: id,
    scene: z.string().trim().min(1).max(256),
    source: z.string().min(1).max(6000),
    anchor: z.strictObject({ start: z.int().nonnegative(), end: z.int().nonnegative() }),
  })
  .refine((request) => request.anchor.end - request.anchor.start === request.source.length, '选区长度不符')
const episodeSchema = z
  .strictObject({
    id,
    name: title,
    story: storySchema.optional(),
    history: z.array(snapshot).refine(unique),
    suggestions: z.array(suggestionSchema).refine(unique).optional(),
    storyRequest: storyRequest.optional(),
    cuts: z.array(cutSchema).min(1).refine(unique),
    activeCut: id,
    takes: z.array(take).refine(unique),
    shots: z.array(z.strictObject({ id, references: z.array(reference), selected: id.optional() })).refine(unique),
    reviews: z.array(review).refine(unique),
    exports: z.array(render).refine(unique),
  })
  .refine((e) => e.cuts.some((c) => c.id === e.activeCut), '找不到当前剪辑')
  .refine((e) => e.shots.every((s) => !s.selected || e.takes.some((t) => t.id === s.selected && t.shotId === s.id)), '找不到镜头版本')
export type Episode = z.infer<typeof episodeSchema>

export const filmSchema = z
  .strictObject({
    activeEpisode: id,
    episodes: z.array(episodeSchema).min(1).refine(unique),
    entities: z.array(entity).refine(unique),
    materials: z.array(material).refine(unique),
  })
  .refine(
    (f) =>
      f.episodes.some((e) => e.id === f.activeEpisode) && f.episodes.every((e) => (e.id === f.activeEpisode) === (e.story === undefined)),
    '剧集与剧本不匹配',
  )
export type Film = z.infer<typeof filmSchema>

export function emptyEpisode(id: string, name: string): Episode {
  return { id, name, activeCut: 'cut-1', cuts: [emptyCut('cut-1')], history: [], takes: [], shots: [], reviews: [], exports: [] }
}

export const FIRST_EPISODE = 'episode-1'
export function emptyFilm(): Film {
  return { activeEpisode: FIRST_EPISODE, episodes: [emptyEpisode(FIRST_EPISODE, '第 1 集')], entities: [], materials: [] }
}

export const activeEpisode = (film: Film) => film.episodes.find((e) => e.id === film.activeEpisode)!
export const activeCut = (episode: Episode) => episode.cuts.find((c) => c.id === episode.activeCut)!

export function replaceEpisode(film: Film, episode: Episode): Film {
  return { ...film, episodes: film.episodes.map((e) => (e.id === episode.id ? episode : e)) }
}

export function openEpisode(film: Film, story: StoryDraft, target: string, name?: string): { film: Film; story: StoryDraft } {
  if (target === film.activeEpisode) throw new Error('已在当前剧集')
  const previous = film.episodes.find((e) => e.id === target)
  if (!previous && !name) throw new Error('找不到剧集')
  if (previous && name) throw new Error('剧集已存在')
  const { story: nextStory, ...next } = previous ?? emptyEpisode(target, name!)
  const episodes = film.episodes.map((e) => (e.id === film.activeEpisode ? { ...e, story } : e.id === target ? next : e))
  if (!previous) episodes.push(next)
  return { film: { ...film, episodes, activeEpisode: target }, story: nextStory ?? { title: '', script: '', shots: [] } }
}
