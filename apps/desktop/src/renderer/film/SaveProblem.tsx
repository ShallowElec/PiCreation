import { useState } from 'react'
import { CancelButton } from '../icons'
import { Said } from '../said'
import { useStore, wroteLast, type State, type Store } from '../store'
import { clashName, clashValue, theirsOf, takeTheirs } from './names'
import { useFilm } from './project'
import './project.css'

/**
 * What keeps an edit from being saved, over every page of the project and the project page, which leaves it waiting;
 * where someone else changed the same, both to choose from.
 */
export function SaveProblem({ store }: { store: Store }) {
  const { error, detail, status, nodes, asked, answer, flush } = useFilm(store)
  const away = useStore(store, (s) => s.place.place !== 'canvas')
  const backend = useStore(store, (s) => s.backend)
  // What only tells of something, as of a script that cannot be read, goes once it is read. What waits to be saved stays.
  const [read, setRead] = useState('')
  const tells = status === 'saved' || status === 'saving'
  if (!error || away || (tells && error === read)) return null
  return (
    <div className="film-save-issue" tabIndex={-1}>
      <div className="film-save-says">
        <span role="alert">{error}</span>
        {status === 'failed' && (
          <button type="button" onClick={() => void flush()}>
            重试
          </button>
        )}
        {tells && <CancelButton small label="关闭提示" onClick={() => setRead(error)} />}
        {asked.length > 1 && (
          <>
            <button type="button" onClick={() => answer('mine', asked)}>
              全部用我的
            </button>
            <button type="button" onClick={() => answer('theirs', asked)}>
              全部
              <Whose store={store} say={(s) => takeTheirs((id) => wroteLast(s, id), asked)} />
            </button>
          </>
        )}
        <Said text={detail} />
      </div>
      {asked.map((one, i) => {
        const place = clashName(nodes, one)
        return (
          <div className="film-save-choice" role="group" aria-label={place} key={`${one.id} ${one.clash.path.join(' ')} ${i}`}>
            {asked.length > 1 && <span>{place}</span>}
            {(['mine', 'theirs'] as const).map((whose) => (
              <button type="button" key={whose} onClick={() => answer(whose, [one])}>
                <small>{whose === 'mine' ? '我的' : <Whose store={store} say={(s) => theirsOf((id) => wroteLast(s, id), [one])} />}</small>
                <span>{clashValue(nodes, one, whose, backend)}</span>
              </button>
            ))}
          </div>
        )
      })}
    </div>
  )
}

/** Whose the other side is, which may be known only once the page hears of the agent that wrote it. */
const Whose = ({ store, say }: { store: Store; say(state: State): string }) => useStore(store, say)
