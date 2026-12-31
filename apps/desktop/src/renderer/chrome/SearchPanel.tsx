/**
 * The search in the canvas's rail (canvas/search.ts). Its icon unfolds a field beside it, and what it finds lists under that,
 * each hit with its picture, or its kind's mark without one, its name and each way it was found as a chip; the filters
 * stay over the list as chips that add themselves to the query, and × empties it. ↑ ↓ choose a hit; Enter or a click
 * glides the camera there, then selects the hit and flashes it, as a row of the queue does, and the search stays open for
 * the next. Pointing at a hit never moves the camera. While it has a query, the pictures, snippets and notes it does not
 * find step back on the canvas (NodesLayer).
 */
import { thumbUrl } from '@picreation/kernel/shared/api'
import { cardTitle, readImage } from '@picreation/kernel/shared/image'
import { kindOf, stillOf } from '@picreation/kernel/shared/media'
import { readNote, readWords } from '@picreation/kernel/shared/text'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject } from 'react'
import { TILES } from '../canvas/AddPanel'
import { search, type Hit } from '../canvas/search'
import type { View } from '../canvas/view'
import * as icon from '../icons'
import { isEnter } from '../keys'
import { useStore, type Store } from '../store'
import { Chip } from '../ui/labels'
import { Flyout } from './Flyout'

/** How many hits the list shows; past them, the canvas still shows every one by not dimming it. */
const SHOWN = 50

/** The filters (canvas/search.ts), each a chip that adds its key to the query, and what it finds as the chip's tip. */
const FILTERS = [
  { name: '模型', token: '模型:', tip: '模型名称的一部分，例如 模型:flux' },
  { name: '种子', token: '种子:', tip: '完整的种子，例如 种子:42' },
  { name: '日期', token: '日期:', tip: '今天、昨天、本周，或 2026-11-26、2026-11-01..2026-11-26' },
  { name: '喜欢', token: '喜欢', tip: '只找喜欢的结果' },
] as const

/** Whether `query` holds filter `token` already, a key with or without its value, in either form of colon. */
const holdsFilter = (query: string, token: string) =>
  query
    .normalize('NFKC')
    .split(/\s+/)
    .some((word) => (token.endsWith(':') ? word.startsWith(token) : word === token))

/** What the search finds, best first; null while it has no query, when nothing steps back. */
export function useSearchHits(store: Store): Hit[] | null {
  const query = useStore(store, (s) => s.search)
  const doc = useStore(store, (s) => s.doc)
  const models = useStore(store, (s) => s.backend.models)
  return useMemo(() => (query.trim() ? search(query, { doc, models, now: Date.now() }) : null), [query, doc, models])
}

/** The line a hit was found by, its words found marked. */
export function MatchLine({ match: { text, from, to } }: { match: NonNullable<Hit['match']> }) {
  return (
    <span className="hit-match">
      {text.slice(0, from)}
      <mark>{text.slice(from, to)}</mark>
      {text.slice(to)}
    </span>
  )
}

export function SearchPanel({
  store,
  view,
  close,
  label,
  field,
  style,
}: {
  store: Store
  /** Where it says how far it reaches over the canvas from the left, so a hit the camera glides to is shown right of it. */
  view: Pick<View, 'insets'>
  close: () => void
  /** The row item's label, with its key. */
  label: string
  /** The field, which ⌘F puts the keys back in while the search is open. */
  field: RefObject<HTMLInputElement | null>
  /** Its place in the row's unfolding. */
  style: CSSProperties
}) {
  const query = useStore(store, (s) => s.search)
  const doc = useStore(store, (s) => s.doc)
  const hits = useSearchHits(store)
  const [chosen, setChosen] = useState(0)
  const chosenHit = useRef<HTMLButtonElement>(null)
  useEffect(() => field.current?.focus(), [field])
  // The list scrolls, and only fits some of its hits: the one Enter glides to stays in view. In braces: Chromium's
  // scrollIntoView returns a promise, which React would take for the effect's cleanup and call as the search closes.
  useEffect(() => {
    chosenHit.current?.scrollIntoView({ block: 'nearest' })
  }, [chosen])
  // Closed, it lets every picture back.
  useEffect(() => () => store.set({ search: '' }), [store])
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const parts = [root.current?.querySelector('.search-box'), root.current?.querySelector('.flyout')]
    view.insets.left = Math.max(0, ...parts.map((el) => el?.getBoundingClientRect().right ?? 0))
  })
  useEffect(
    () => () => {
      view.insets.left = 0
    },
    [view],
  )
  const shown = hits?.slice(0, SHOWN) ?? []
  const go = (hit: Hit) => store.set({ showNode: hit.node })
  const ask = (next: string) => {
    setChosen(0)
    store.set({ search: next })
    field.current?.focus()
  }
  // A key the query holds already is only typed on; 喜欢, which has no value, comes off again.
  const filter = (token: string) => {
    if (!holdsFilter(query, token)) ask(`${query.trimEnd()}${query.trim() ? ' ' : ''}${token}`)
    else if (token.endsWith(':')) field.current?.focus()
    else
      ask(
        query
          .split(/\s+/)
          .filter((word) => word.normalize('NFKC') !== token)
          .join(' '),
      )
  }
  const keys = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      // Only the search closes: on the canvas, Escape would also let go of the selection.
      e.stopPropagation()
      close()
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const n = shown.length
      if (n) setChosen((c) => (c + (e.key === 'ArrowDown' ? 1 : -1) + n) % n)
    } else if (isEnter(e)) {
      const hit = shown[chosen]
      if (hit) go(hit)
    }
  }
  return (
    <div ref={root} className="search" style={style}>
      <button className="icon-button on" aria-label={label} data-tip={label} aria-expanded onClick={close}>
        <icon.Search />
      </button>
      <span className="search-box">
        <input
          ref={field}
          className="search-field"
          value={query}
          placeholder="搜索画布"
          aria-label="搜索画布"
          onChange={(e) => {
            setChosen(0)
            store.set({ search: e.target.value })
          }}
          onKeyDown={keys}
        />
        {query && <icon.CancelButton label="清空搜索" small onClick={() => ask('')} />}
      </span>
      <Flyout close={close} size="wide">
        <div className="search-filters" role="group" aria-label="筛选">
          {FILTERS.map((f) => (
            <span key={f.name} data-tip={f.tip}>
              <Chip selected={holdsFilter(query, f.token)} onClick={() => filter(f.token)}>
                {f.name}
              </Chip>
            </span>
          ))}
        </div>
        {hits === null ? (
          <p className="quiet">按提示词或名称搜索</p>
        ) : hits.length === 0 ? (
          <p className="quiet">没有找到</p>
        ) : (
          <>
            <h3>{hits.length > SHOWN ? `找到 ${hits.length} 项，列出前 ${SHOWN} 项` : `找到 ${hits.length} 项`}</h3>
            {shown.map((hit, i) => {
              const p = readImage(doc.nodes[hit.node])
              const result = p?.results[hit.result ?? p.current]
              const still = result && stillOf(result)
              const text = p ? null : readWords(doc.nodes[hit.node])
              // Without a picture to show, the mark of what it is, as the add panel's tiles draw it.
              const kind = p ? (result ? kindOf(result) : (p.recipe?.output ?? 'image')) : readNote(doc.nodes[hit.node]) ? 'note' : 'text'
              const Mark = TILES[kind]
              return (
                <button
                  key={hit.node}
                  ref={i === chosen ? chosenHit : undefined}
                  className={`item hit${i === chosen ? ' on' : ''}`}
                  onClick={() => {
                    setChosen(i)
                    go(hit)
                  }}
                >
                  {still ? (
                    <img className="hit-thumb" src={thumbUrl(still, 64)} alt="" draggable={false} />
                  ) : (
                    <span className={`hit-thumb tile-${kind}`} {...(kind === 'audio' && { role: 'img', 'aria-label': '音频' })}>
                      <span className="add-tile">
                        <Mark />
                      </span>
                    </span>
                  )}
                  <b>{p ? cardTitle(doc, p) : text?.name}</b>
                  <span className="hit-why">
                    {hit.match && <MatchLine match={hit.match} />}
                    {hit.why.map((why) => (
                      <Chip key={why}>{why}</Chip>
                    ))}
                  </span>
                </button>
              )
            })}
          </>
        )}
      </Flyout>
    </div>
  )
}
