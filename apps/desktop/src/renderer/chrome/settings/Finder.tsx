/**
 * Above the settings' section list: the search across every place, whose results replace the list while it is typed
 * in, and below it the filter that shows only what differs from its default, with how many do.
 */
import { useEffect, useMemo, useRef, type ReactNode } from 'react'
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
  const query = useStore(store, (s) => s.settingsQuery)
  const setQuery = (settingsQuery: string) => store.set({ settingsQuery })
  const state = useStore(store, (s) => s)
  const hits = useMemo(() => search(query, state, sections), [query, state, sections])
  const count = useStore(store, (s) => modifiedCount(s, own))
  const finder = useRef<HTMLDivElement>(null)
  // The search stays, so the next result is one click away; Escape empties it. A result in another place goes back to
  // it, as the window comes from here.
  const choose = (hit: Hit) => {
    onModified(false)
    const { place } = store.state
    store.set({ place: hit.where.place === 'settings' || hit.where.place === 'canvas' ? hit.where : { ...hit.where, from: place } })
    if (hit.share) openShares(store)
  }
  // Escape empties the search first, wherever the keys are, as after a result was clicked; only with nothing searched
  // for does it take the window back to the canvas.
  useEscapeBack('settings-search', () => setQuery(''), query !== '')
  // The place takes the keys as it arrives, so the arrows and Space scroll it (places/Stage.tsx): a letter typed then
  // is the start of a search, as in a system's settings.
  useEffect(() => {
    const typed = (e: KeyboardEvent) => {
      const on = e.target as HTMLElement | null
      if (on?.dataset?.place !== 'settings' || e.key.length !== 1 || e.key === ' ' || e.ctrlKey || e.metaKey || e.altKey) return
      e.preventDefault()
      store.set({ settingsQuery: store.state.settingsQuery + e.key })
      finder.current?.querySelector('input')?.focus()
    }
    window.addEventListener('keydown', typed)
    return () => window.removeEventListener('keydown', typed)
  }, [store])
  // Back on the canvas the search is over: settings open next at their sections.
  useEffect(
    () => () => {
      if (store.state.place.place === 'canvas') store.set({ settingsQuery: '' })
    },
    [store],
  )
  return (
    <>
      <div
        ref={finder}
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
