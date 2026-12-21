/** Reviewable screenplay selections and storyboard proposals for an external agent; neither tool changes live shots. */
import type { Outcome } from '@picreation/core'
import { lstat } from 'node:fs/promises'
import { z } from 'zod'
import { emptyFilm, filmSchema, replaceEpisode } from '../shared/film'
import { kindOf, readImage, shownResult } from '../shared/image'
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

function scopedShots(story: StoryDraft, range: { start: number; end: number }) {
  return story.shots.filter((shot) => {
    const anchor = shot.anchor
    return (
      anchor !== undefined &&
      range.start <= anchor.start &&
      anchor.end <= range.end &&
      story.script.slice(anchor.start, anchor.end) === shot.source
    )
  })
}

interface Reference {
  id: string
  asset: string
}

async function hasFile(ctx: ToolContext, asset: string): Promise<boolean> {
  const path = ctx.session.project.assetPath(asset)
  if (!path) return false
  try {
    return (await lstat(path)).isFile()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** Pinned settings are separate from reusable canvas nodes. Never substitute an unapproved, newer version. */
async function pinnedSettings(ctx: ToolContext, { film, episode }: LocatedStory, shots: StoryDraft['shots']) {
  const ids = new Set(shots.map((shot) => shot.id))
  const settings = []
  for (const shot of episode.shots) {
    if (!ids.has(shot.id)) continue
    for (const ref of shot.references) {
      const entity = film.entities.find((e) => e.id === ref.entityId)
      const version = entity?.revisions.find((v) => v.id === ref.revisionId)
      if (!entity || !version || entity.kind === 'voice') continue
      const pictures = []
      for (const source of version.references) {
        if (source.kind === 'image' && (await hasFile(ctx, source.asset))) pictures.push(source.asset)
      }
      settings.push({
        shotId: shot.id,
        name: entity.name,
        kind: entity.kind,
        version: version.id,
        notes: version.notes,
        variant: version.variant,
        avoid: version.avoid,
        pictures,
      })
    }
  }
  return settings
}

/** Only a current picture from a scoped shot may be exposed as an MCP resource or reused by a proposal. */
async function scopedReferences(ctx: ToolContext, shots: readonly StorySuggestion['shots'][number][]): Promise<Reference[]> {
  const references: Reference[] = []
  const seen = new Set<string>()
  for (const id of shots.flatMap((shot) => shot.imageIds)) {
    if (seen.has(id)) continue
    seen.add(id)
    const image = readImage(ctx.session.bus.document.nodes[id])
    const shown = image && shownResult(image)
    if (!shown || kindOf(shown) !== 'image') continue
    if (await hasFile(ctx, shown.asset)) references.push({ id, asset: shown.asset })
  }
  return references
}

function checkScene(episode: LocatedStory['episode'], story: StoryDraft, identity: string) {
  const current = story.title.trim() || episode.name
  if (identity !== current) throw new KernelError('conflict', 'The scene changed. Read the scene again before suggesting a storyboard.')
}

function checkSuggestion(shots: StorySuggestion['shots'], source: string, references: readonly Reference[]) {
  const allowed = new Set(references.map((reference) => reference.id))
  for (const shot of shots) {
    if (shot.source && !source.includes(shot.source))
      throw new KernelError('invalid', 'A proposed shot must cite text inside the selected source range.')
    if (shot.imageIds.some((id) => !allowed.has(id)))
      throw new KernelError('invalid', 'A proposed shot references a picture outside the selected source range.')
  }
}

function refused(outcome: Extract<Outcome, { ok: false }>): KernelError {
  if (outcome.code === 'stale')
    return new KernelError('conflict', 'The episode changed. Read the scene again before suggesting a storyboard.')
  if (outcome.code === 'denied') return new KernelError('forbidden', outcome.message)
  return new KernelError('refused', outcome.message)
}

function save(ctx: ToolContext, film: ReturnType<typeof filmSchema.parse>, baseRev: number): void {
  const outcome = ctx.session.bus.execute({
    command: 'film.save',
    args: { film },
    actor: ctx.actor,
    ...(ctx.turn === undefined ? {} : { turn: ctx.turn }),
    ...(ctx.turnLabel === undefined ? {} : { turnLabel: ctx.turnLabel }),
    baseRev,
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
      'With no arguments, lists only the open episode, its scene name and script length. With an explicit episode, current scene and range, reads only that source range, fully-contained current shots and valid image references. Use it before proposing shots; it never changes the project.',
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
            scene: story.title.trim() || episode.name,
            scriptLength: story.script.length,
          }),
        }
      }
      if (episodeId === undefined || identity === undefined || range === undefined)
        throw new KernelError(
          'invalid',
          'Read a scene with episodeId, scene and anchor together, or call read_story with no arguments for the index.',
        )
      const located = locate(ctx, episodeId)
      const { episode, story } = located
      checkScene(episode, story, identity)
      const source = selected(story, range)
      const shots = scopedShots(story, range)
      const references = await scopedReferences(ctx, shots)
      const allowed = new Set(references.map((reference) => reference.id))
      return {
        text: JSON.stringify(
          {
            episodeId: episode.id,
            episode: episode.name,
            scene: identity,
            title: story.title,
            anchor: range,
            source,
            shots: shots.map((shot) => ({ ...shot, imageIds: shot.imageIds.filter((id) => allowed.has(id)) })),
            references: references.map((reference) => reference.id),
            referenceAssets: Object.fromEntries(references.map((reference) => [reference.id, reference.asset])),
            settings: await pinnedSettings(ctx, located, shots),
          },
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
      const { rev } = ctx.session.bus
      const { film, episode, story } = locate(ctx, episodeId)
      if (film.activeEpisode !== episodeId)
        throw new KernelError('conflict', `Episode ${episodeId} is not open. Open it before submitting a storyboard suggestion.`)
      checkScene(episode, story, identity)
      const current = selected(story, range, source)
      checkSuggestion(shots, current, await scopedReferences(ctx, scopedShots(story, range)))
      if (ctx.session.bus.rev !== rev)
        throw new KernelError('conflict', 'The project changed while checking references. Read the scene again.')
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
      save(ctx, replaceEpisode(film, { ...episode, suggestions: [...prior, suggestion] }), rev)
      return { text: `Saved storyboard suggestion ${suggestion.id} for ${identity}; the live script and shot list were not changed.` }
    },
  }

  registry.register(readStory)
  registry.register(suggestStoryboard)
}
