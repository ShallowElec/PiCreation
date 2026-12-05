/**
 * Everything that is not the canvas folds into one star in the bottom-left corner. A click unfolds a row of icons out
 * of it, and only another click on the star folds them back: every project (the library), undo and redo, back and
 * forward through the camera's history while they can go somewhere, the view (zoom, fits, groups, saved views), the
 * search, the agent, the queue, the places beside the canvas (the model library, whose icon counts the downloads,
 * engines and platforms, plugins, settings, and 成员 for a server's owner; places/Stage.tsx), the model sites, the
 * log, who else has the project open while anyone does, and what plugins place in menu `star.row`; most open a small
 * panel above the row, and the agent's
 * line (agent/PromptLine.tsx) takes the row's place. In a place the star leads back to the canvas, and so does any item
 * that acts on the canvas, before it acts. The row is that menu's entries in the
 * contributions index, the app's first (APP_MENUS), less what the page's token may not do. What must never be missed
 * stays visible folded: the way back out of depth, a pill beside the star for each remote machine being paid for by
 * the time (BillingPill.tsx), and a mark on the star while pictures are being made or have
 * failed, while a question waits for an answer in its card (ask/AskCard.tsx), or while a provider plugin an agent wrote
 * needs repair. The first page of a project just
 * imported shows above the row what it lacks (ImportNotice.tsx).
 *
 * On the 2D canvas (the `canvas2d` preference) the row's entries spread into clusters around the canvas, each by its
 * home (homes.ts), and the star keeps only the places. A rail at the left holds the tools (添加, 选择, 平移), the search,
 * the agent, liked only and the queue, undo and redo, and ⋯ for the rest, plugins' entries with it, opening its panels
 * beside it; the project is at the top left and the people and the money at the top right (TopClusters.tsx); the view
 * is the zoom pill's under the minimap (ViewMenu.tsx); the log is a part of 引擎与平台, whose icon counts its new
 * lines; and the agent's line grows along the bottom's middle.
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react'
import type { AppCommand } from '@picreation/kernel/shared/appContributions'
import { contributionId } from '@picreation/kernel/shared/appContributions'
import { anyCanRun, money, projectCost, readImage, sumCosts } from '@picreation/kernel/shared/image'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { api, client } from '../bridge'
import * as act from '../actions'
import { PromptLine } from '../agent/PromptLine'
import { visibleAsks } from '../ask/asks'
import { AskCard } from '../ask/AskCard'
import { fit, toWorld } from '../canvas/camera'
import { taskBlocker } from '../canvas/EditLayer'
import { chooseMaskMode, MODES, useMaskTool } from '../canvas/MaskTool'
import { nodeRect } from '../canvas/geometry'
import { Mount } from '../canvas/Mount'
import { useNavigation, type Navigation } from '../canvas/navigation'
import { useView, type View } from '../canvas/view'
import { CANVAS, PLACE_NAMES, placeAt, reopen, type Away } from '../places/places'
import { backToLocal, servers, shell } from '../shell'
import * as icon from '../icons'
import { costText, MOD } from '../labels'
import { useKeyOf, useMenu } from '../registry'
import { holds, useStore, type Store } from '../store'
import { dismiss, keep, useToasts } from '../toast'
import { Stat } from '../ui/labels'
import { Meter } from '../ui/meters'
import { BillingPills } from './BillingPill'
import { ServerStatus } from './ServerStatus'
import { DeliveryHost, openDelivery } from './ExportCard'
import { Flyout } from './Flyout'
import { homeOf, type Home } from './homes'
import { ImportNotice } from './ImportNotice'
import { LogPanel } from './LogPanel'
import { SearchPanel } from './SearchPanel'
import { useServerTrouble } from './servers/Servers'
import { ENGINE_LOGS } from './settings/Engine'
import { SettingsText } from './settings/sections'
import { SitesFlyout } from './SitesFlyout'
import { PeopleCluster, presenceLabel, ProjectCluster } from './TopClusters'
import { Item, ViewMenu, Zoomed } from './ViewMenu'

/** The panels, each by the command of the row item that opens it. */
type Panel = 'queue' | 'zoomMenu' | 'search' | 'logs' | 'sites' | 'more'

/** The 2D canvas's tools, as the rail shows them. */
const TOOLS = [
  { tool: 'select', label: '选择', command: 'selectTool', Icon: icon.Pointer },
  { tool: 'pan', label: '平移', command: 'panTool', Icon: icon.Hand },
] as const

interface RowItem {
  key: string
  label: string
  icon: ReactNode
  /** None for an item that only tells something, in its label. */
  onClick?(e: MouseEvent<HTMLButtonElement>): void
  on?: boolean
  disabled?: boolean
  mark?: string
  /** The mark says something failed. */
  bad?: boolean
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
  const [agentOpen, setAgentOpen] = useState(false)
  const [imported, setImported] = useState(act.importedReport)
  const runs = useStore(store, (s) => s.runs)
  const onlyLiked = useStore(store, (s) => s.onlyLiked)
  const library = useStore(store, (s) => s.library)
  const history = useStore(store, (s) => s.history)
  const open = useView(view, (v) => v.open !== null)
  const doc = useStore(store, (s) => s.doc)
  const canBack = useNavigation(navigation, (n) => n.canBack)
  const canForward = useNavigation(navigation, (n) => n.canForward)
  const keyOf = useKeyOf(store)
  const canvas2d = useStore(store, (s) => s.preferences.canvas2d)
  const tool = useStore(store, (s) => s.tool)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const masking = useStore(store, (s) => s.focus.mask)
  const maskMode = useMaskTool().mode
  const cannotSelect = useStore(store, (s) => taskBlocker('segment', s.backend))
  // Runs of pictures that are gone are not shown anywhere, so they are not counted either.
  const shown = [...runs.values()].filter((r) => doc.nodes[r.node])
  const active = shown.filter((r) => r.state !== 'failed').length
  const failed = shown.filter((r) => r.state === 'failed').length
  const asking = useStore(store, (s) => visibleAsks(s.asks, client).length > 0)
  const repair = useStore(store, (s) => s.plugins.plugins.some((p) => p.repair))
  const starName = canvas2d ? '地方' : '菜单'
  const serverTrouble = useServerTrouble(store)
  const onServer = useStore(store, (s) => s.server !== undefined)
  const starTip = asking
    ? `${starName}：有询问等待回答`
    : repair
      ? `${starName}：有插件需要处理`
      : serverTrouble
        ? `${starName}：没能连接到上次选的服务器`
        : starName
  const toggle = (p: Panel) => setPanel((current) => (current === p ? null : p))
  // While the backends are starting none is known to be unable to run.
  const noBackend = useStore(store, (s) => !s.backend.starting && !anyCanRun(s.backend))
  const place = useStore(store, (s) => s.place.place)
  const away = place !== 'canvas'
  const go = (section: string) => store.set({ place: placeAt(section) })
  const again = (to: Away) => store.set({ place: reopen(to, store.state.lastSection) })
  const close = () => setPanel(null)
  // A panel or the agent's line is about the canvas, which a place slides out of view.
  useEffect(() => {
    if (!away) return
    setPanel(null)
    setAgentOpen(false)
  }, [away])
  const openLogs = useStore(store, (s) => s.openLogs)
  useEffect(() => {
    if (!openLogs) return
    // On the 2D canvas the log is the engines place's.
    if (store.state.preferences.canvas2d) store.set({ place: ENGINE_LOGS })
    else setPanel('logs')
    store.set({ openLogs: false })
  }, [openLogs, store])
  const closeAgent = useCallback(() => setAgentOpen(false), [])
  const agentField = useRef<HTMLInputElement>(null)
  const openAgent = useStore(store, (s) => s.openAgent)
  const openLine = useCallback(() => {
    // The line grows where the row unfolds, so the row folds back first.
    setUnfolded(false)
    setPanel(null)
    setAgentOpen(true)
  }, [])
  useEffect(() => {
    if (!openAgent) return
    openLine()
    // Already open, the field takes the keys again; opening, it takes them once it is there.
    agentField.current?.focus()
    store.set({ openAgent: false })
  }, [openAgent, openLine, store])
  const agentRunning = useStore(store, (s) => s.agent?.running.some((t) => t.client === client) ?? false)
  const searchField = useRef<HTMLInputElement>(null)
  const openSearch = useStore(store, (s) => s.openSearch)
  useEffect(() => {
    if (!openSearch) return
    // On the 2D canvas the search is the rail's, and the row holds only the places.
    if (!store.state.preferences.canvas2d) setUnfolded(true)
    setPanel('search')
    // Already open, the field takes the keys again; opening, it takes them once it is there.
    searchField.current?.focus()
    store.set({ openSearch: false })
  }, [openSearch, store])

  const updates = useStore(store, (s) => s.updates)
  const unseenLogs = useStore(store, (s) => s.unseenLogs)
  const newLogs = canvas2d && unseenLogs > 0
  const logMark = unseenLogs > 99 ? '99+' : String(unseenLogs)
  const downloads = useStore(store, (s) => s.downloads.downloads)
  const downloading = downloads.filter((d) => d.state === 'queued' || d.state === 'running' || d.state === 'verifying').length
  const stalled = downloads.some((d) => d.state === 'failed')
  const present = useStore(store, (s) => s.clients)
  // How each of the app's commands in the row shows.
  const app: Partial<Record<AppCommand, Omit<RowItem, 'key'>>> = {
    library: {
      label: library ? '回到当前项目 ⇧P' : '所有项目 ⇧P',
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
      label: '导入项目文件',
      icon: <icon.Import />,
      onClick: () => void act.projects.importPicked().catch(act.failed),
    },
    undo: {
      label: history.undo ? `撤销「${history.undo}」 ${MOD}Z` : '没有可撤销的',
      icon: <icon.Undo />,
      onClick: () => void act.undo(),
      disabled: !history.undo,
    },
    redo: {
      label: history.redo ? `重做「${history.redo}」 ${MOD}⇧Z` : '没有可重做的',
      icon: <icon.Redo />,
      onClick: () => void act.redo(),
      disabled: !history.redo,
    },
    // Shown only while they can go somewhere, as a browser's arrows would be greyed out.
    ...(canBack && { back: { label: `后退 ${keyOf('back')}`, icon: <icon.ArrowBack />, onClick: () => navigation.back() } }),
    ...(canForward && { forward: { label: `前进 ${keyOf('forward')}`, icon: <icon.ArrowForward />, onClick: () => navigation.forward() } }),
    // The zoom joins the label in the row (Zoomed), so a zoom renders that button alone.
    zoomMenu: { label: '视图', icon: <icon.Viewfinder />, onClick: () => toggle('zoomMenu'), on: panel === 'zoomMenu' },
    search: { label: `搜索 ${keyOf('search')}`, icon: <icon.Search />, onClick: () => toggle('search'), on: panel === 'search' },
    agent: { label: `让 Agent 做（${keyOf('agent')}）`, icon: <icon.Spark />, onClick: openLine, on: agentOpen },
    onlyLiked: {
      label: onlyLiked ? '显示全部图片 ⇧L' : '只看喜欢的图片 ⇧L',
      icon: <icon.Heart filled={onlyLiked} />,
      onClick: () => store.set({ onlyLiked: !onlyLiked }),
      on: onlyLiked,
    },
    queue: {
      label: active ? `队列：${active} 张在做` : failed ? `队列：${failed} 张失败` : '队列',
      icon: <icon.Queue />,
      onClick: () => toggle('queue'),
      on: panel === 'queue',
      ...(active ? { mark: String(active) } : failed ? { mark: '!' } : {}),
    },
    importRecipes: {
      label: '导入配方',
      icon: <icon.Import />,
      onClick: () => {
        const middle = toWorld(view.camera, { x: view.viewport.w / 2, y: view.viewport.h / 2 })
        void act.importRecipeFile(store, middle).catch(act.failed)
      },
    },
    exportLiked: {
      label: '导出全部喜欢的图',
      // The export arrow, not a second heart: the heart in this row is the liked-only view.
      icon: <icon.Export />,
      onClick: (e) => openDelivery(store, 'export', 'liked', e.currentTarget),
    },
    // While anything downloads or failed to, the library opens at its downloads, which its mark counts.
    models: {
      label: `${PLACE_NAMES.models}${downloading ? `：${downloading} 项下载中${stalled ? '，有下载失败' : ''}` : stalled ? '：有下载失败' : ''}`,
      icon: <icon.Models />,
      onClick: () => (downloading || stalled ? go('downloads') : again('models')),
      on: place === 'models',
      ...(downloading ? { mark: String(downloading) } : stalled ? { mark: '!' } : {}),
      ...(stalled ? { bad: true } : {}),
    },
    // On the 2D canvas the place holds the log too, so it counts the log's new lines and opens at them.
    engines: {
      label: noBackend
        ? `${PLACE_NAMES.engines}：没有可用的引擎或平台`
        : newLogs
          ? `${PLACE_NAMES.engines}：${unseenLogs} 条新的提示或错误`
          : PLACE_NAMES.engines,
      icon: <icon.Engine />,
      onClick: () => (newLogs ? store.set({ place: ENGINE_LOGS }) : again('engines')),
      on: place === 'engines',
      ...(noBackend ? { mark: '!' } : newLogs ? { mark: logMark } : {}),
    },
    plugins: {
      label: repair ? `${PLACE_NAMES.plugins}：有插件需要处理` : PLACE_NAMES.plugins,
      icon: <icon.Plugin />,
      onClick: () => again('plugins'),
      on: place === 'plugins',
      ...(repair ? { mark: '!' } : {}),
    },
    sites: { label: '模型网站', icon: <icon.Globe />, onClick: () => toggle('sites'), on: panel === 'sites' },
    logs: {
      label: unseenLogs ? `引擎日志：${unseenLogs} 条新的提示或错误` : '引擎日志',
      icon: <icon.Log />,
      onClick: () => toggle('logs'),
      on: panel === 'logs',
      ...(unseenLogs ? { mark: logMark } : {}),
    },
    presence: {
      label: presenceLabel(present),
      icon: <icon.People />,
      mark: String(present.length),
    },
    settings: { label: PLACE_NAMES.settings, icon: <icon.Settings />, onClick: () => again('settings'), on: place === 'settings' },
    // A server's owner's alone, whose people, queue and machine are its gateway's and its worker's.
    ...(onServer && {
      members: { label: PLACE_NAMES.members, icon: <icon.People />, onClick: () => again('members'), on: place === 'members' },
    }),
    // The desktop app's alone, where a window can move between this machine and servers.
    ...((servers || backToLocal) && {
      servers: {
        label: serverTrouble ? `${PLACE_NAMES.servers}：没能连接到上次选的服务器` : PLACE_NAMES.servers,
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
      icon: <icon.Again />,
      onClick: () => void shell?.installUpdate().catch(act.failed),
      mark: '新',
    })
  }

  const homes = (home: Home) => row.filter((item) => homeOf(item.key) === home)
  const more = homes('more')
  const lib = homes('project')[0]
  const back = open
    ? { label: '回到画布 Esc', onClick: () => view.closeDepth() }
    : lib?.onClick
      ? { label: lib.label, onClick: lib.onClick }
      : null

  const rowButton = (item: RowItem, i: number, shown = unfolded) => (
    <button
      key={item.key}
      className={`icon-button${item.on ? ' on' : ''}`}
      style={{ '--i': i } as CSSProperties}
      aria-label={item.label}
      data-tip={item.label}
      aria-expanded={item.on}
      disabled={item.disabled}
      tabIndex={shown ? undefined : -1}
      onClick={(e) => {
        if (away && !PLACE_ITEMS.has(item.key)) store.set({ place: CANVAS })
        item.onClick?.(e)
      }}
    >
      {item.icon}
      {item.mark && <span className={item.bad ? 'mark bad' : 'mark'}>{item.mark}</span>}
    </button>
  )

  const panels = (
    <>
      {panel === 'queue' && <QueuePanel store={store} view={view} close={close} />}
      {panel === 'zoomMenu' && <ViewMenu store={store} view={view} navigation={navigation} close={close} />}
      {panel === 'sites' && (
        <Flyout close={close} size="wide">
          <SitesFlyout store={store} />
        </Flyout>
      )}
      {panel === 'logs' && (
        <Flyout close={close} size="log">
          <LogPanel store={store} />
        </Flyout>
      )}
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
          {mayEdit && !library && (
            <Item
              hint={keyOf('tidy')}
              onClick={() => {
                close()
                act.tidy(doc, 'canvas')
              }}
            >
              <icon.Tidy />
              整理全部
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
      covered={carded || panel !== null || imported !== null || away}
    />
  )
  // The rail's groups, each with the line that ends it while it has something; a page that may not edit has fewer.
  const railGroups = [
    [
      mayEdit && !library && (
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
    // While a mask is being drawn the rail's middle holds the ways to draw it, as an image editor's tool bar does.
    masking
      ? MODES.map((m) => {
          const off = m.mode === 'object' ? cannotSelect : undefined
          return (
            <button
              key={m.mode}
              className={`icon-button${maskMode === m.mode && !off ? ' on' : ''}`}
              aria-label={m.label}
              aria-pressed={maskMode === m.mode && !off}
              data-tip={off ?? m.tip}
              disabled={!!off}
              onClick={() => chooseMaskMode(m.mode, off)}
            >
              {m.icon}
            </button>
          )
        })
      : homes('find').map((item, i) =>
          item.key === 'search' && panel === 'search' ? (
            <SearchPanel
              key={item.key}
              store={store}
              navigation={navigation}
              close={close}
              label={item.label}
              field={searchField}
              style={{}}
            />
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
          className={`star${unfolded ? ' unfolded' : ''}${failed ? ' bad' : active || agentRunning ? ' busy' : ''}${updates.state === 'ready' || asking || repair || serverTrouble ? ' marked' : ''}`}
          aria-expanded={unfolded}
          aria-label={away ? '回到画布' : starTip}
          data-tip={away ? '回到画布 Esc' : unfolded ? undefined : starTip}
          onClick={() => {
            if (away) return store.set({ place: CANVAS })
            setUnfolded(!unfolded)
            setPanel(null)
            setAgentOpen(false)
          }}
        >
          <icon.Star size={22} />
        </button>
        {open && !away && !canvas2d && (
          <button className="icon-button" aria-label="回到画布" data-tip="回到画布 Esc" onClick={() => view.closeDepth()}>
            <icon.Back />
          </button>
        )}
        {/* On the 2D canvas they are the top right's, and the star's while a place hides the canvas's clusters. */}
        {(!canvas2d || away) && <BillingPills store={store} />}
        {(!canvas2d || away) && <ServerStatus store={store} />}
        {!canvas2d && prompt}
        <div className={`unfold${unfolded ? ' shown' : ''}`} aria-hidden={!unfolded}>
          {(canvas2d ? homes('places') : row).map((item, i) =>
            item.key === 'search' && panel === 'search' && !carded ? (
              <SearchPanel
                key={item.key}
                store={store}
                navigation={navigation}
                close={close}
                label={item.label}
                field={searchField}
                style={{ '--i': i } as CSSProperties}
              />
            ) : item.key === 'zoomMenu' ? (
              <Zoomed key={item.key} view={view}>
                {(percent) => rowButton({ ...item, label: `${item.label} ${percent}%` }, i)}
              </Zoomed>
            ) : (
              rowButton(item, i)
            ),
          )}
        </div>
        {/* A question's card takes the place above the row where the panels open. */}
        {!canvas2d && !carded && panels}
        {/* It stays through clicks elsewhere, unlike a panel: what the project lacks is read while it is set right. */}
        {!carded && !panel && !away && imported && <ImportNotice report={imported} close={() => setImported(null)} />}
      </div>
      {canvas2d && !away && (
        <>
          <nav className="rail cluster" aria-label="工具">
            {railGroups.map((group, i) => [...group, <hr key={`end${i}`} />])}
            <button
              className={`icon-button${panel === 'more' ? ' on' : ''}`}
              aria-label="更多"
              data-tip="更多"
              aria-expanded={panel === 'more'}
              onClick={() => toggle('more')}
            >
              <icon.More />
            </button>
            {panels}
          </nav>
          <ProjectCluster store={store} back={back} />
          <PeopleCluster store={store} people={homes('people')[0]?.label ?? null} />
        </>
      )}
      {canvas2d && <div className="agent-dock">{prompt}</div>}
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

function QueuePanel({ store, view, close }: { store: Store; view: View; close: () => void }) {
  const runs = useStore(store, (s) => s.runs)
  const doc = useStore(store, (s) => s.doc)
  const llm = useStore(store, (s) => s.llmSpent)
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const list = [...runs.values()].filter((r) => doc.nodes[r.node])
  const spent = sumCosts([...projectCost(doc), ...llm])
  const coming = sumCosts(list.flatMap((r) => (r.state !== 'failed' && r.cost ? [r.cost] : [])))
  const show = (id: string) => {
    const node = doc.nodes[id]
    const p = readImage(node)
    if (node && p) view.glide(fit(nodeRect(node, p), view.viewport, 200, 1.5))
  }
  return (
    <Flyout close={close} size="wide">
      <h3>队列</h3>
      {list.length === 0 && <p className="quiet">没有在跑的，也没有失败的。</p>}
      {list.map((r) => {
        const p = readImage(doc.nodes[r.node])
        const text =
          r.state === 'running'
            ? `${r.phase ?? '生成中'} ${Math.round(r.progress * 100)}%${costText(r)}`
            : r.state === 'queued'
              ? `排队中${costText(r)}`
              : `失败：${r.message}`
        return (
          <div key={r.node} className="run">
            <button className="link" onClick={() => show(r.node)}>
              {p?.name ?? '?'}
            </button>
            <span className={r.state === 'failed' ? 'bad' : 'quiet'}>{text}</span>
            {r.state === 'running' && <Meter value={r.progress} progress />}
            {mayRun &&
              (r.state === 'failed' ? (
                <button onClick={() => void act.run(store, [r.node])}>重试</button>
              ) : (
                <button onClick={() => void api.cancel(r.node)}>取消</button>
              ))}
          </div>
        )
      })}
      {(coming.length > 0 || spent.length > 0) && (
        <p className="library-facts spent">
          {coming.length > 0 && (
            <Stat label="进行中合计" mono>
              约 {coming.map(money).join(' + ')}
            </Stat>
          )}
          {spent.length > 0 && (
            <Stat label="本项目已花费" mono>
              {spent.map(money).join(' + ')}
            </Stat>
          )}
        </p>
      )}
    </Flyout>
  )
}

function Toasts({ store }: { store: Store }) {
  const toasts = useToasts()
  return (
    <div className="toasts" role="status">
      {toasts.map((t) => (
        <p key={t.id}>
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
          {t.kept && (
            <>
              <icon.CancelButton label="关闭" small onClick={() => dismiss(t.id)} />
              <code className="toast-detail">{t.detail}</code>
            </>
          )}
        </p>
      ))}
    </div>
  )
}
