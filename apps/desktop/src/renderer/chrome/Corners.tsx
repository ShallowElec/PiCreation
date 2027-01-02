/**
 * What stands around the canvas and over every page. The canvas has a rail at its left with its tools (添加, 选择, 平移),
 * the search, liked only and ⋯ for the rest, the entries of menu `star.row` that have no other home (homes.ts), plugins'
 * among them, opening its panels beside it. The view is the zoom pill's under the minimap (ViewMenu.tsx), the places the
 * sidebar's (Sidebar.tsx), and undo, the project, the queue, the agent, the people and the money the header's (Header.tsx).
 * In the bottom-left corner the first page of a project just imported shows what it lacks (ImportNotice.tsx); the sample
 * board's, while nothing can run, only once a card of it is run (`quietSample`). A question that waits for an answer
 * opens its card there on any page (ask/AskCard.tsx).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import type { AppCommand } from '@picreation/kernel/shared/appContributions'
import { contributionId } from '@picreation/kernel/shared/appContributions'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import * as act from '../actions'
import { useFollowEdits } from '../agent/followEdits'
import { usePageHints } from '../agent/pageHints'
import { AskCard } from '../ask/AskCard'
import { toWorld } from '../canvas/camera'
import { freeOf } from '../canvas/geometry'
import { Mount } from '../canvas/Mount'
import { type Navigation } from '../canvas/navigation'
import type { View } from '../canvas/view'
import { jump } from '../places/places'
import * as icon from '../icons'
import { useKeyOf, useMenu } from '../registry'
import { holds, quietSample, useStore, type Store } from '../store'
import { dismiss, hold, keep, useToasts } from '../toast'
import { DeliveryHost, openDelivery } from './ExportCard'
import { Flyout } from './Flyout'
import { homeOf, type Home } from './homes'
import { ImportNotice } from './ImportNotice'
import { overlapsAny } from './overlap'
import { SearchPanel } from './SearchPanel'
import { ENGINE_LOGS } from './settings/Engine'
import { SettingsText } from './settings/sections'
import { Item } from './ViewMenu'

/** The rail's panels, each by the command of the entry that opens it. */
type Panel = 'search' | 'more'

/** The tools, as the rail shows them. */
const TOOLS = [
  { tool: 'select', label: '选择', command: 'selectTool', Icon: icon.Pointer },
  { tool: 'pan', label: '平移', command: 'panTool', Icon: icon.Hand },
] as const

interface RailItem {
  key: string
  label: string
  icon: ReactNode
  onClick(e: MouseEvent<HTMLButtonElement>): void
  on?: boolean
}

export function Corners({ store, view, navigation }: { store: Store; view: View; navigation: Navigation }) {
  const importRecipes = useCallback(() => {
    const middle = toWorld(view.camera, { x: view.viewport.w / 2, y: view.viewport.h / 2 })
    void act.importRecipeFile(store, middle).catch(act.failed)
  }, [store, view])
  usePageHints(store, importRecipes)
  useFollowEdits(store)
  const [corner, setCorner] = useState<HTMLDivElement | null>(null)
  const [carded, setCarded] = useState(false)
  const [panel, setPanel] = useState<Panel | null>(null)
  const cornerOpen = carded || panel !== null
  useEffect(() => store.set({ cornerOpen }), [store, cornerOpen])
  const [imported, setImported] = useState(act.importedReport)
  const closeImported = useCallback(() => setImported(null), [])
  const quiet = useStore(store, quietSample)
  const onlyLiked = useStore(store, (s) => s.onlyLiked)
  const home = useStore(store, (s) => s.home)
  const workspace = useStore(store, (s) => s.workspace)
  const inStory = workspace !== 'canvas'
  const keyOf = useKeyOf(store)
  const tool = useStore(store, (s) => s.tool)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const edited = useStore(store, (s) => s.edited)
  // Comparing and reviewing hold the canvas's place with a way back of their own; the rail would act on the canvas
  // hidden behind them.
  const covered = useStore(store, (s) => s.focus.comparing || s.focus.review)
  const toggle = (p: Panel) => setPanel((current) => (current === p ? null : p))
  const away = useStore(store, (s) => s.place.place !== 'canvas')
  const close = () => setPanel(null)
  useEffect(() => {
    if (away || home || inStory) setPanel(null)
  }, [away, home, inStory])
  const openLogs = useStore(store, (s) => s.openLogs)
  useEffect(() => {
    if (openLogs === false) return
    // The log is the engines place's, shown for the source the error came from, with the way back to it.
    store.set({ openLogs: false })
    jump(store, { ...ENGINE_LOGS, log: openLogs })
  }, [openLogs, store])
  const searchField = useRef<HTMLInputElement>(null)
  const openSearch = useStore(store, (s) => s.openSearch)
  useEffect(() => {
    if (!openSearch) return
    setPanel('search')
    // Already open, the field takes the keys again; opening, it takes them once it is there.
    searchField.current?.focus()
    store.set({ openSearch: false })
  }, [openSearch, store])

  // How each of the app's commands that has its home here shows.
  const app: Partial<Record<AppCommand, Omit<RailItem, 'key'>>> = {
    search: { label: `搜索 ${keyOf('search')}`, icon: <icon.Search />, onClick: () => toggle('search'), on: panel === 'search' },
    onlyLiked: {
      label: `${onlyLiked ? '显示全部图片' : '只看喜欢的图片'} ${keyOf('onlyLiked')}`,
      icon: <icon.Heart filled={onlyLiked} />,
      onClick: () => store.set({ onlyLiked: !onlyLiked }),
      on: onlyLiked,
    },
    importRecipes: {
      label: '导入参数…',
      icon: <icon.Import />,
      onClick: importRecipes,
    },
    exportLiked: {
      label: '导出喜欢的图片',
      // The export arrow, not a second heart: the heart in this row is the liked-only view.
      icon: <icon.Export />,
      onClick: (e) => openDelivery(store, 'export', 'liked', e.currentTarget),
    },
  }
  const row = useMenu(store, 'star.row').flatMap((command): RailItem[] => {
    const id = contributionId(command)
    if (command.plugin !== APP)
      return [{ key: id, label: command.data.title, icon: <icon.Plugin />, onClick: () => void act.runPluginCommand(id) }]
    const item = app[id as AppCommand]
    return item ? [{ key: id, ...item }] : []
  })

  const homes = (home: Home) => row.filter((item) => homeOf(item.key) === home)
  const more = homes('more')
  // Tidying moves the canvas's cards, which a picture's page hides.
  const tidies = mayEdit && !edited
  // With nothing in it, as while a picture is edited, the rail has no ⋯.
  const hasMore = more.length > 0 || tidies

  const railButton = (item: RailItem) => (
    <button
      key={item.key}
      className={`icon-button${item.on ? ' on' : ''}`}
      aria-label={item.label}
      data-tip={item.label}
      aria-expanded={item.on}
      onClick={item.onClick}
    >
      {item.icon}
    </button>
  )

  const panels = (
    <>
      {panel === 'more' && (
        <Flyout close={close}>
          {more.map((item) => (
            <Item
              key={item.key}
              onClick={(e) => {
                close()
                item.onClick(e)
              }}
            >
              {item.icon}
              {item.label}
            </Item>
          ))}
          {tidies && (
            <Item
              hint={keyOf('tidy')}
              onClick={() => {
                close()
                void act.tidy(store, 'canvas')
              }}
            >
              <icon.Tidy />
              整理画布
            </Item>
          )}
        </Flyout>
      )}
    </>
  )
  // The rail's groups, each with the line that ends it while it has something; a page that may not edit has fewer.
  const railGroups = [
    // A picture's page takes no new node.
    [
      mayEdit && !edited && (
        <icon.IconButton key="add" label={`添加 ${keyOf('add')}`} onClick={() => store.set({ openAdd: true })}>
          <icon.Plus />
        </icon.IconButton>
      ),
      ...TOOLS.map(({ tool: t, label, command, Icon }) => (
        <button
          key={t}
          className={`icon-button${tool === t ? ' on' : ''}`}
          aria-label={`${label} ${keyOf(command)}`}
          data-tip={`${label} ${keyOf(command)}`}
          aria-pressed={tool === t}
          onClick={() => store.set({ tool: t })}
        >
          <Icon />
        </button>
      )),
    ],
    homes('rail').map((item) =>
      item.key === 'search' && panel === 'search' ? (
        <SearchPanel key={item.key} store={store} view={view} close={close} label={item.label} field={searchField} style={{}} />
      ) : (
        railButton(item)
      ),
    ),
  ].filter((group) => group.some(Boolean))

  return (
    <>
      <div ref={setCorner} className={`corner${away || home ? ' beside' : ''}`}>
        {/*
          It stays through clicks elsewhere, unlike a panel: what the project lacks is read while it is set right. It is
          about the canvas, so a picture's page, a comparison or a review hides it until the canvas is back.
        */}
        {!carded && !panel && !away && !home && !inStory && !edited && !covered && !quiet && imported && (
          <ImportNotice store={store} view={view} report={imported} close={closeImported} />
        )}
      </div>
      {!away && !home && !inStory && (
        <>
          {!covered && !edited && (
            <nav className="rail cluster" aria-label="工具">
              {railGroups.map((group, i) => [...group, (i < railGroups.length - 1 || hasMore) && <hr key={`end${i}`} />])}
              {hasMore && (
                <button
                  className={`icon-button${panel === 'more' ? ' on' : ''}`}
                  aria-label="更多"
                  data-tip="更多"
                  aria-expanded={panel === 'more'}
                  onClick={() => toggle('more')}
                >
                  <icon.More />
                </button>
              )}
              {panels}
            </nav>
          )}
        </>
      )}
      <DeliveryHost store={store} />
      {/* Outside the corner, which would draw it under the cards; a failure leaves its mark there instead. */}
      <Mount id="canvas.screen.corner" store={store} tray={corner}>
        <AskCard store={store} navigation={navigation} onShown={setCarded} />
      </Mount>
      <Toasts store={store} />
    </>
  )
}

/**
 * What a toast must not hide, along the bottom's middle where toasts show: the card selected, which a toast about it,
 * such as how to drag it out, is read beside; the row of states on a picture's page; and the bars
 * of comparing and reviewing. The next suggestion must not cover the send button of a draft being reviewed.
 */
const UNDER_TOASTS = '.node.selected, .draft-card, .states, .compare-foot, .review-foot, .ask-panel'

function placeToasts(el: HTMLElement) {
  el.classList.remove('top')
  el.style.left = ''
  el.style.top = ''
  el.style.width = ''
  el.style.maxHeight = ''
  if (!overlapsAny(el, UNDER_TOASTS)) return
  el.classList.add('top')
  if (!overlapsAny(el, UNDER_TOASTS)) return

  // A portrait card can reach both edges. Wrap beside it, leaving room for the conversation too.
  const { top, width, height } = el.getBoundingClientRect()
  const covers = [...document.querySelectorAll(UNDER_TOASTS)].flatMap((other) => {
    const r = other.getBoundingClientRect()
    return r.width && r.height ? [{ x: r.left - 8, y: r.top - 8, w: r.width + 16, h: r.height + 16 }] : []
  })
  const room = freeOf({ x: 16, y: top, w: innerWidth - 32, h: innerHeight - top - 64 }, covers)
  // A sliver is worse than overlap: keep the message and its action readable.
  if (room.w < Math.min(width, 160) || room.h < Math.min(height, 48)) return
  el.style.left = `${room.x + room.w / 2}px`
  el.style.top = `${room.y}px`
  el.style.width = `${Math.min(width, room.w)}px`
  el.style.maxHeight = `${room.h}px`
}

function Toasts({ store }: { store: Store }) {
  const toasts = useToasts()
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !toasts.length) return
    const place = () => placeToasts(el)
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [toasts])
  return (
    <div ref={ref} className="toasts" role="status">
      {toasts.map((t) => (
        // Read, or about to be acted on: its time stops meanwhile.
        <p
          key={t.id}
          onPointerEnter={() => hold(t.id, true)}
          onPointerLeave={(e) => hold(t.id, e.currentTarget.matches(':focus-within'))}
          onFocus={() => hold(t.id, true)}
          onBlur={(e) => hold(t.id, e.currentTarget.matches(':hover'))}
        >
          <SettingsText store={store} text={t.text} />
          {t.action && (
            <button className="link" onClick={t.action.run}>
              {t.action.label}
            </button>
          )}
          {t.detail && !t.kept && (
            <button className="link" onClick={() => keep(t.id)}>
              详情
            </button>
          )}
          {(t.kept || t.closable) && <icon.CancelButton label="关闭" small onClick={() => dismiss(t.id)} />}
          {t.kept && t.detail && <code className="toast-detail">{t.detail}</code>}
        </p>
      ))}
    </div>
  )
}
