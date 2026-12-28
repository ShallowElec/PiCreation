/** Reviewable screenplay selections and storyboard proposals for an external agent; neither tool changes live shots. */
import type { Outcome } from '@picreation/core'
import { lstat } from 'node:fs/promises'
import { z } from 'zod'
import { OWNER } from '../auth'
import { activeEpisode, filmEdit, openFilm, readFilm, replaceEpisode, type Episode, type Film, type FilmEdit } from '../shared/film'
import { castOf, readImage, shownResult, type CastMember, type Offering } from '../shared/image'
import { kindOf } from '../shared/media'
import { shotRuns } from '../shared/followCut'
import { cardOfShot } from '../shared/shots'
import { proposedShots, type StoryDraft } from '../shared/story'
import { suggestionSchema, type StorySuggestion } from '../shared/storySuggestions'
import { KernelError } from '../shared/rpc'
import type { Views } from '../views'
import { MAX_TEXT } from './dispatcher'
import { asked } from './asked'
import type { ToolContext, ToolDef, ToolRegistry } from './registry'

const id = z.string().min(1).max(256)
const scene = z.string().trim().min(1).max(256)
const anchor = z
  .strictObject({ start: asked('', z.int().nonnegative()), end: asked('', z.int().nonnegative()) })
  .refine(({ start, end }) => end > start)
  .refine(({ start, end }) => end - start <= 6_000, '选择的剧本片段不能超过 6000 个字符')

export interface StoryToolsOptions {
  /** App-side IDs keep suggestions stable across clients and never ask a model to choose one. */
  newId(): string
  now(): number
  /** Which episode is open is a person's own view, so the page they are at tells it. */
  views: Pick<Views, 'active'>
  /** The models a person can make a video with, as the length of one that a shot waits for is what its model makes. */
  catalog(account: string): Offering
}

interface LocatedStory {
  film: Film
  episode: Episode
}

function locate(ctx: ToolContext, episodeId: string): LocatedStory {
  const { film } = readFilm(ctx.session.bus.document.nodes)
  const episode = film.episodes.find((candidate) => candidate.id === episodeId)
  if (!episode) throw new KernelError('not-found', `There is no episode ${episodeId}.`)
  return { film, episode }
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

const sentOf = (one: CastMember | undefined) =>
  one ? { picturesSent: one.sent.length, ...(one.lacks && { notSent: one.lacks }) } : ('taken off' as const)

/** Pinned settings are separate from reusable canvas nodes. Never substitute an unapproved, newer version. */
async function pinnedSettings(ctx: ToolContext, { film, episode }: LocatedStory, shots: StoryDraft['shots'], offering: Offering) {
  const doc = ctx.session.bus.document
  const ids = new Set(shots.map((shot) => shot.id))
  const settings = []
  for (const shot of episode.shots) {
    if (!ids.has(shot.id)) continue
    const card = cardOfShot(doc, shot.id)
    const recipe = card === undefined ? undefined : readImage(doc.nodes[card])?.recipe
    const cast = card !== undefined && recipe ? castOf(doc, card, recipe, offering) : undefined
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
        // Of the card that shows the shot, what goes along when it is made, as people read there.
        ...(cast && { onCard: sentOf(cast.find((one) => one.entityId === entity.id)) }),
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

const sceneOf = (episode: Episode) => episode.story.title.trim() || episode.name

function checkScene(episode: Episode, identity: string) {
  if (identity !== sceneOf(episode))
    throw new KernelError('conflict', 'The scene changed. Read the scene again before suggesting a storyboard.')
}

function pendingFor(ctx: ToolContext, episode: Episode) {
  const pending = episode.storyRequest
  if (!pending || ctx.actor !== `external:${pending.agentId}` || pending.scene !== sceneOf(episode)) return
  const { start, end } = pending.anchor
  if (episode.story.script.slice(start, end) === pending.source) return pending
}

/** What an agent needs to ask for a scene of `episode`: its ids, how long its script is and what was asked of the agent. */
function indexOf(ctx: ToolContext, episode: Episode) {
  const request = pendingFor(ctx, episode)
  return {
    episodeId: episode.id,
    episode: episode.name,
    scene: sceneOf(episode),
    scriptLength: episode.story.script.length,
    ...(request && { request: { id: request.id, anchor: request.anchor } }),
  }
}

/** Count offsets in the original text. A caller with a view-dependent snapshot can issue its own continuation. */
export function scenePage(text: string, rev: number, offset: number, cursor?: number) {
  if (!offset && text.length <= MAX_TEXT) return { text, next: undefined }
  if (offset >= text.length) throw new KernelError('invalid', 'The offset is outside this selection. Start again without rev or offset.')
  let end = Math.min(text.length, offset + MAX_TEXT - 128)
  for (;;) {
    const page = JSON.stringify({ rev, chunk: text.slice(offset, end), ...(end < text.length ? { nextOffset: cursor ?? end } : {}) })
    if (page.length <= MAX_TEXT) return { text: page, next: end === text.length ? undefined : end }
    end = offset + Math.floor((end - offset) / 2)
  }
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

function save(ctx: ToolContext, edit: FilmEdit, baseRev: number): void {
  const outcome = ctx.session.bus.execute({
    command: 'film.save',
    args: edit,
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
  const readStory: ToolDef<{ episodeId?: string; scene?: string; anchor?: { start: number; end: number }; offset?: number; rev?: number }> =
    {
      name: 'read_story',
      title: '查看剧本片段',
      description:
        'Call without arguments for a list of episodes, each with its scene, script length and any storyboard request assigned to you: the one open in the app, marked open, and those with such a request; with no page of the project open, all of them. Pass episodeId, scene and anchor to read just that range with its shots and references. For a chunk response, repeat with rev and offset=nextOffset until exhausted and join the chunks as JSON. Read only, never starts generation.',
      effect: 'read',
      input: z.strictObject({
        episodeId: id.optional(),
        scene: scene.optional(),
        anchor: anchor.optional(),
        offset: z.int().positive().optional(),
        rev: z.int().nonnegative().optional(),
      }),
      source: 'builtin',
      does: [],
      audience: ['mcp'],
      async run({ episodeId, scene: identity, anchor: range, offset, rev }, ctx) {
        const initial = ctx.session.bus.rev
        if (episodeId === undefined && identity === undefined && range === undefined && offset === undefined && rev === undefined) {
          const { film } = readFilm(ctx.session.bus.document.nodes)
          const opened = options.views.active(ctx.account ?? OWNER)?.view.film
          const open = opened && activeEpisode(openFilm(film, opened)).id
          const episodes = film.episodes
            .map((episode) => ({ ...indexOf(ctx, episode), ...(episode.id === open && { open: true }) }))
            .filter((episode) => !open || episode.open || episode.request)
          return { text: JSON.stringify({ episodes }) }
        }
        if (episodeId === undefined || identity === undefined || range === undefined)
          throw new KernelError(
            'invalid',
            'Read a scene with episodeId, scene and anchor together, or call read_story with no arguments for the index.',
          )
        if ((offset === undefined) !== (rev === undefined) || (rev !== undefined && rev !== initial))
          throw new KernelError('conflict', 'Repeat the scene read from its first page and use its revision and next offset together.')
        const located = locate(ctx, episodeId)
        const { episode } = located
        const { story } = episode
        checkScene(episode, identity)
        const source = selected(story, range)
        const shots = scopedShots(story, range)
        const references = await scopedReferences(ctx, shots)
        const allowed = new Set(references.map((reference) => reference.id))
        const offering = options.catalog(ctx.account ?? OWNER)
        const settings = await pinnedSettings(ctx, located, shots, offering)
        if (ctx.session.bus.rev !== initial) throw new KernelError('conflict', 'The project changed. Read the scene again.')
        const { text } = scenePage(
          JSON.stringify({
            episodeId: episode.id,
            episode: episode.name,
            scene: identity,
            title: story.title,
            anchor: range,
            source,
            shots: shots.map((shot) => ({
              ...shot,
              length_s: shotRuns(ctx.session.bus.document, shot, offering).seconds,
              imageIds: shot.imageIds.filter((id) => allowed.has(id)),
            })),
            references: references.map((reference) => reference.id),
            referenceAssets: Object.fromEntries(references.map((reference) => [reference.id, reference.asset])),
            settings,
          }),
          initial,
          offset ?? 0,
        )
        return { text }
      },
    }

  const suggestStoryboard: ToolDef<{
    requestId?: string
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
      'Saves a proposal for review using the episode and the exact source range and text from read_story. To answer an assigned request include its requestId. Never applies shots or generates media.',
    effect: 'edit',
    input: z.strictObject({
      requestId: asked('', id.optional()),
      episodeId: asked('', id),
      scene: asked('场景', scene),
      title: asked('标题', z.string()),
      source: asked('剧本原文', z.string()),
      anchor: asked('', anchor),
      shots: asked('分镜', proposedShots, { count: '个镜头' }),
      notes: asked('说明', z.string()),
    }),
    source: 'builtin',
    does: ['film.save'],
    audience: ['mcp'],
    async run({ requestId, episodeId, scene: identity, title, source, anchor: range, shots, notes }, ctx) {
      const { rev } = ctx.session.bus
      const { film, episode } = locate(ctx, episodeId)
      const { story } = episode
      checkScene(episode, identity)
      const current = selected(story, range, source)
      if (requestId) {
        const request = pendingFor(ctx, episode)
        if (request?.id !== requestId || request.anchor.start !== range.start || request.anchor.end !== range.end)
          throw new KernelError('conflict', 'This storyboard request is no longer available for the specified selection.')
        if (!shots.length) throw new KernelError('invalid', 'A storyboard request needs at least one shot.')
      }
      checkSuggestion(shots, current, await scopedReferences(ctx, scopedShots(story, range)))
      if (ctx.session.bus.rev !== rev)
        throw new KernelError('conflict', 'The project changed while checking references. Read the scene again.')
      const prior = episode.suggestions ?? []
      let suggestionId = options.newId()
      for (let tries = 0; prior.some((suggestion) => suggestion.id === suggestionId) && tries < 8; tries++) suggestionId = options.newId()
      if (prior.some((suggestion) => suggestion.id === suggestionId)) throw new Error('could not make a unique storyboard suggestion id')
      const suggestion = suggestionSchema.parse({
        id: suggestionId,
        ...(requestId && { requestId }),
        created: options.now(),
        by: ctx.actor,
        title,
        source,
        anchor: range,
        shots,
        notes,
      })
      const next = { ...episode, suggestions: [...prior, suggestion] }
      if (requestId) delete next.storyRequest
      save(ctx, filmEdit(film, replaceEpisode(film, next), ctx.session.bus.document.nodes, options.now()), rev)
      return { text: `Saved storyboard suggestion ${suggestion.id} for ${identity}; the live script and shot list were not changed.` }
    },
  }

  registry.register(readStory)
  registry.register(suggestStoryboard)
}
