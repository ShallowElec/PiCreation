import type { NodeRecord } from '@picreation/core'
import { filmId } from '@picreation/kernel/shared/film'

/** The storyboard of a film's first episode as a test's document has it, by its id: one shot, `id`, that says `action`. */
export function storyOf(id: string, action: string): Record<string, NodeRecord> {
  const story = filmId('story', 'episode-1')
  const shot = { id, action, number: '', source: '', people: '', scene: '', sound: '', duration: '', references: '', imageIds: [] }
  return { [story]: { id: story, type: 'story', position: { x: 0, y: 0 }, params: { title: '', script: '', shots: [shot] } } }
}
