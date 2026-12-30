/**
 * The one way between the project page and the places, the same everywhere: it stands at the left of the project page and
 * of every place. In a project it is closed, and ☰ slides it in over the page; choosing an entry, Escape or a press
 * outside closes it again.
 */
import { useEffect, useRef } from 'react'
import * as icon from '../icons'
import { stayed, useDismiss } from '../modal'
import { useStore, type Store } from '../store'
import { useEntries, useMenuNews } from './entries'
import './sidebar.css'

const ID = 'sidebar'

export function Sidebar({ store }: { store: Store }) {
  const onHome = useStore(store, (s) => s.home && s.place.place === 'canvas')
  const stands = useStore(store, (s) => s.home || s.place.place !== 'canvas')
  const open = useStore(store, (s) => s.menu)
  const nav = useRef<HTMLElement>(null)
  const first = useRef<HTMLButtonElement>(null)
  const entries = useEntries(store)
  const slides = open && !stands
  useDismiss(
    (target) => !!nav.current?.contains(target) || (target instanceof Element && !!target.closest('.sidebar-button')),
    () => store.set({ menu: false }),
    slides,
  )
  useEffect(() => {
    if (stands) store.set({ menu: false })
  }, [stands, store])
  useEffect(() => {
    if (slides) first.current?.focus({ preventScroll: true })
  }, [slides])
  return (
    <nav
      ref={nav}
      id={ID}
      className={`sidebar${onHome ? ' on-home' : ''}${stands ? ' stands shown' : open ? ' shown' : ''}`}
      aria-label="导航"
      inert={!stands && !open}
    >
      {onHome && <div className="home-brand">PiCreation</div>}
      {entries.map((entry, i) => (
        <button
          ref={i ? undefined : first}
          key={entry.key}
          type="button"
          className="icon-button side-entry"
          aria-label={entry.news ? `${entry.name}：${entry.news}` : entry.name}
          aria-current={entry.current ? 'page' : undefined}
          data-tip={entry.news ?? entry.tip}
          onClick={() => {
            // A page that shows something once, such as a token just made, keeps the window until it is done with.
            if (stayed()) return
            store.set({ menu: false })
            entry.open()
          }}
        >
          {entry.icon}
          <span>{entry.name}</span>
          {entry.mark && <span className={entry.bad ? 'mark bad' : 'mark'}>{entry.mark}</span>}
        </button>
      ))}
    </nav>
  )
}

/** ☰, which opens the sidebar in a project and says what it would show. It has the focus again once the sidebar closes. */
export function SidebarButton({ store }: { store: Store }) {
  const open = useStore(store, (s) => s.menu)
  const { said, bad } = useMenuNews(store)
  const button = useRef<HTMLButtonElement>(null)
  const was = useRef(open)
  useEffect(() => {
    if (was.current && !open) button.current?.focus({ preventScroll: true })
    was.current = open
  }, [open])
  const news = said.join('，')
  return (
    <button
      ref={button}
      type="button"
      className={`home-nav-btn sidebar-button${open ? ' lit' : ''}`}
      aria-label="菜单"
      aria-description={news || undefined}
      aria-expanded={open}
      aria-controls={ID}
      data-tip={open ? undefined : ['菜单', ...said].join('：')}
      onClick={() => store.set({ menu: !open })}
    >
      <icon.Menu />
      {news && <span className={bad ? 'menu-news bad' : 'menu-news'} />}
    </button>
  )
}
