import { z } from 'zod'
import type { Episode } from './film'
import { chapterSchema, frame, itemId } from './productionFields'
import { endOf, type PlayedCut } from './timeline'

const type = z.literal('chapters')
const entry = chapterSchema.omit({ id: true }).shape
export const chaptersSchema = z.discriminatedUnion('action', [
  z.strictObject({ type, action: z.literal('list') }),
  z.strictObject({ type, action: z.literal('extract').describe('Add missing chapters from adjacent shots of the same storyboard scene.') }),
  z.strictObject({ type, action: z.literal('add'), ...entry }),
  z.strictObject({ type, action: z.literal('update'), ...entry, id: itemId }),
  z.strictObject({ type, action: z.literal('remove').describe('Remove the annotation, not its footage.'), id: itemId }),
  z.strictObject({
    type,
    action: z.literal('scope').describe('Return this chapter or marker as an exclusive-end frame range.'),
    id: itemId,
  }),
  z.strictObject({
    type,
    action: z
      .literal('trim')
      .describe('Edit the live cut: keep [start,end) inside this chapter and ripple out only its other frames on all tracks.'),
    id: itemId,
    start: frame,
    end: frame.positive(),
  }),
])
export type ChaptersOp = z.infer<typeof chaptersSchema>

/** Scene order comes from the edit, not the board. A return to the same place later is a new run. */
export function sceneRuns(episode: Episode, clips: PlayedCut['clips']) {
  const scenes = new Map(episode.story.shots.map((shot) => [shot.id, shot.scene.trim().replace(/\s+/gu, ' ')]))
  const runs: { scene: string; start: number; frames: number }[] = []
  for (const { shotId, start, frames } of clips) {
    const scene = shotId && scenes.get(shotId)
    if (!scene) continue
    const last = runs.at(-1)
    if (last && last.scene === scene && endOf(last) === start) last.frames += frames
    else runs.push({ scene, start, frames })
  }
  return runs
}
