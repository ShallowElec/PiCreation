import type { ProjectDocument } from '@picreation/core'
import type { Episode } from './film'
import { cardTitle, nameFromPrompt, OUT, readImage, shownResult, videoOf, type ImageParams, type Recipe } from './image'
import { kindOf } from './media'
import { NODE_SIZE } from './layout'
import { shotAt } from './shotPlaces'
import type { StoryDraft, StoryShot } from './story'

/** One snapshot includes the shot list, so restoring the script also restores the original anchors. */
export function storyBackup(story: StoryDraft, id: string, created: number, name?: string): Episode['history'][number] {
  const stamp = () => new Date(created).toLocaleString('zh-CN', { hour: '2-digit', minute: '2-digit', month: 'numeric', day: 'numeric' })
  return { id, name: name ?? `自动备份 ${stamp()}`, created, story }
}

/** Display number for a shot: explicit number when given, otherwise its 1-based position in the list. */
export const shotDisplayNumber = (shot: Pick<StoryShot, 'number'>, index: number): string => shot.number.trim() || String(index + 1)

/** What people call shot `id` of the film `nodes` hold, by the number it has there now; undefined for one in no storyboard. */
export function shotLabel(nodes: ProjectDocument['nodes'], id: string): string | undefined {
  const at = shotAt(nodes, id)
  return at && `镜头 ${shotDisplayNumber(at.shot, at.episode.story.shots.indexOf(at.shot))}`
}

/** Insert after the given position, or at the end. */
export function withShotAdded(story: StoryDraft, shot: StoryShot, afterIndex?: number): StoryDraft {
  return { ...story, shots: story.shots.toSpliced(afterIndex === undefined ? story.shots.length : afterIndex + 1, 0, shot) }
}

type SplitShot = { before: StoryShot; after: StoryShot }

/**
 * Keeps the original id on the first part so an existing canvas card still points to the same shot.
 * The new part carries visual context and references, while timing, sound and script anchoring stay on
 * the original until the editor deliberately assigns them.
 */
export function splitShot(shot: StoryShot, at: number, id: string): SplitShot | null {
  if (!Number.isSafeInteger(at) || at <= 0 || at >= shot.action.length || !id || id === shot.id) return null
  const before = shot.action.slice(0, at)
  const after = shot.action.slice(at)
  if (!before.trim() || !after.trim()) return null
  const { anchor: _anchor, held: _held, ...seen } = shot
  return {
    before: { ...shot, action: before },
    after: { ...seen, id, number: '', action: after, source: '', sound: '', duration: '' },
  }
}

/** Both parts have the people and places of the one, as far as somebody said or its words name them. */
export function withShotSplit(episode: Episode, id: string, at: number, newId: string): Episode {
  const current = episode.story.shots.find((shot) => shot.id === id)
  const split = current && splitShot(current, at, newId)
  if (!split) return episode
  const shots = episode.story.shots.flatMap((shot) => (shot === current ? [split.before, split.after] : [shot]))
  const { references, chosen } = episode.shots.find((record) => record.id === id) ?? {}
  const record = references && { id: newId, references, ...(chosen !== undefined && { chosen }) }
  return { ...episode, story: { ...episode.story, shots }, shots: [...episode.shots, ...(record ? [record] : [])] }
}

/** Assigning by hand, including unbinding, takes precedence over the settings named by a shot's words. */
export function withBinding(episode: Episode, shot: string, entityId: string, revisionId: string | null): Episode {
  const saved = episode.shots.find((item) => item.id === shot)
  const references = (saved?.references ?? [])
    .filter((reference) => reference.entityId !== entityId)
    .concat(revisionId === null ? [] : { entityId, revisionId })
  const record = { ...saved, id: shot, references, chosen: true }
  return {
    ...episode,
    shots: saved ? episode.shots.map((item) => (item === saved ? record : item)) : [...episode.shots, record],
  }
}

/** Existing generated stills that can safely feed a shot's reference socket. */
export function referenceChoices(doc: ProjectDocument): { id: string; name: string }[] {
  return Object.values(doc.nodes).flatMap((node) => {
    const picture = readImage(node)
    const result = picture && shownResult(picture)
    return result && kindOf(result) === 'image' ? [{ id: node.id, name: cardTitle(doc, picture) }] : []
  })
}

/** An ordinary, unrun card. Its empty prompt follows the shot; a video inherits the still's own setting choices. */
export function shotPicture(doc: ProjectDocument, shot: StoryShot, recipe: Recipe, key: string, first?: string) {
  const inputs = first
    ? [{ from: first, role: 'first' as const }]
    : [...new Set(shot.imageIds)].map((from) => ({ from, role: 'reference' as const }))
  const inherited = videoOf(doc, recipe.output, inputs)
  const params: ImageParams = {
    // It has no name of its own, and so goes by what the shot shows, whatever that becomes (`cardTitle`).
    name: nameFromPrompt(''),
    ...(inherited.shotId === shot.id && inherited),
    shotId: shot.id,
    recipe,
    results: [],
    current: 0,
    size: NODE_SIZE,
    steps: [],
    outputs: {},
  }
  const edges = inputs.map(({ from, role }) => ({ from, to: key, port: role, fromPort: OUT }))
  return { params, edges }
}
