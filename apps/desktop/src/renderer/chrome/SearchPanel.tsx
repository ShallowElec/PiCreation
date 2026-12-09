/**
 * The search in the ✦ row (canvas/search.ts). Its icon unfolds a field in the row, and what it finds lists above it,
 * each hit with its picture, or its kind's mark without one, its name and each way it was found as a chip. ↑ ↓ choose
 * a hit; Enter or a click glides the camera there and flashes the picture, and the search stays open for the next.
 * Pointing at a hit never moves the camera. While it has a query, the pictures and texts it does not find step back on the canvas (NodesLayer).
 */
import { thumbUrl } from '@picreation/kernel/shared/api'
import { kindOf, nodeRect, readImage, stillOf } from '@picreation/kernel/shared/image'
import { cardRect } from '@picreation/kernel/shared/layout'
import { readText } from '@picreation/kernel/shared/text'
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject } from 'react'
import { TILES } from '../canvas/AddPanel'
import type { Navigation } from '../canvas/navigation'
import { search, type Hit } from '../canvas/search'
import * as icon from '../icons'
import { isEnter } from '../keys'
import { useStore, type Store } from '../store'
import { Chip } from '../ui/labels'
import { Flyout } from './Flyout'

/** How many hits the list shows; past them, the canvas still shows every one by not dimming it. */
const SHOWN = 50

/** What the search finds, best first; null while it has no query, when nothing steps back. */
export function useSearchHits(store: Store): Hit[] | null {
  const query = useStore(store, (s) => s.search)
  const doc = useStore(store, (s) => s.doc)
  const models = useStore(store, (s) => s.backend.models)
  return useMemo(() => (query.trim() ? search(query, { doc, models, now: Date.now() }) : null), [query, doc, models])
}

export function SearchPanel({
  store,
  navigation,
  close,
  label,
  field,
  style,
}: {
  store: Store
  navigation: Navigation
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
  const shown = hits?.slice(0, SHOWN) ?? []
  const go = (hit: Hit) => {
    const node = doc.nodes[hit.node]
    const p = readImage(node)
    if (node && p) navigation.goTo(nodeRect(node, p), { pulse: hit.node })
    else if (node) navigation.goTo(cardRect(node), { pulse: hit.node })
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
    <div className="search" style={style}>
      <button className="icon-button on" aria-label={label} data-tip={label} aria-expanded onClick={close}>
        <icon.Search />
      </button>
      <input
        ref={field}
        className="search-field"
        value={query}
        placeholder="搜索图片和文本"
        aria-label="搜索图片和文本"
        onChange={(e) => {
          setChosen(0)
          store.set({ search: e.target.value })
        }}
        onKeyDown={keys}
      />
      <Flyout close={close} size="wide">
        {hits === null ? (
          <p className="quiet">按提示词或名称搜索，可用 模型: 种子: 日期: 喜欢 筛选</p>
        ) : hits.length === 0 ? (
          <p className="quiet">没有找到</p>
        ) : (
          <>
            <h3>{hits.length > SHOWN ? `找到 ${hits.length} 项，列出前 ${SHOWN} 项` : `找到 ${hits.length} 项`}</h3>
            {shown.map((hit, i) => {
              const p = readImage(doc.nodes[hit.node])
              const result = p?.results[hit.result ?? p.current]
              const still = result && stillOf(result)
              const text = p ? null : readText(doc.nodes[hit.node])
              // Without a picture to show, the mark of what it is, as the add panel's tiles draw it.
              const kind = !p ? 'text' : (result ? kindOf(result) : p.recipe?.output) === 'video' ? 'video' : 'image'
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
                    <span className={`hit-thumb tile-${kind}`}>
                      <span className="add-tile">
                        <Mark />
                      </span>
                    </span>
                  )}
                  <b>{p?.name ?? text?.name}</b>
                  <span className="hit-why">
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
