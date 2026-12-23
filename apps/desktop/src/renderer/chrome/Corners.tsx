/**
 * What is not the canvas sits in clusters around it, each entry of menu `star.row` (the app's first, APP_MENUS, then
 * plugins', less what the page's token may not do) by its home (homes.ts). A rail at the left holds the tools (添加,
 * 选择, 平移; the edit tools while a picture is edited), the search, the agent, liked only and the queue, undo and redo,
 * and ⋯ for the rest, plugins' entries with it, opening its panels beside it. The project is at the top left and the
 * people and the money at the top right (TopClusters.tsx); the view is the zoom pill's under the minimap (ViewMenu.tsx).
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
import { onColab } from '@picreation/kernel/shared/calls/colab'
import { anyCanRun, money, readImage } from '@picreation/kernel/shared/image'
import { offerWords } from '@picreation/kernel/shared/places'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { SETTLED, type OpenRequest, type RunState } from '@picreation/kernel/shared/api'
import type { JobStatus } from '@picreation/plugin-api'
import { api, client } from '../bridge'
import * as act from '../actions'
import { PromptLine } from '../agent/PromptLine'
import { visibleAsks } from '../ask/asks'
import { AskCard } from '../ask/AskCard'
import { toWorld } from '../canvas/camera'
import { Mount } from '../canvas/Mount'
import { againLabel, awayTip, madeCount, phaseOf, useQueuePlace, WaitAgain, waiting } from '../canvas/RecipeBar'
import { OrderedBy } from '../canvas/RunStatus'
import { useFailure, useRunStep } from '../canvas/hooks/useCheck'
import { type Navigation } from '../canvas/navigation'
import { useView, type View } from '../canvas/view'
import { useHover } from '../hover'
import { stayed } from '../modal'
import { CANVAS, jump, openPlace, PLACE_NAMES, placeAt, type Away } from '../places/places'
import { backToLocal, servers, shell } from '../shell'
import * as icon from '../icons'
import { EditTools } from './EditTools'
import { useKeyOf, useMenu } from '../registry'
import { Said } from '../said'
import { holds, lostJob, quietSample, useProjectSpent, useStore, type Store } from '../store'
import { dismiss, hold, keep, useToasts } from '../toast'
import { Chip, ORDERS_AGAIN, Stat, Status, Unavailable, type Tone } from '../ui/labels'
import { Meter } from '../ui/meters'
import { BillingPills } from './BillingPill'
import { comingText, isPaused, laneName, mayContinue, queueText } from './queue'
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
import { FocusBack, PeopleCluster, presenceLabel, ProjectCluster, WorkspaceTabs } from './TopClusters'
import { Item } from './ViewMenu'

/** The rail's panels, each by the command of the entry that opens it. */
type Panel = 'queue' | 'search' | 'more'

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
  /** The mark says something may need the person. */
  warn?: boolean
  /** A mark with no number, which pulses: something it opens is under way out of sight, as its label says. */
  busy?: boolean
}

export function Corners({ store, view, navigation }: { store: Store; view: View; navigation: Navigation }) {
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
  const requests = useStore(store, (s) => s.openRequests)
  const unsettled = requests.filter((r) => !SETTLED.has(r.status)).length
  const settled = requests.length - unsettled
  const onlyLiked = useStore(store, (s) => s.onlyLiked)
  const home = useStore(store, (s) => s.home)
  const workspace = useStore(store, (s) => s.workspace)
  const inStory = workspace !== 'canvas'
  const library = useStore(store, (s) => s.library)
  // On the way back from the projects the camera is still theirs, and a canvas left before it has landed would keep it.
  const inLibrary = useStore(store, (s) => s.library || s.focus.library)
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const history = useStore(store, (s) => s.history)
  const open = useView(view, (v) => v.open !== null)
  const doc = useStore(store, (s) => s.doc)
  const keyOf = useKeyOf(store)
  const tool = useStore(store, (s) => s.tool)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const edited = useStore(store, (s) => s.edited)
  // Comparing and reviewing hold the canvas's place with a way back of their own; the rail and the project would act on
  // the canvas hidden behind them.
  const covered = useStore(store, (s) => s.focus.comparing || s.focus.review)
  // Runs of pictures that are gone are not shown anywhere, so they are not counted either.
  const shown = [...runs.values()].filter((r) => doc.nodes[r.node])
  const active = shown.filter((r) => r.state !== 'failed').length
  const running = shown.filter((r) => r.state === 'running').length
  // Held after a restart: in the queue, but nothing is being made for them until the person lets them go.
  const paused = shown.filter(isPaused).length
  // A run the app was closed on did not fail, so it does not turn the star red.
  const failed = shown.filter((r) => r.state === 'failed' && !r.interrupted).length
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
  const noBackend = useStore(store, (s) => !s.backend.starting && !s.firstRun && !anyCanRun(s.backend))
  const place = useStore(store, (s) => s.place.place)
  const away = place !== 'canvas'
  const go = (section: string) => store.set({ place: placeAt(section) })
  const again = (to: Away) => openPlace(store, to)
  const close = () => setPanel(null)
  // A panel or the agent's line is about the canvas, which a place slides out of view and the library flies away from:
  // the line there would go on changing a project no longer in sight.
  useEffect(() => {
    if (!away && !library && !home && !inStory) return
    setPanel(null)
    setAgentOpen(false)
  }, [away, library, home, inStory, setAgentOpen])
  // The row is a way out of the canvas, taken once a place or the project page is left or a picture is edited or looked
  // into; left unfolded, it would wait over the canvas for a choice already made.
  const editing = edited !== null
  useEffect(() => {
    if (!away) setUnfolded(false)
  }, [away, home])
  useEffect(() => {
    if (editing || open) setUnfolded(false)
  }, [editing, open])
  const openLogs = useStore(store, (s) => s.openLogs)
  useEffect(() => {
    if (openLogs === false) return
    // The log is the engines place's, shown for the source the error came from, with the way back to it.
    store.set({ openLogs: false })
    jump(store, { ...ENGINE_LOGS, log: openLogs })
  }, [openLogs, store])
  const closeAgent = useCallback(() => setAgentOpen(false), [setAgentOpen])
  const agentField = useRef<HTMLInputElement>(null)
  const openAgent = useStore(store, (s) => s.openAgent)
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
    agentField.current?.focus()
    store.set({ openAgent: false })
  }, [openAgent, openLine, store])
  // What this page's running turn does; undefined while none runs.
  const agentStatus = useStore(store, (s) => s.agent?.running.find((t) => t.client === client)?.status)
  const agentRunning = agentStatus !== undefined
  // The line says what the turn does while it is open; closed, the rail's item does.
  const agentUnseen = agentRunning && !agentOpen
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
  const present = useStore(store, (s) => s.clients)
  // How each of the app's commands in the row shows.
  const app: Partial<Record<AppCommand, Omit<RowItem, 'key'>>> = {
    library: {
      label: `${library ? '回到当前项目' : '所有项目'} ${keyOf('library')}`,
      icon: <icon.Folder />,
      onClick: () => {
        setPanel(null)
        store.set({ library: !library })
      },
      on: library,
    },
    openElsewhere: {
      label: '打开其他位置的项目…',
      icon: <icon.FolderOpen />,
      onClick: () => void act.openProject().catch(act.failed),
    },
    importProject: {
      label: '导入项目…',
      icon: <icon.Import />,
      onClick: () => void act.projects.importPicked().catch(act.failed),
    },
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
      label: agentUnseen ? `Agent 正在做：${agentStatus}` : `交给 Agent ${keyOf('agent')}`,
      icon: <icon.Spark />,
      onClick: openLine,
      on: agentOpen,
      busy: agentUnseen,
    },
    onlyLiked: {
      label: `${onlyLiked ? '显示全部图片' : '只看喜欢的图片'} ${keyOf('onlyLiked')}`,
      icon: <icon.Heart filled={onlyLiked} />,
      onClick: () => store.set({ onlyLiked: !onlyLiked }),
      on: onlyLiked,
    },
    queue: {
      label:
        unsettled || settled
          ? `队列：${[unsettled && `${unsettled} 项待确认`, settled && `${settled} 项有结果`].filter(Boolean).join('，')}`
          : active
            ? `队列：${queueText(running, active - running - paused, paused)}`
            : failed
              ? `队列：${failed} 项失败`
              : '队列',
      icon: <icon.Queue />,
      onClick: () => toggle('queue'),
      on: panel === 'queue',
      ...(unsettled
        ? { mark: String(unsettled), warn: true }
        : settled
          ? { mark: String(settled) }
          : active
            ? { mark: String(active) }
            : failed
              ? { mark: '!' }
              : {}),
    },
    importRecipes: {
      label: '导入参数…',
      icon: <icon.Import />,
      onClick: () => {
        const middle = toWorld(view.camera, { x: view.viewport.w / 2, y: view.viewport.h / 2 })
        void act.importRecipeFile(store, middle).catch(act.failed)
      },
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
    presence: {
      label: presenceLabel(present),
      icon: <icon.People />,
      mark: String(present.length),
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
      return [{ key: id, label: command.data.title, icon: <icon.Plugin />, onClick: () => act.runPluginCommand(id) }]
    const item = app[id as AppCommand]
    return item ? [{ key: id, ...item }] : []
  })
  // A panel whose item left the row, such as the project's queue once the library shows, would frame its pictures in
  // a camera that is no longer the project's.
  const offered = panel === 'more' || row.some((item) => item.key === panel)
  useEffect(() => {
    if (!offered) setPanel(null)
  }, [offered])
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
  // Tidying moves the canvas's cards, which a picture edited on its own or in focus hides.
  const tidies = mayEdit && !library && !edited && !open
  // With nothing in it, as while a picture is edited, the rail has no ⋯.
  const hasMore = more.length > 0 || tidies
  const lib = homes('project')[0]
  const back = lib?.onClick ? { label: lib.label, onClick: lib.onClick } : null
  const goHome =
    mayOwn && !inLibrary
      ? () => {
          setPanel(null)
          store.set({ home: true, library: false, workspace: 'canvas', storyAt: null })
        }
      : null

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
      {item.mark && <span className={item.bad ? 'mark bad' : item.warn ? 'mark warn' : 'mark'}>{item.mark}</span>}
      {item.busy && <span className="mark busy" />}
    </button>
  )

  const panels = (
    <>
      {panel === 'queue' && <QueuePanel store={store} close={close} corner={corner} />}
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
  const prompt = (
    <PromptLine
      store={store}
      open={agentOpen}
      close={closeAgent}
      field={agentField}
      covered={carded || panel !== null || away || library || home || inStory}
    />
  )
  // The rail's groups, each with the line that ends it while it has something; a page that may not edit has fewer.
  const railGroups = [
    // Above the projects nothing is selected or added, and a drag always moves the sky: the tools give way to the ways to
    // bring a project in. A picture looked into or edited on its own takes no new node either.
    library
      ? homes('tools').map((item, i) => rowButton(item, i, true))
      : [
          mayEdit && !open && !edited && (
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
    // While a picture is edited the rail's middle holds the edit tools, as an image editor's tool bar does.
    edited
      ? [<EditTools key="edit" store={store} edited={edited} />]
      : homes('find').map((item, i) =>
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
      <div ref={setCorner} className={workspace === 'edit' && !away && !home ? 'corner film-corner' : 'corner'}>
        <button
          className={`star${unfolded ? ' unfolded' : ''}${failed ? ' bad' : active > paused || agentRunning ? ' busy' : ''}${updates.state === 'ready' || asking || repair || serverTrouble || waiting ? ' marked' : ''}`}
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
        {/* They are the top right's, and the star's while a place hides the canvas's clusters. */}
        {away && <BillingPills store={store} />}
        {away && <ServerStatus store={store} />}
        <div className={`unfold${unfolded ? ' shown' : ''}`} aria-hidden={!unfolded}>
          {homes('places').map((item, i) => rowButton(item, i))}
        </div>
        {/*
          It stays through clicks elsewhere, unlike a panel: what the project lacks is read while it is set right. It is
          about the canvas, so a picture looked into, edited, compared or reviewed hides it until the canvas is back.
        */}
        {!carded && !panel && !away && !library && !home && !inStory && !open && !edited && !covered && !quiet && imported && (
          <ImportNotice store={store} view={view} report={imported} close={closeImported} />
        )}
      </div>
      {!away && !home && !inStory && (
        <>
          {!covered && (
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
          {/* While a picture is edited, its edit view holds the way back here (EditLayer.tsx). */}
          {covered ? null : open ? (
            <FocusBack onClick={() => view.closeDepth()} />
          ) : (
            !edited && <ProjectCluster store={store} back={back} onHome={goHome} />
          )}
          {!covered && !open && !edited && !inLibrary && (
            <WorkspaceTabs store={store} floating active="canvas" onSelect={(next) => store.set({ workspace: next, storyAt: null })} />
          )}
          <PeopleCluster store={store} people={homes('people')[0]?.label ?? null} />
        </>
      )}
      {!home && !inStory && <div className="agent-dock">{prompt}</div>}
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
const PLACE_ITEMS: ReadonlySet<string> = new Set<AppCommand>(['models', 'engines', 'plugins', 'settings', 'members', 'servers'])

/** `corner`: the ✦ row, which the queue keeps clear of as it grows. */
function QueuePanel({ store, close, corner }: { store: Store; close: () => void; corner: Element | null }) {
  const runs = useStore(store, (s) => s.runs)
  const requests = useStore(store, (s) => s.openRequests)
  const doc = useStore(store, (s) => s.doc)
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  // A run that ended on a request listed here is told by that request's row.
  const told = new Set(requests.map((r) => r.id))
  const list = [...runs.values()].filter((r) => doc.nodes[r.node] && !(r.state === 'failed' && told.has(r.request ?? '')))
  const spent = useProjectSpent(store)
  const backend = useStore(store, (s) => s.backend)
  // The canvas selects the picture once the camera is there.
  const show = (id: string) => store.set({ showNode: id })
  const going = list.filter((r) => r.state !== 'failed')
  const server = useStore(store, (s) => s.server)
  const principal = useStore(store, (s) => s.principal)
  const paused = going.filter((r) => mayContinue({ doc, server, principal }, r))
  // Rows that tell what became of a run the app was closed on, each cleared by its ×, all of them at once here.
  const interrupted = list.filter((r) => r.state === 'failed' && r.interrupted)
  const { rows, held, hold } = useSteadyRows(list, (id) => readImage(doc.nodes[id])?.name)
  // A queue that empties while it shows has nothing left to show, so it closes, once the pointer has left its rows,
  // where a click would otherwise land on the canvas behind; one opened empty says it is.
  const hasRows = list.length > 0 || requests.length > 0
  const had = useRef(hasRows)
  useEffect(() => {
    if (hasRows) had.current = true
    else if (had.current && !held) close()
  }, [hasRows, held, close])
  return (
    // Its top stays where it opened: grown or shrunk from the foot it opens level with, the head would move under the
    // pointer as rows come, go or gain a meter.
    <Flyout close={close} size="wide" pinned={corner}>
      <div className="queue-head">
        <h3>队列</h3>
        {mayRun && (
          <span className="queue-actions">
            {paused.length > 0 && (
              <button className="link" onClick={() => void api.continueRuns(paused.map((r) => r.node)).catch(act.failed)}>
                继续全部
              </button>
            )}
            {interrupted.length > 1 && (
              <button className="link" onClick={() => void act.cancelRuns(interrupted)}>
                清除已中断
              </button>
            )}
            {(going.length > 1 || paused.length > 0) && (
              <button className="link" onClick={() => void act.cancelRuns(going)}>
                全部取消
              </button>
            )}
          </span>
        )}
      </div>
      {rows.length === 0 && requests.length === 0 && <p className="quiet">队列为空</p>}
      <div className="queue-rows" {...hold}>
        {rows.map(({ run: r, ended, name }) =>
          ended ? (
            <EndedRow key={r.node} id={r.node} name={name} gone={!doc.nodes[r.node]} show={show} />
          ) : (
            <QueueRow key={r.node} store={store} run={r} mayRun={mayRun} mayContinue={paused.some((h) => h.node === r.node)} show={show} />
          ),
        )}
        {requests.map((request) => (
          <RequestRow key={request.id} store={store} request={request} mayRun={mayRun} show={show} />
        ))}
      </div>
      {list.length > 0 && (
        <p className="library-facts spent">
          <Stat label="进行中合计" mono>
            {comingText(list, doc.nodes, backend)}
          </Stat>
          <Stat label="本项目已花费" mono>
            {spent.length > 0 ? spent.map(money).join(' + ') : '未花费'}
          </Stat>
        </p>
      )}
    </Flyout>
  )
}

const requestTime = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/** What is known of `request`: its state, and what that means for its money; `picture` is the name of its card, if there. */
function requestText(
  { status, platform, title, unfetched, missing }: OpenRequest,
  picture: string | undefined,
): { state: string; tone: Tone; text: string } {
  const at = platform ? `「${platform}」` : '平台'
  switch (status) {
    case 'unknown':
      if (missing) return { state: '找不到任务', tone: 'warn', text: `${at}已找不到这个任务，可能已经计费` }
      return { state: '状态未知', tone: 'warn', text: `不确定${at}是否收到了这次请求，可能会计费` }
    case 'lost':
      if (unfetched) return { state: '结果未保存', tone: 'warn', text: '任务已完成并计费，结果还没有保存到项目' }
      return { state: '连接中断', tone: 'warn', text: `与${at}的连接中断，任务可能已经完成并计费` }
    case 'cancelling':
      return { state: '正在取消', tone: 'warn', text: `正在等待${at}确认取消` }
    case 'stopped':
      return { state: '取消未确认', tone: 'warn', text: `已停止等待，${at}上的任务可能仍会计费` }
    case 'made':
      return { state: '已完成', tone: 'info', text: `任务已完成并计费，再次运行「${title}」时直接使用结果` }
    case 'completed':
      return {
        state: '已完成',
        tone: 'info',
        text: picture === undefined ? '任务已完成并计费，结果在已删除的卡片上' : `任务已完成并计费，结果已保存到「${picture}」`,
      }
    case 'expired':
      return { state: '结果已过期', tone: 'warn', text: '任务已完成并计费，但结果已无法取回' }
    case 'failed':
      return { state: '任务失败', tone: 'neutral', text: `${at}上的任务失败，没有生成结果` }
  }
}

/**
 * A request that cost money, or may, and whose run is over: what is known of it, and the one way on. A job its platform
 * has is waited for again, at no cost; else the platform is asked about it, where it can be, or its own page of jobs
 * opens. Taking it off the list only forgets it: nothing is cancelled at the platform.
 */
function RequestRow({ store, request: r, mayRun, show }: { store: Store; request: OpenRequest; mayRun: boolean; show(id: string): void }) {
  const picture = readImage(useStore(store, (s) => (r.node === undefined ? undefined : s.doc.nodes[r.node])))
  const name = picture ? picture.name || UNNAMED : undefined
  // Its run, while its picture is as that was, says why it ended, and can be made anew.
  const run = useStore(store, (s) => (r.node === undefined ? undefined : s.runs.get(r.node)))
  const ended = run?.state === 'failed' && run.request === r.id ? run : undefined
  const [asked, setAsked] = useState<JobStatus | 'asking' | null>(null)
  const { state, tone, text } = requestText(r, name)
  const ask = async () => {
    setAsked('asking')
    setAsked(
      await api.checkRequest(r.id).catch((error: unknown) => {
        act.failed(error)
        return null
      }),
    )
  }
  const open = !SETTLED.has(r.status) && r.status !== 'cancelling'
  return (
    <div className="run">
      {name !== undefined && r.node !== undefined ? (
        <button className="link" onClick={() => show(r.node ?? '')}>
          {name}
        </button>
      ) : (
        <span className="run-gone">{r.node === undefined ? r.title : '已删除的图片'}</span>
      )}
      <span className="run-state">
        <Status tone={tone}>{state}</Status>
        {r.node !== undefined && <Chip tip={`任务：${r.title}`}>{r.title}</Chip>}
        {r.platform && <Chip tip={`平台：${r.platform}`}>{r.platform}</Chip>}
        {r.by !== undefined && <Chip tip={`${r.by} 已不在这个项目中`}>由 {r.by} 提交</Chip>}
        <Chip tip={`时间：${requestTime.format(r.at)}`}>{requestTime.format(r.at)}</Chip>
        {open && !r.unfetched && <Chip tone="warn">{r.cost ? `约 ${money(r.cost)}` : '价格未知'}</Chip>}
      </span>
      {mayRun && (
        <span className="run-actions">
          {r.unsaved && (
            <button className="link" onClick={() => void api.saveRequests().catch(act.failed)}>
              重新保存
            </button>
          )}
          {r.reconnects ? (
            <WaitAgain lost={r} look="link" />
          ) : r.checkable && r.away ? (
            <Unavailable look="link" reason="off" why={awayTip(r)}>
              查询平台
            </Unavailable>
          ) : r.checkable ? (
            <button className="link" disabled={asked === 'asking'} onClick={() => void ask()}>
              查询平台
            </button>
          ) : (
            open &&
            r.page && (
              <a className="link" href={r.page} target="_blank" rel="noreferrer">
                打开平台
              </a>
            )
          )}
          {r.status === 'unknown' && ended && (
            <button
              className="link"
              data-tip={ORDERS_AGAIN}
              onClick={() => void (ended.kind === 'steps' ? act.runSteps(store, ended.node) : act.runAnew(store, ended.node))}
            >
              重新生成
            </button>
          )}
          {r.status === 'completed' && name !== undefined && (
            <button className="link" onClick={() => show(r.node ?? '')}>
              查看
            </button>
          )}
          {r.status !== 'cancelling' && (
            <button
              className="link"
              {...(open && { 'data-tip': '不会取消平台上的任务' })}
              onClick={() => void api.dismissRequest(r.id).catch(act.failed)}
            >
              移出列表
            </button>
          )}
        </span>
      )}
      <span className="run-request-text">
        {[
          ended?.message ?? text,
          r.unsaved && '这条记录还没有保存，重新保存后再关闭项目',
          asked === 'asking' && '正在查询平台',
          asked === 'running' && r.checkable && '刚刚查询，平台仍在运行这个任务',
          asked === 'completed' && r.homeless && '任务已完成并计费，撤销删除后可以取回结果',
          asked === 'unknown' && r.checkable && '刚刚查询，平台没有给出任务状态',
        ]
          .filter(Boolean)
          .join('。')}
      </span>
    </div>
  )
}

/** What a queue row calls a picture with no name, as the canvas's other lists do. */
const UNNAMED = '未命名'

/**
 * One run in the queue: its picture, what it does, as its card says it (`phaseOf`), how many pictures it makes, what it
 * costs, where it runs and its place in that place's queue, and the action that ends it. A failure says it as the card
 * does, naming the edit step it stopped on (`useFailure`); one on a step that still cannot run offers 编辑 on that step
 * in place of 重试, which would stop on it again. With a job of its picture lost, 重新连接 waits for that. One on Google
 * Colab offers none, as it was not of the card's recipe.
 */
function QueueRow({
  store,
  run: r,
  mayRun,
  mayContinue,
  show,
}: {
  store: Store
  run: RunState
  mayRun: boolean
  /** It was held after a restart, and this page may let it go. */
  mayContinue: boolean
  show(id: string): void
}) {
  const p = readImage(useStore(store, (s) => s.doc.nodes[r.node]))
  const step = useRunStep(store, r.node, r)
  const failure = useFailure(store, r.node, r)
  const queue = useQueuePlace(store, r.node)
  const place = laneName(
    r,
    useStore(store, (s) => s.backend),
    useStore(store, (s) => s.machines?.machines),
    useStore(store, (s) => s.server !== undefined),
  )
  const count = madeCount(r, p?.recipe?.count ?? 1)
  const text =
    r.state === 'failed'
      ? (failure?.line ?? r.message)
      : r.state === 'running' && !waiting(r)
        ? (r.waits?.why ?? `${phaseOf(r, step)} ${Math.round(r.progress * 100)}%`)
        : isPaused(r)
          ? '已暂停'
          : '排队中'
  const stopped = r.state === 'failed' && r.kind === 'steps' ? failure?.step : undefined
  const lost = useStore(store, (s) => (r.state === 'failed' && !onColab(r) ? lostJob(s, r.node, r.kind) : undefined))
  const retry = r.state === 'failed' && !lost && !onColab(r) && !(stopped !== undefined && (failure?.stuck || failure?.checking))
  // A run the app was closed on did not fail: no failure's colour or badge, and making it again is no retry.
  const bad = r.state === 'failed' && !r.interrupted
  return (
    <div className="run">
      <button className="link" onClick={() => show(r.node)}>
        {p?.name || UNNAMED}
      </button>
      <span className={bad ? 'run-state bad' : 'run-state quiet'}>
        {count !== undefined && <Chip tip={`数量 ${count}`}>×{count}</Chip>}
        {bad && <Status tone="danger">失败</Status>}
        {text}
        <OrderedBy store={store} run={r} />
        {r.state === 'queued' && queue && <Chip tip={`排队位置：${queue.position}`}>第 {queue.position} 位</Chip>}
        {place && <Chip tip={`运行于：${place}`}>{place}</Chip>}
        {r.state !== 'failed' && r.cost && <Chip tone="warn">约 {money(r.cost)}</Chip>}
      </span>
      {/* Its action ends the row's first line, as every row's does, and the meter takes a line of its own under it. */}
      {mayRun && (
        <span className="run-actions">
          {stopped !== undefined && (
            <icon.IconButton label="编辑" small onClick={() => store.set({ editNode: { node: r.node, step: stopped } })}>
              <icon.Pencil />
            </icon.IconButton>
          )}
          {lost && <WaitAgain lost={lost} look="link" />}
          {retry && (
            <icon.IconButton
              label={!(r.state === 'failed' && (bad || r.partial)) ? '重新生成' : r.retry ? offerWords(r.retry) : againLabel(r)}
              small
              onClick={() =>
                void (r.kind === 'steps' ? act.runSteps(store, r.node, r.retry && r.step?.id, r.retry) : act.run(store, [r.node]))
              }
            >
              <icon.Again />
            </icon.IconButton>
          )}
          {mayContinue && (
            <icon.IconButton label="继续" small onClick={() => void api.continueRuns([r.node]).catch(act.failed)}>
              <icon.Play playing={false} />
            </icon.IconButton>
          )}
          {/* Cancelling a failed run forgets its failure, which takes it off the queue and its mark off the rail. */}
          <icon.IconButton label={r.state === 'failed' ? '移除' : '取消'} small onClick={() => void api.cancel(r.node).catch(act.failed)}>
            {r.state === 'failed' ? <icon.Close size={16} /> : <icon.Stop />}
          </icon.IconButton>
        </span>
      )}
      {r.state === 'failed' && r.said && <Said text={r.said} />}
      {r.state === 'running' && !waiting(r) ? <Meter value={r.progress} progress /> : <span className="run-room" aria-hidden="true" />}
    </div>
  )
}

/**
 * The queue's rows, or while the pointer is over them (`hold`), the rows as they stood when it came, in that order: a
 * run that starts, fails or ends meanwhile keeps its row's place, an ended one as `ended`, with the name its picture had
 * (`nameOf` then), as one whose picture was deleted has none now, and new ones join at the end, so the row under the
 * pointer stays the one it was aimed at. Every row is as tall, its meter's line kept while it has none (QueueRow), so
 * one that starts grows by nothing. `held` while the pointer is there.
 */
function useSteadyRows(list: readonly RunState[], nameOf: (id: string) => string | undefined) {
  const [held, setHeld] = useState<readonly string[] | null>(null)
  // Each run as last seen, with its picture's name then: only those of the rows that show or are held.
  const last = useRef(new Map<string, { run: RunState; name: string | undefined }>())
  for (const r of list) last.current.set(r.node, { run: r, name: nameOf(r.node) })
  const joined = held && list.filter((r) => !held.includes(r.node))
  if (held && joined?.length) setHeld([...held, ...joined.map((r) => r.node)])
  const kept = new Set([...(held ?? []), ...list.map((r) => r.node)])
  for (const node of last.current.keys()) if (!kept.has(node)) last.current.delete(node)
  const now = new Map(list.map((r) => [r.node, r]))
  const rows = held
    ? held.flatMap((node) => {
        const seen = last.current.get(node)
        const run = now.get(node) ?? seen?.run
        return run ? [{ run, ended: !now.has(node), name: seen?.name }] : []
      })
    : list.map((run) => ({ run, ended: false, name: nameOf(run.node) }))
  const hold = useHover((on) => setHeld(on ? list.map((r) => r.node) : null))
  return { rows, held: held !== null, hold }
}

/**
 * A run that ended while the pointer was over the queue, in its row's place until the pointer leaves: its picture, by
 * the name `name` it had, and 已结束, with nothing to click where its actions were. The name shows the picture while it
 * is there, and once it is `gone`, as deleted, is only words.
 */
function EndedRow({ id, name, gone, show }: { id: string; name: string | undefined; gone: boolean; show(id: string): void }) {
  return (
    <div className="run">
      {gone ? (
        <span className="run-gone">{name || UNNAMED}</span>
      ) : (
        <button className="link" onClick={() => show(id)}>
          {name || UNNAMED}
        </button>
      )}
      <span className="run-state quiet">已结束</span>
      <span className="run-actions" />
      <span className="run-room" aria-hidden="true" />
    </div>
  )
}

/**
 * What a toast must not hide, along the bottom's middle where toasts show: the card selected, which a toast about it,
 * such as how to drag it out, is read beside; the Agent's receipt; the focus view's groups; and the bars of comparing
 * and reviewing.
 */
const UNDER_TOASTS = '.node.selected, .draft-card, .flyout.receipt, .focus-groups, .focus-hint, .compare-foot, .review-foot'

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
        <p key={t.id} onPointerEnter={() => hold(t.id, true)} onPointerLeave={() => hold(t.id, false)}>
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
