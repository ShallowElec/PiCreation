import type { Entity, OpenFilm } from '@picreation/kernel/shared/film'
import { withNamedShots } from '@picreation/kernel/shared/shotNames'
import { randomId } from '../bridge'
import type { Store } from '../store'
import { speakersIn } from '../storyboard/plan'
import { changeFilm } from './project'
import { kindName } from './shotSettings'
import './library.css'

const blank = (name: string, kind: Entity['kind']): Entity => {
  const [id, version] = [randomId(), randomId()]
  const revision = { id: version, created: Date.now(), notes: '', avoid: '', references: [], variant: '' }
  return { id, name, kind, revisions: [revision], current: version }
}

const keyOf = (name: string) => name.trim().toLowerCase()

const TIME =
  '[日夜昼晨晚]|[白半雨雪]?天|[深午雨雪月黑]夜|夜晚|清晨|早晨|早上|上午|中午|正午|下午|黄昏|傍晚|晚上|凌晨|day|night|dawn|dusk|morning|evening'
const numbering = /^\s*(?:第[\d一二三四五六七八九十百]+[场幕]|场景[\d一二三四五六七八九十百]+|\d+(?=[\s.、:：-]))[\s.、:：-]*/u
const inOrOut = /^(?:内外景|内景|外景|(?:int|ext)\b\.?(?:\s*\/\s*(?:int|ext)\b\.?)?)\s*/iu
const breaks = new RegExp(`[，,。；;、（）()/／\\n]|\\s[-–—]+\\s|[-–—]+(?=(?:${TIME})\\s*$)|\\s(?=\\p{Script=Han})`, 'iu')
/** What a scene says besides its place. */
const NO_PLACE = new RegExp(`^(?:${TIME}|[内外]|室内|室外|同上|待定|未定)$`, 'iu')

/** The place a scene names: 码头 of 内景 码头，深夜，小雨。 and of 第一场 夜 码头. */
const placeOf = (scene: string): string =>
  scene
    .replace(numbering, '')
    .replace(inOrOut, '')
    .split(breaks)
    .map((part) => part.trim().replace(inOrOut, ''))
    .find((part) => /\p{L}/u.test(part) && !NO_PLACE.test(part)) ?? ''

/** `film` with a setting of `kind` for each of `names`, in the shots that name it. */
const withSettings = (film: OpenFilm, names: readonly string[], kind: Entity['kind']): OpenFilm =>
  names.reduce((now, name) => {
    if (now.entities.some((entity) => keyOf(entity.name) === keyOf(name))) return now
    const added = blank(name, kind)
    return withNamedShots({ ...now, entities: [...now.entities, added] }, added.id)
  }, film)

/** The people the scripts of `film` mark as speakers, and the places of its shots, that it has no setting for yet, each and all to add. */
export function ScriptPeople({ store, film }: { store: Store; film: OpenFilm }) {
  const speakers = film.episodes.flatMap(({ story }) => speakersIn(story.script))
  const places = film.entities.flatMap(({ kind, name }) => (kind === 'place' ? keyOf(name) : []))
  const scenes = film.episodes
    .flatMap(({ story }) => story.shots.map(({ scene }) => scene))
    .filter((scene) => !places.some((name) => keyOf(scene).includes(name)))
    .map(placeOf)
    .filter((name) => [...name].length > 1 && [...name].length <= 16)
  return (
    <>
      <Offers store={store} film={film} title="剧本里的角色" kind="character" found={speakers} />
      <Offers store={store} film={film} title="分镜里的场景" kind="place" found={scenes} />
    </>
  )
}

function Offers({
  store,
  film,
  title,
  kind,
  found,
}: {
  store: Store
  film: OpenFilm
  title: string
  kind: 'character' | 'place'
  found: readonly string[]
}) {
  const known = new Set(film.entities.map(({ name }) => keyOf(name)))
  // MARY and Mary are one, as in the words of shots.
  const names = [...new Map(found.map((name) => [keyOf(name), name]))].flatMap(([key, name]) => (known.has(key) ? [] : [name]))
  if (!names.length) return null
  const add = (added: readonly string[]) => void changeFilm(store, (now) => withSettings(now, added, kind))
  return (
    <div className="film-library-naming" role="group" aria-label={title}>
      <span>{title}</span>
      {names.map((name) => (
        <button key={name} type="button" aria-label={`添加${kindName[kind]}「${name}」`} onClick={() => add([name])}>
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
