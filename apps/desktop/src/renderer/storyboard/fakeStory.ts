import type { NodeRecord } from '@picreation/core'
import { filmId } from '@picreation/kernel/shared/film'
import type { StoryShot } from '@picreation/kernel/shared/story'

/** The storyboard of a film's first episode as a test's document has it, by its id: one shot, `id`, that says `action`. */
export function storyOf(id: string, action: string, more: Partial<StoryShot> = {}): Record<string, NodeRecord> {
  const story = filmId('story', 'episode-1')
  const shot = { id, action, number: '', source: '', people: '', scene: '', sound: '', duration: '', references: '', imageIds: [], ...more }
  return { [story]: { id: story, type: 'story', position: { x: 0, y: 0 }, params: { title: '', script: '', shots: [shot] } } }
}

/** 林夏 of a film, who has picture `asset` if given and is to be without glasses; `shot`, if given, has her. */
export function linOf(asset?: string, shot?: string): Record<string, NodeRecord> {
  const position = { x: 0, y: 0 }
  const references = asset ? [{ asset, kind: 'image', name: '林夏' }] : []
  const revision = { id: 'v1', created: 1, notes: '短发', avoid: '眼镜', references, variant: '' }
  const params = { name: '林夏', kind: 'character', current: 'v1', revisions: [revision], created: 1 }
  const lin: NodeRecord = { id: filmId('entity', 'lin'), type: 'entity', position, params }
  if (shot === undefined) return { [lin.id]: lin }
  const record: NodeRecord = {
    id: filmId('shot', 'episode-1', shot),
    type: 'shot',
    position,
    params: { references: [{ entityId: 'lin', revisionId: 'v1' }] },
  }
  return { [lin.id]: lin, [record.id]: record }
}
