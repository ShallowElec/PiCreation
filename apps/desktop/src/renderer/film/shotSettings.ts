import { activeEpisode, type Entity, type EntityRevision, type OpenFilm } from '@picreation/kernel/shared/film'
import type { StoryShot } from '@picreation/kernel/shared/story'

export const kindName: Record<Entity['kind'], string> = {
  character: '角色',
  place: '场景',
  prop: '道具',
  voice: '声音',
  world: '世界',
  style: '风格',
}

export interface ShotSetting {
  entity: Entity
  revision?: EntityRevision
  stale: boolean
  missingPicture: boolean
}

/**
 * The settings `shot` is bound to, as its cards are made with them (`cardSettings`): a name that only stands in its words
 * brings nothing along. Voices and worlds need no picture.
 */
export function shotSettings(film: OpenFilm, shot: StoryShot): ShotSetting[] {
  const saved = activeEpisode(film).shots.find((item) => item.id === shot.id)
  return film.entities.flatMap((entity) => {
    const reference = saved?.references.find((item) => item.entityId === entity.id)
    if (!reference) return []
    const revision = entity.revisions.find((item) => item.id === reference.revisionId)
    return [
      {
        entity,
        revision,
        stale: reference.revisionId !== entity.current,
        missingPicture:
          entity.kind !== 'voice' && entity.kind !== 'world' && !revision?.references.some((source) => source.kind === 'image'),
      },
    ]
  })
}
