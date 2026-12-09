/**
 * Above the settings' section list: the search across every place, whose results replace the list while it is typed
 * in, and below it the filter that shows only what differs from its default, with how many do.
 */
import { useMemo, useState, type ReactNode } from 'react'
import { useEscapeBack } from '../../modal'
import { useStore, type Store } from '../../store'
import { SearchField } from '../../ui/inputs'
import { Chip, CountBadge } from '../../ui/labels'
import { openShares } from '../ExportCard'
import type { SectionDef } from './sections'
import { modifiedCount, search, type Hit } from './settingsIndex'

export function Finder({
  store,
  sections,
  own,
  modified,
  onModified,
  children,
}: {
  store: Store
  /** Every section the page may open, of every place, which search looks through. */
  sections: readonly SectionDef[]
  /** The settings place's own, which the filter counts in. */
  own: readonly SectionDef[]
  /** Whether only what was modified shows, and the switch of it. */
  modified: boolean
  onModified(on: boolean): void
  /** The section list, shown while nothing is searched for. */
  children: ReactNode
}) {
  const [query, setQuery] = useState('')
  const state = useStore(store, (s) => s)
  const hits = useMemo(() => search(query, state, sections), [query, state, sections])
  const count = useStore(store, (s) => modifiedCount(s, own))
  // The search stays, so the next result is one click away; Escape empties it.
  const choose = (hit: Hit) => {
    onModified(false)
    store.set({ place: hit.where })
    if (hit.share) openShares()
  }
  // Escape empties the search first, wherever the keys are, as after a result was clicked; only with nothing searched
  // for does it take the window back to the canvas.
  useEscapeBack('settings-search', () => setQuery(''), query !== '')
  return (
    <>
      <div
        className="settings-finder"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && hits[0]) choose(hits[0])
        }}
      >
        <SearchField label="搜索设置" placeholder="搜索设置" value={query} onChange={setQuery} />
      </div>
      {query.trim() ? (
        hits.length ? (
          <ul className="settings-hits" aria-label="搜索结果">
            {hits.map((h) => (
              <li key={h.key}>
                <button onClick={() => choose(h)}>
                  <span>{h.label}</span>
                  <Chip>{h.at}</Chip>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="settings-hits-none">没有找到「{query.trim()}」。</p>
        )
      ) : (
        <>
          {children}
          <div className="settings-modified">
            <Chip selected={modified} onClick={() => onModified(!modified)}>
              只看已修改的
              <CountBadge count={count} tone={count ? 'accent' : 'neutral'} />
            </Chip>
          </div>
        </>
      )}
    </>
  )
}
