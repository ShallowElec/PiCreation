import { useStore, type Store } from '../store'
import { clashName, clashValue } from './names'
import { useFilm } from './project'
import './project.css'

/**
 * What keeps an edit from being saved, over every page of the project and the project page, which leaves it waiting;
 * where someone else changed the same, both to choose from.
 */
export function SaveProblem({ store }: { store: Store }) {
  const { error, status, nodes, asked, answer, flush } = useFilm(store)
  const away = useStore(store, (s) => s.place.place !== 'canvas')
  if (!error || away) return null
  return (
    <div className="film-save-issue">
      <div className="film-save-says">
        <span role="alert">{error}</span>
        {status === 'failed' && (
          <button type="button" onClick={() => void flush()}>
            重试
          </button>
        )}
        {asked.length > 1 && (
          <>
            <button type="button" onClick={() => answer('mine', asked)}>
              全部用我的
            </button>
            <button type="button" onClick={() => answer('theirs', asked)}>
              全部用对方的
            </button>
          </>
        )}
      </div>
      {asked.map((one, i) => {
        const place = clashName(nodes, one)
        return (
          <div className="film-save-choice" role="group" aria-label={place} key={`${one.id} ${one.clash.path.join(' ')} ${i}`}>
            {asked.length > 1 && <span>{place}</span>}
            {(['mine', 'theirs'] as const).map((whose) => (
              <button type="button" key={whose} onClick={() => answer(whose, [one])}>
                <small>{whose === 'mine' ? '我的' : '对方的'}</small>
                <span>{clashValue(nodes, one, whose)}</span>
              </button>
            ))}
          </div>
        )
      })}
    </div>
  )
}
