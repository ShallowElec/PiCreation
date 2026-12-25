import type { Entity, OpenFilm } from '@picreation/kernel/shared/film'
import { olderShots, withLatest } from '@picreation/kernel/shared/settingPictures'

/** How many shots of the other episodes are on an older version of setting `entity`; `change` moves those on. */
export function OlderElsewhere({
  film,
  entity,
  change,
  className,
}: {
  film: OpenFilm
  entity: Entity
  change(next: (now: OpenFilm) => OpenFilm): unknown
  className?: string
}) {
  const { open, others, episodes } = olderShots(film, entity.id)
  if (!others) return null
  return (
    <button
      type="button"
      className={className}
      data-tip={`更新其他集的「${entity.name}」`}
      onClick={() => void change((now) => withLatest(now, entity.id, { episodes }))}
    >
      {`其他集还有 ${others} 个${open ? '' : '镜头用旧版'}`}
    </button>
  )
}
