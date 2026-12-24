import type { Entity, OpenFilm } from '@picreation/kernel/shared/film'
import { withNamedShots } from '@picreation/kernel/shared/shotNames'
import { randomId } from '../bridge'
import type { Store } from '../store'
import { speakersIn } from '../storyboard/plan'
import { changeFilm } from './project'
import './library.css'

const person = (name: string): Entity => {
  const [id, version] = [randomId(), randomId()]
  const revision = { id: version, created: Date.now(), notes: '', avoid: '', references: [], variant: '' }
  return { id, name, kind: 'character', revisions: [revision], current: version }
}

const keyOf = (name: string) => name.trim().toLowerCase()

/** `film` with a person for each of `names`, in the shots that name them, which the script says they speak in. */
const withPeople = (film: OpenFilm, names: readonly string[]): OpenFilm =>
  names.reduce((now, name) => {
    if (now.entities.some((entity) => keyOf(entity.name) === keyOf(name))) return now
    const added = person(name)
    return withNamedShots({ ...now, entities: [...now.entities, added] }, added.id)
  }, film)

/** The people the scripts of `film` mark as speakers that it has no setting for yet, each and all to add. */
export function ScriptPeople({ store, film }: { store: Store; film: OpenFilm }) {
  const known = new Set(film.entities.map(({ name }) => keyOf(name)))
  // MARY and Mary are one, as in the words of shots.
  const spoken = new Map(film.episodes.flatMap(({ story }) => speakersIn(story.script)).map((name) => [keyOf(name), name]))
  const names = [...spoken].flatMap(([key, name]) => (known.has(key) ? [] : [name]))
  if (!names.length) return null
  const add = (added: readonly string[]) => void changeFilm(store, (now) => withPeople(now, added))
  return (
    <div className="film-library-naming" role="group" aria-label="剧本里的角色">
      <span>剧本里的角色</span>
      {names.map((name) => (
        <button key={name} type="button" aria-label={`添加角色「${name}」`} onClick={() => add([name])}>
          ＋ {name}
        </button>
      ))}
      {names.length > 1 && (
        <button type="button" onClick={() => add(names)}>
          全部添加
        </button>
      )}
    </div>
  )
}
