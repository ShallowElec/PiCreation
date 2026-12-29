/**
 * What is not the canvas sits in clusters around it, each entry of menu `star.row` (the app's first, APP_MENUS, then
 * plugins', less what the page's token may not do) by its home (homes.ts). A rail at the left holds the tools (添加,
 * 选择, 平移), the search, the agent and liked only, undo and redo, and ⋯ for the rest, plugins' entries with it, opening
 * its panels beside it. The view is the zoom pill's under the minimap (ViewMenu.tsx); the project, the queue, the people
 * and the money are the header's (Header.tsx).
 * The star in the bottom-left corner unfolds into the places beside the canvas (the model library, whose icon counts the
 * downloads, engines and platforms, whose icon counts the log's new lines, plugins, settings, and 成员 for a server's
 * owner; places/Stage.tsx); in a place it leads back to the canvas, and so does any entry that acts on the canvas,
 * before it acts. What must never be missed stays visible: a pill for each remote machine being paid for by the time
 * (BillingPill.tsx), and a mark on the star while a question waits for an answer in its card (ask/AskCard.tsx), a
 * provider plugin an agent wrote needs repair, or the server last chosen cannot be reached. The agent's line
 * (agent/PromptLine.tsx) grows along the bottom's middle. The first page of a project just imported shows what it lacks
 * (ImportNotice.tsx); the sample board's, while nothing can run, only once a card of it is run (`quietSample`). On the
 * project page there is only the star and what unfolds from it.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react'
import type { AppCommand } from '@picreation/kernel/shared/appContributions'
import { contributionId } from '@picreation/kernel/shared/appContributions'
import { runnableModels } from '@picreation/kernel/shared/image'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { client } from '../bridge'
import * as act from '../actions'
import { pageTurn } from '../agent/follow'
import { turnText } from '../agent/receiptText'
import { PromptLine } from '../agent/PromptLine'
import { useFollowEdits } from '../agent/followEdits'
import { usePageHints } from '../agent/pageHints'
import { visibleAsks } from '../ask/asks'
import { AskCard } from '../ask/AskCard'
import { toWorld } from '../canvas/camera'
import { Mount } from '../canvas/Mount'
import { type Navigation } from '../canvas/navigation'
import type { View } from '../canvas/view'
import { matchKey } from '../keymap'
import { isTyping } from '../keys'
import { held, stayed } from '../modal'
import { CANVAS, jump, openPlace, PLACE_NAMES, placeAt, type Away } from '../places/places'
import { backToLocal, servers, shell } from '../shell'
import companion from '../home/companion.png'
import * as icon from '../icons'
import { useKeymap, useKeyOf, useMenu, useWhenContext } from '../registry'
import { holds, quietSample, useStore, type Store } from '../store'
import { dismiss, hold, keep, useToasts } from '../toast'
import { BillingPills } from './BillingPill'
import { countRuns } from './queue'
import { ServerStatus } from './ServerStatus'
import { DeliveryHost, openDelivery } from './ExportCard'
import { Flyout } from './Flyout'
import { homeOf, type Home } from './homes'
import { ImportNotice } from './ImportNotice'
import { overlapsAny } from './overlap'
import { SearchPanel } from './SearchPanel'
import { useServerTrouble } from './servers/Servers'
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

interface RowItem {
  key: string
  label: string
  /** Shown under the icon while the row is open: a place's name, which `label` may follow with its state. */
  name?: string
  icon: ReactNode
  /** None for an item that only tells something, in its label. */
  onClick?(e: MouseEvent<HTMLButtonElement>): void
  on?: boolean
  disabled?: boolean
  mark?: string
  /** The mark says something failed. */
  bad?: boolean
  /** A mark with no number, which pulses: something it opens is under way out of sight, as its label says. */
  busy?: boolean
}

export function Corners({ store, view, navigation }: { store: Store; view: View; navigation: Navigation }) {
  const importRecipes = useCallback(() => {
    const middle = toWorld(view.camera, { x: view.viewport.w / 2, y: view.viewport.h / 2 })
    void act.importRecipeFile(store, middle).catch(act.failed)
  }, [store, view])
  usePageHints(store, importRecipes)
  useFollowEdits(store)
  const [unfolded, setUnfolded] = useState(false)
  const [corner, setCorner] = useState<HTMLDivElement | null>(null)
  // A place's page ends above the row, as tall as its billing pills and, on a phone, the lines its icons wrap to (shell.css `.place`).
  // Rounded up, not to the nearest pixel as offsetHeight is, so a row of 64.4 px never reaches into the page's margin.
  useEffect(() => {
    if (!corner) return
    const measure = () =>
      document.documentElement.style.setProperty('--corner-height', `${Math.ceil(corner.getBoundingClientRect().height)}px`)
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(corner)
    return () => watch.disconnect()
  }, [corner])
  const [carded, setCarded] = useState(false)
  const [panel, setPanel] = useState<Panel | null>(null)
  const agentOpen = useStore(store, (s) => s.agentLine)
  const setAgentOpen = useCallback((open: boolean) => store.set({ agentLine: open }), [store])
  const [imported, setImported] = useState(act.importedReport)
  const closeImported = useCallback(() => setImported(null), [])
  const quiet = useStore(store, quietSample)
  const runs = useStore(store, (s) => s.runs)
  const onlyLiked = useStore(store, (s) => s.onlyLiked)
  const home = useStore(store, (s) => s.home)
  const workspace = useStore(store, (s) => s.workspace)
  const inStory = workspace !== 'canvas'
  const history = useStore(store, (s) => s.history)
  const doc = useStore(store, (s) => s.doc)
  const keyOf = useKeyOf(store)
  const tool = useStore(store, (s) => s.tool)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const edited = useStore(store, (s) => s.edited)
  // Comparing and reviewing hold the canvas's place with a way back of their own; the rail would act on the canvas
  // hidden behind them.
  const covered = useStore(store, (s) => s.focus.comparing || s.focus.review)
  // Runs of pictures that are gone are not shown anywhere, so they are not counted either.
  const { running, queued, failed } = countRuns([...runs.values()].filter((r) => doc.nodes[r.node]))
  const asking = useStore(store, (s) => visibleAsks(s.asks, client).length > 0)
  const repair = useStore(store, (s) => s.plugins.plugins.some((p) => p.repair))
  const starName = '页面'
  const serverTrouble = useServerTrouble(store)
  const onServer = useStore(store, (s) => s.server !== undefined)
  // Downloads and dropped workflows members asked for, which wait for the owner, who alone may decide them, in 成员:
  // like a question, they mark the folded star, as the row that counts them is hidden while it is folded.
  const waiting = useStore(store, (s) => (holds(s, 'admin') ? (s.serverState?.view?.waiting ?? 0) : 0))
  // The star turns red for failed runs (`bad`), and its tip says why, after a question that waits for an answer.
  const starTip = asking
    ? `${starName}：有询问等待回答`
    : failed
      ? `${starName}：${failed} 个运行失败`
      : repair
        ? `${starName}：有插件需要处理`
        : serverTrouble
          ? `${starName}：无法连接上次的服务器`
          : waiting
            ? `${starName}：${waiting} 个请求等待批准`
            : starName
  const toggle = (p: Panel) => setPanel((current) => (current === p ? null : p))
  // While the backends are starting none is known to be unable to run; while the canvas shows the ways to start, they say so.
  const noBackend = useStore(store, (s) => !s.backend.starting && !s.firstRun && !runnableModels(s.backend).length)
  const place = useStore(store, (s) => s.place.place)
  const away = place !== 'canvas'
  const go = (section: string) => store.set({ place: placeAt(section) })
  const again = (to: Away) => openPlace(store, to)
  const close = () => setPanel(null)
  // The line moves with the project; a place or the project page hides it, but going from canvas to film does not.
  useEffect(() => {
    if (away || home || inStory) setPanel(null)
    if (away || home || !mayEdit) setAgentOpen(false)
  }, [away, home, inStory, mayEdit, setAgentOpen])
  // The row is a way out of the canvas, taken once a place or the project page is left or a picture's page is open; left
  // unfolded, it would wait over the canvas for a choice already made.
  const editing = edited !== null
  useEffect(() => {
    if (!away) setUnfolded(false)
  }, [away, home])
  useEffect(() => {
    if (editing) setUnfolded(false)
  }, [editing])
  const openLogs = useStore(store, (s) => s.openLogs)
  useEffect(() => {
    if (openLogs === false) return
    // The log is the engines place's, shown for the source the error came from, with the way back to it.
    store.set({ openLogs: false })
    jump(store, { ...ENGINE_LOGS, log: openLogs })
  }, [openLogs, store])
  const closeAgent = useCallback(() => setAgentOpen(false), [setAgentOpen])
  const agentField = useRef<HTMLTextAreaElement>(null)
  const openAgent = useStore(store, (s) => s.openAgent)
  const keymap = useKeymap(store)
  const context = useWhenContext(store)
  useEffect(() => {
    if (away || home || !inStory || !mayEdit) return
    const down = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.keyCode === 229 || held() || isTyping(event.target)) return
      const binding = matchKey(event, context, keymap)
      if (binding?.plugin !== APP || binding.command !== 'agent') return
      event.preventDefault()
      store.set({ openAgent: true })
    }
    window.addEventListener('keydown', down)
    return () => window.removeEventListener('keydown', down)
  }, [store, away, home, inStory, mayEdit, keymap, context])
  const openLine = useCallback(() => {
    // The line is what is open then: the places fold back and the rail's panel closes.
    setUnfolded(false)
    setPanel(null)
    setAgentOpen(true)
  }, [setAgentOpen])
  useEffect(() => {
    if (!openAgent) return
    openLine()
    // Already open, the field takes the keys again; opening, it takes them once it is there.
    if (!store.state.agentDrafts.length) agentField.current?.focus()
    store.set({ openAgent: false })
  }, [openAgent, openLine, store])
  // What this page's running turn does; undefined while none runs.
  const unseen = useStore(store, (s) => {
    const turn = pageTurn(s)
    if (!turn || s.agentLine) return
    const work = s.agents.find((a) => a.id === turn.turn)
    if (!work?.stopped) return work?.waiting ? '等待你确认' : turnText(turn)
  })
  const searchField = useRef<HTMLInputElement>(null)
  const openSearch = useStore(store, (s) => s.openSearch)
  useEffect(() => {
    if (!openSearch) return
    setPanel('search')
    // Already open, the field takes the keys again; opening, it takes them once it is there.
    searchField.current?.focus()
    store.set({ openSearch: false })
  }, [openSearch, store])

  const updates = useStore(store, (s) => s.updates)
  const unseenLogs = useStore(store, (s) => s.unseenLogs)
  const newLogs = unseenLogs > 0
  const logMark = unseenLogs > 99 ? '99+' : String(unseenLogs)
  const downloads = useStore(store, (s) => s.downloads.downloads)
  const downloading = downloads.filter((d) => d.state === 'queued' || d.state === 'running' || d.state === 'verifying').length
  const stalled = downloads.some((d) => d.state === 'failed')
  // How each of the app's commands in the row shows.
  const app: Partial<Record<AppCommand, Omit<RowItem, 'key'>>> = {
    undo: {
      label: history.undo ? `撤销「${history.undo}」 ${keyOf('undo')}` : '撤销',
      icon: <icon.Undo />,
      onClick: () => void act.undo(store),
      disabled: !history.undo,
    },
    redo: {
      label: history.redo ? `重做「${history.redo}」 ${keyOf('redo')}` : '重做',
      icon: <icon.Redo />,
      onClick: () => void act.redo(store),
      disabled: !history.redo,
    },
    search: { label: `搜索 ${keyOf('search')}`, icon: <icon.Search />, onClick: () => toggle('search'), on: panel === 'search' },
    agent: {
      label: unseen ? `小派正在做：${unseen}` : `问小派 ${keyOf('agent')}`,
      busy: !!unseen,
      icon: <img className="agent-companion" src={companion} alt="" draggable={false} />,
      onClick: openLine,
      on: agentOpen,
    },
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
    // While anything downloads or failed to, the library opens at its downloads, which its mark counts.
    models: {
      label: `${PLACE_NAMES.models}${downloading ? `：${downloading} 项下载中` : stalled ? '：有下载失败' : ''}`,
      name: PLACE_NAMES.models,
      icon: <icon.Models />,
      onClick: () => (downloading || stalled ? go('downloads') : again('models')),
      on: place === 'models',
      ...(downloading ? { mark: String(downloading) } : stalled ? { mark: '!' } : {}),
      ...(stalled ? { bad: true } : {}),
    },
    // The place holds the log too, so it counts the log's new errors, the lines the person may act on, and opens at them.
    engines: {
      label: noBackend
        ? `${PLACE_NAMES.engines}：没有可用的引擎或平台`
        : newLogs
          ? `${PLACE_NAMES.engines}：${unseenLogs} 个新错误`
          : PLACE_NAMES.engines,
      name: PLACE_NAMES.engines,
      icon: <icon.Engine />,
      onClick: () => (newLogs ? store.set({ place: ENGINE_LOGS }) : again('engines')),
      on: place === 'engines',
      ...(noBackend ? { mark: '!' } : newLogs ? { mark: logMark } : {}),
    },
    plugins: {
      label: repair ? `${PLACE_NAMES.plugins}：有插件需要处理` : PLACE_NAMES.plugins,
      name: PLACE_NAMES.plugins,
      icon: <icon.Plugin />,
      onClick: () => again('plugins'),
      on: place === 'plugins',
      ...(repair ? { mark: '!' } : {}),
    },
    activity: {
      label: PLACE_NAMES.activity,
      name: PLACE_NAMES.activity,
      icon: <icon.Activity />,
      onClick: () => again('activity'),
      on: place === 'activity',
    },
    settings: {
      label: PLACE_NAMES.settings,
      name: PLACE_NAMES.settings,
      icon: <icon.Settings />,
      onClick: () => again('settings'),
      on: place === 'settings',
    },
    // A server's owner's alone, whose people, queue and machine are its gateway's and its worker's.
    ...(onServer && {
      members: {
        label: waiting ? `${PLACE_NAMES.members}：${waiting} 个请求等待批准` : PLACE_NAMES.members,
        name: PLACE_NAMES.members,
        icon: <icon.People />,
        onClick: () => again('members'),
        on: place === 'members',
        ...(waiting ? { mark: String(waiting) } : {}),
      },
    }),
    // The desktop app's alone, where a window can move between this machine and servers.
    ...((servers || backToLocal) && {
      servers: {
        label: serverTrouble ? `${PLACE_NAMES.servers}：无法连接上次的服务器` : PLACE_NAMES.servers,
        name: PLACE_NAMES.servers,
        icon: <icon.Machine />,
        onClick: () => store.set({ place: { place: 'servers' } }),
        on: place === 'servers',
        ...(serverTrouble ? { mark: '!', bad: true } : {}),
      },
    }),
  }
  const row = useMenu(store, 'star.row').flatMap((command): RowItem[] => {
    const id = contributionId(command)
    if (command.plugin !== APP)
      return [{ key: id, label: command.data.title, icon: <icon.Plugin />, onClick: () => void act.runPluginCommand(id) }]
    const item = app[id as AppCommand]
    return item ? [{ key: id, ...item }] : []
  })
  // A downloaded update waits at the front of the row, and the star carries a mark until it is installed.
  if (updates.state === 'ready' && shell) {
    row.unshift({
      key: 'update',
      label: `${updates.rollback ? '重启并回退到' : '重启并更新到'} ${updates.version}`,
      name: updates.rollback ? '回退' : '更新',
      icon: <icon.Again />,
      onClick: () => void shell?.installUpdate().catch(act.failed),
      mark: '新',
    })
  }

  const homes = (home: Home) => row.filter((item) => homeOf(item.key) === home)
  const more = homes('more')
  // Tidying moves the canvas's cards, which a picture's page hides.
  const tidies = mayEdit && !edited
  // With nothing in it, as while a picture is edited, the rail has no ⋯.
  const hasMore = more.length > 0 || tidies

  const rowButton = (item: RowItem, i: number, shown = unfolded) => (
    <button
      key={item.key}
      className={`icon-button${item.name ? ' named' : ''}${item.on ? ' on' : ''}`}
      style={{ '--i': i } as CSSProperties}
      aria-label={item.label}
      data-tip={item.label === item.name ? undefined : item.label}
      aria-expanded={item.on}
      disabled={item.disabled}
      tabIndex={shown ? undefined : -1}
      onClick={(e) => {
        // A page that shows something once, such as a token just made, keeps the window until it is done with.
        if (stayed()) return
        if (away && !PLACE_ITEMS.has(item.key)) store.set({ place: CANVAS })
        item.onClick?.(e)
      }}
    >
      {item.icon}
      {item.name && <span className="button-name">{item.name}</span>}
      {item.mark && <span className={item.bad ? 'mark bad' : 'mark'}>{item.mark}</span>}
      {item.busy && <span className="mark busy" />}
    </button>
  )

  const panels = (
    <>
      {panel === 'more' && (
        <Flyout close={close}>
          {more.map((item) => (
            <Item
              key={item.key}
              disabled={item.disabled}
              onClick={(e) => {
                close()
                item.onClick?.(e)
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
  // Leave the entire timeline visible, including when a long prompt wraps or controls take another row.
  const dock = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = dock.current
    if (!element || !inStory) return
    const measure = () => document.documentElement.style.setProperty('--agent-height', `${element.offsetHeight}px`)
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(element)
    return () => watch.disconnect()
  }, [inStory, home, mayEdit])
  const exporting = useStore(store, (s) => !!s.exportDialog)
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
    homes('find').map((item, i) =>
      item.key === 'search' && panel === 'search' ? (
        <SearchPanel key={item.key} store={store} view={view} close={close} label={item.label} field={searchField} style={{}} />
      ) : (
        rowButton(item, i, true)
      ),
    ),
    homes('history').map((item, i) => rowButton(item, i, true)),
  ].filter((group) => group.some(Boolean))

  return (
    <>
      <div ref={setCorner} className="corner">
        <button
          className={`star${unfolded ? ' unfolded' : ''}${failed ? ' bad' : running + queued > 0 ? ' busy' : ''}${updates.state === 'ready' || asking || repair || serverTrouble || waiting ? ' marked' : ''}`}
          aria-expanded={unfolded}
          aria-label={starTip}
          data-tip={unfolded ? undefined : starTip}
          // In a place too it unfolds the row, so another place is one click away; Escape and the place's head go back.
          onClick={() => {
            setUnfolded(!unfolded)
            setPanel(null)
            setAgentOpen(false)
          }}
        >
          <icon.Star size={22} />
        </button>
        {/* They are the header's, and the star's while a place hides the page it is on. */}
        {away && <BillingPills store={store} />}
        {away && <ServerStatus store={store} />}
        <div className={`unfold${unfolded ? ' shown' : ''}`} aria-hidden={!unfolded}>
          {homes('places').map((item, i) => rowButton(item, i))}
        </div>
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
      {!home && mayEdit && (
        <div ref={dock} className={`agent-dock${inStory ? ' on-film' : ''}`} hidden={away || exporting}>
          <PromptLine
            store={store}
            open={agentOpen}
            close={closeAgent}
            field={agentField}
            covered={carded || panel !== null || away || exporting}
          />
        </div>
      )}
      <DeliveryHost store={store} />
      {/* Outside the corner, which would draw it under the cards; a failure leaves its mark beside the star instead. */}
      <Mount id="canvas.screen.corner" store={store} tray={corner}>
        <AskCard store={store} navigation={navigation} onShown={setCarded} />
      </Mount>
      <Toasts store={store} />
    </>
  )
}

/** The row's items that open a place, or a section of one; every other acts on the canvas. */
const PLACE_ITEMS: ReadonlySet<string> = new Set<AppCommand>(['models', 'engines', 'plugins', 'activity', 'settings', 'members', 'servers'])

/**
 * What a toast must not hide, along the bottom's middle where toasts show: the card selected, which a toast about it,
 * such as how to drag it out, is read beside; the row of states on a picture's page; and the bars
 * of comparing and reviewing. The next suggestion must not cover the send button of a draft being reviewed.
 */
const UNDER_TOASTS = '.node.selected, .draft-card, .states, .compare-foot, .review-foot, .agent-dock'

function Toasts({ store }: { store: Store }) {
  const toasts = useToasts()
  // Where the bottom's middle is over something they must not hide, they show at the top instead.
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.classList.remove('top')
    el.classList.toggle('top', overlapsAny(el, UNDER_TOASTS))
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
