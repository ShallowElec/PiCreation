/** Reviewable screenplay selections and storyboard proposals for an external agent; neither tool changes live shots. */
import type { Outcome } from '@picreation/core'
import { z } from 'zod'
import { emptyFilm, filmSchema, replaceEpisode } from '../shared/film'
import { FILM } from '../shared/nodeTypes'
import { STORY, storySchema, type StoryDraft } from '../shared/story'
import { suggestionSchema, type StorySuggestion } from '../shared/storySuggestions'
import { KernelError } from '../shared/rpc'
import type { ToolContext, ToolDef, ToolRegistry } from './registry'

const id = z.string().min(1).max(256)
const scene = z.string().trim().min(1).max(256)
const anchor = z
  .strictObject({ start: z.int().nonnegative(), end: z.int().nonnegative() })
  .refine(({ start, end }) => end > start)
  .refine(({ start, end }) => end - start <= 6_000, '选择的剧本片段不能超过 6000 个字符')

export interface StoryToolsOptions {
  /** App-side IDs keep suggestions stable across clients and never ask a model to choose one. */
  newId(): string
  now(): number
}

interface LocatedStory {
  film: ReturnType<typeof filmSchema.parse>
  episode: ReturnType<typeof filmSchema.parse>['episodes'][number]
  story: StoryDraft
}

function locate(ctx: ToolContext, episodeId: string): LocatedStory {
  const { document } = ctx.session.bus
  const film = filmSchema.parse(document.nodes[FILM]?.params ?? emptyFilm())
  const episode = film.episodes.find((candidate) => candidate.id === episodeId)
  if (!episode) throw new KernelError('not-found', `There is no episode ${episodeId}.`)
  const story =
    episodeId === film.activeEpisode
      ? storySchema.parse(document.nodes[STORY]?.params ?? { title: '', script: '', shots: [] })
      : episode.story
  if (!story) throw new KernelError('not-found', `Episode ${episodeId} is not available for story review.`)
  return { film, episode, story }
}

function selected(story: StoryDraft, range: { start: number; end: number }, source?: string): string {
  if (range.end > story.script.length) throw new KernelError('invalid', 'The source range is outside the current script. Read it again.')
  const current = story.script.slice(range.start, range.end)
  if (source !== undefined && source !== current)
    throw new KernelError('conflict', 'The source text changed. Read the scene again before suggesting a storyboard.')
  return current
}

const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) => a.start < b.end && b.start < a.end

function scopedShots(story: StoryDraft, range: { start: number; end: number }) {
  return story.shots.filter((shot) => shot.anchor && overlaps(shot.anchor, range))
}

function refused(outcome: Extract<Outcome, { ok: false }>): KernelError {
  if (outcome.code === 'stale')
    return new KernelError('conflict', 'The episode changed. Read the scene again before suggesting a storyboard.')
  if (outcome.code === 'denied') return new KernelError('forbidden', outcome.message)
  return new KernelError('refused', outcome.message)
}

function save(ctx: ToolContext, film: ReturnType<typeof filmSchema.parse>): void {
  const outcome = ctx.session.bus.execute({
    command: 'film.save',
    args: { film },
    actor: ctx.actor,
    ...(ctx.turn === undefined ? {} : { turn: ctx.turn }),
    ...(ctx.turnLabel === undefined ? {} : { turnLabel: ctx.turnLabel }),
    baseRev: ctx.session.bus.rev,
    ...ctx.session.stepAccount(ctx.account),
  })
  if (!outcome.ok) throw refused(outcome)
}

/** Registers the two tools as normal project read/edit operations; MCP scopes and the dispatcher enforce authorization. */
export function registerStoryTools(registry: ToolRegistry, options: StoryToolsOptions): void {
  const readStory: ToolDef<{ episodeId?: string; scene?: string; anchor?: { start: number; end: number } }> = {
    name: 'read_story',
    title: '查看剧本片段',
    description:
      'With no arguments, lists only the open episode, its scene name and script length. With an explicit episode, scene and range, reads that source range plus only overlapping storyboard shots and image references. Use it before proposing shots; it never changes the project.',
    effect: 'read',
    input: z.strictObject({ episodeId: id.optional(), scene: scene.optional(), anchor: anchor.optional() }),
    source: 'builtin',
    audience: ['mcp'],
    async run({ episodeId, scene: identity, anchor: range }, ctx) {
      if (episodeId === undefined && identity === undefined && range === undefined) {
        const { film } = locate(ctx, filmSchema.parse(ctx.session.bus.document.nodes[FILM]?.params ?? emptyFilm()).activeEpisode)
        const { episode, story } = locate(ctx, film.activeEpisode)
        return {
          text: JSON.stringify({
            episodeId: episode.id,
            episode: episode.name,
            scene: story.title || episode.name,
            scriptLength: story.script.length,
          }),
        }
      }
      if (episodeId === undefined || identity === undefined || range === undefined)
        throw new KernelError(
          'invalid',
          'Read a scene with episodeId, scene and anchor together, or call read_story with no arguments for the index.',
        )
      const { episode, story } = locate(ctx, episodeId)
      const source = selected(story, range)
      const shots = scopedShots(story, range)
      const references = [...new Set(shots.flatMap((shot) => shot.imageIds))]
      return {
        text: JSON.stringify(
          { episodeId: episode.id, episode: episode.name, scene: identity, title: story.title, anchor: range, source, shots, references },
          null,
          2,
        ),
      }
    },
  }

  const suggestStoryboard: ToolDef<{
    episodeId: string
    scene: string
    title: string
    source: string
    anchor: { start: number; end: number }
    shots: StorySuggestion['shots']
    notes: string
  }> = {
    name: 'suggest_storyboard',
    title: '提交分镜建议',
    description:
      'Saves a reviewable storyboard proposal for the currently open episode. It requires the exact source range and text from read_story, preserves all live shots and other film data, never generates media, and never applies a proposal.',
    effect: 'edit',
    input: z.strictObject({
      episodeId: id,
      scene,
      title: z.string(),
      source: z.string(),
      anchor,
      shots: storySchema.shape.shots,
      notes: z.string(),
    }),
    source: 'builtin',
    audience: ['mcp'],
    async run({ episodeId, scene: identity, title, source, anchor: range, shots, notes }, ctx) {
      const { film, episode, story } = locate(ctx, episodeId)
      if (film.activeEpisode !== episodeId)
        throw new KernelError('conflict', `Episode ${episodeId} is not open. Open it before submitting a storyboard suggestion.`)
      selected(story, range, source)
      const prior = episode.suggestions ?? []
      let suggestionId = options.newId()
      for (let tries = 0; prior.some((suggestion) => suggestion.id === suggestionId) && tries < 8; tries++) suggestionId = options.newId()
      if (prior.some((suggestion) => suggestion.id === suggestionId)) throw new Error('could not make a unique storyboard suggestion id')
      const suggestion = suggestionSchema.parse({
        id: suggestionId,
        created: options.now(),
        by: ctx.actor,
        title,
        source,
        anchor: range,
        shots,
        notes,
      })
      save(ctx, replaceEpisode(film, { ...episode, suggestions: [...prior, suggestion] }))
      return { text: `Saved storyboard suggestion ${suggestion.id} for ${identity}; the live script and shot list were not changed.` }
    },
  }

  registry.register(readStory)
  registry.register(suggestStoryboard)
}
