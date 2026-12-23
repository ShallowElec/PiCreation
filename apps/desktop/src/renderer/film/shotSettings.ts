import { activeEpisode, type Entity, type EntityRevision, type OpenFilm } from '@picreation/kernel/shared/film'
import type { StoryShot } from '@picreation/kernel/shared/story'

export interface ShotSetting {
  entity: Entity
  revision?: EntityRevision
  stale: boolean
  missingPicture: boolean
}

function appearsInShot(entity: Entity, shot: StoryShot): boolean {
  const text =
    entity.kind === 'character'
      ? shot.people
      : entity.kind === 'place'
        ? shot.scene
        : entity.kind === 'prop'
          ? `${shot.action}\n${shot.references}`
          : ''
  return Boolean(text && text.includes(entity.name))
}

/**
 * A visual setting is relevant only when this shot names it, or when the shot already keeps a frozen revision.
 * Voice settings deliberately do not create picture requirements.
 */
export function shotSettings(film: OpenFilm, shot: StoryShot): ShotSetting[] {
  const saved = activeEpisode(film).shots.find((item) => item.id === shot.id)
  return film.entities.flatMap((entity) => {
    const reference = saved?.references.find((item) => item.entityId === entity.id)
    if (!reference && !appearsInShot(entity, shot)) return []
    const revisionId = reference?.revisionId ?? entity.current
    const revision = entity.revisions.find((item) => item.id === revisionId)
    return [
      {
        entity,
        revision,
        stale: Boolean(reference && reference.revisionId !== entity.current),
        missingPicture: entity.kind !== 'voice' && !revision?.references.some((source) => source.kind === 'image'),
      },
    ]
  })
}
