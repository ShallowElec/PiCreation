import { createHash } from 'node:crypto'
import type { ProjectDocument } from '@picreation/core'
import type { Request } from './shared/api'
import { filmPlace, readFilm, type FilmEdit } from './shared/film'
import { neutralGrade } from './shared/finish'
import { followCut } from './shared/followCut'
import { NOTHING_OFFERED, type ImageParams } from './shared/image'
import { VISUAL_ID } from './shared/mediaId'
import type { CallContext } from './shared/rpc'
import type { CutRecord } from './shared/timeline'

export interface LearningEvidence {
  id: string
  text: string
  sample: string
}

const labels = {
  'aspect-landscape': '偏爱横版画面',
  'aspect-portrait': '偏爱竖版画面',
  'aspect-square': '偏爱方形画面',
  'saturation-low': '偏爱低饱和度的画面',
  'saturation-high': '偏爱高饱和度的画面',
}
type Preference = keyof typeof labels
type Choice = { id: Preference; source: string }

export function learningText(id: string): string | undefined {
  return Object.hasOwn(labels, id) ? labels[id as Preference] : undefined
}

function aspect({ width, height }: { width: number; height: number }): Preference {
  return width === height ? 'aspect-square' : width > height ? 'aspect-landscape' : 'aspect-portrait'
}

/** Moving towards neutral, including a reset, is not evidence for either direction. */
function saturation(was: number, now: number, neutral: number): Preference | undefined {
  if (now < Math.min(was, neutral)) return 'saturation-low'
  if (now > Math.max(was, neutral)) return 'saturation-high'
}

// These commands already validated both pictures. Read just the fields used here, without copying prompts and output history.
type Picture = Pick<ImageParams, 'results' | 'current' | 'recipe'> & Partial<Pick<ImageParams, 'steps'>>

function toned(before: Picture, after: Picture): Choice | undefined {
  const result = after.results[after.current]
  if (!result || result.kind === 'audio' || result.mesh || !VISUAL_ID.test(result.asset)) return
  let choice: Choice | undefined
  for (const step of after.steps ?? []) {
    // A plugin setting called saturation need not even be a colour control. Only these steps define zero as neutral.
    if (!step.on || step.draft || step.version !== 1) continue
    if (step.kind !== 'picreation.steps-basic:tone' && step.kind !== 'picreation.steps-basic:adjust') continue
    const previous = before.steps?.find((old) => old.id === step.id && !old.draft)
    if (previous && (previous.kind !== step.kind || previous.version !== step.version)) continue
    const was = previous ? previous.settings['saturation'] : 0
    const now = step.settings['saturation']
    if (typeof was !== 'number' || typeof now !== 'number' || Math.abs(now) > 1) continue
    const id = saturation(was, now, 0)
    if (!id) continue
    if (choice && choice.id !== id) return
    choice = { id, source: result.asset }
  }
  return choice
}

/** A newly inserted clip or a replacement picture may bring its own grade. Only a change on the same source counts. */
function graded(edit: FilmEdit, before: ProjectDocument, after: ProjectDocument): Choice | undefined {
  const [record] = edit.put
  if (!record || edit.put.length !== 1 || edit.remove.length) return
  const written = after.nodes[record.id]
  if (written?.type !== 'cut') return
  const prior = before.nodes[record.id]?.params as CutRecord | undefined
  const saved = written.params as CutRecord
  // Most cut writes are unrelated. Only resolve the storyboard when a non-neutral grade actually changed.
  const tracks = ['clips', 'overlays'] as const
  const changed = tracks.some((track) =>
    saved[track]?.some(({ grade }, i) => {
      const value = grade?.saturation
      return value !== undefined && value !== neutralGrade.saturation && value !== prior?.[track]?.[i]?.grade?.saturation
    }),
  )
  if (!changed) return
  // A following clip stores no source, and before the first edit even the cut itself can be implicit.
  const place = filmPlace(record.id)!
  const played = (doc: ProjectDocument) => {
    const episode = readFilm(doc.nodes).film.episodes.find((one) => one.id === place.episode)
    const cut = episode?.cuts.find((one) => one.id === place.item)
    return episode && cut && followCut(doc, episode, cut, NOTHING_OFFERED)
  }
  const old = played(before)
  const next = played(after)
  if (!old || !next) return
  let choice: Choice | undefined
  for (const track of tracks) {
    const was = old[track] ?? []
    const now = next[track] ?? []
    if (was.length !== now.length) return
    for (const [i, clip] of now.entries()) {
      const previous = was[i]!
      if (previous.id !== clip.id || previous.source?.asset !== clip.source?.asset) return
      if (!clip.grade || !clip.source || clip.source.kind === 'audio' || !VISUAL_ID.test(clip.source.asset)) continue
      const left = previous.grade ?? neutralGrade
      const id = saturation(left.saturation, clip.grade.saturation, neutralGrade.saturation)
      if (!id) continue
      const { exposure, temperature, contrast } = clip.grade
      if (choice || left.exposure !== exposure || left.temperature !== temperature || left.contrast !== contrast) return
      choice = { id, source: clip.source.asset }
    }
  }
  return choice
}

type Target = { id: string; index?: number; recipe?: Record<string, unknown> }

function picture(target: Target, before: ProjectDocument, after: ProjectDocument): Choice | undefined {
  const { id, index, recipe } = target
  // Changing models and restoring old settings can both replace dimensions without the person choosing them.
  if (recipe && Object.keys(recipe).some((key) => key !== 'width' && key !== 'height')) return
  const was = before.nodes[id]?.params as Picture | undefined
  const now = after.nodes[id]?.params as Picture | undefined
  if (!was || !now || was === now) return
  if (index !== undefined) {
    const old = was.results[index]
    const liked = now.results[index]
    if (!liked?.liked || old?.asset !== liked.asset || old.liked) return
    if (liked.kind === 'audio' || liked.mesh || !VISUAL_ID.test(liked.asset)) return
    return { id: aspect(liked), source: liked.asset }
  }
  if (!recipe) return toned(was, now)
  if (!was.recipe || !now.recipe || now.recipe.output === 'audio') return
  const format = aspect(now.recipe)
  if (format !== aspect(was.recipe)) return { id: format, source: now.results[now.current]?.asset ?? id }
}

/** Only for a successful page command. The bus has checked its arguments; a replay leaves the document untouched. */
export function learningEvidence(
  { principal, agent }: CallContext,
  { command, args }: Request,
  before: ProjectDocument,
  after: ProjectDocument,
): LearningEvidence | undefined {
  if (before === after || agent || principal?.acting || principal?.kind === 'agent') return
  let choice: Choice | undefined
  if (command === 'image.like' || command === 'image.setRecipes') {
    // A selection is one decision. Use a stable representative, independent of the order of the click targets.
    for (const item of (args as { items: Target[] }).items) {
      const next = picture(item, before, after)
      if (!next) continue
      if (choice && choice.id !== next.id) return
      if (!choice || next.source < choice.source) choice = next
    }
  } else if (command === 'image.setRecipe' || command === 'image.setSteps' || command === 'image.putStep') {
    choice = picture(args as Target, before, after)
  } else if (command === 'film.save') choice = graded(args as FilmEdit, before, after)
  if (!choice) return
  // Neither an asset name nor a card id belongs in a person's notebook. Revisiting one source keeps the same sample.
  return { id: choice.id, text: labels[choice.id], sample: createHash('sha256').update(choice.source).digest('hex') }
}
