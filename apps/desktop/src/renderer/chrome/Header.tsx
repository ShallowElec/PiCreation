/**
 * The bar along the top of 画布, 剧本, 分镜 and 剪辑, the same one on each and over the places beside them, so nothing in it
 * moves as the page changes. At its left ☰, which opens the sidebar (Sidebar.tsx) where that does not stand, then the
 * project: its name with what can be done with it, the episode once there are two, and undo and redo. Saving is silent;
 * only a save that failed says so, and why. In the window's middle the pages. At its right the people and the money, then
 * the queue while it holds anything, 问小派, 设定与素材 and the external agents, or while any agent is at work, what it
 * does. Over a place opened from the project page there is no project in it.
 */
import type { Presence } from '@picreation/kernel/shared/auth'
import { activeEpisode, type OpenFilm } from '@picreation/kernel/shared/film'
import { money } from '@picreation/kernel/shared/image'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { inWords } from '@picreation/kernel/shared/reason'
import type { Cost } from '@picreation/plugin-api'
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import * as act from '../actions'
import { send, tell } from '../actions/commands'
import { stepName } from '../actions/stepName'
import { api, randomId } from '../bridge'
import { MenuItem } from '../canvas/controls'
import { CollaborationButton } from '../collaboration/Collaboration'
import { lacksPicture } from '@picreation/kernel/shared/settingPictures'
import { useFilm, type FilmEditor } from '../film/project'
import { MenuButton } from '../home/MenuButton'
import * as icon from '../icons'
import { isTyping } from '../keys'
import { matchKey } from '../keymap'
import { closesOnEscape, held } from '../modal'
import { goTo, leave } from '../pages'
import { openPanel, usePanel } from '../panels'
import { useKeymap, useKeyOf, useWhenContext } from '../registry'
import { holds, PAGES, useProjectSpent, useStore, type State, type Store, type Workspace } from '../store'
import { BLOCKED, blockedTip, Chip, Stat, Status, Unavailable, type Tone } from '../ui/labels'
import { Meter } from '../ui/meters'
import { leftFiles, saveAll, useFailedSave } from '../unsaved'
import { AgentsSlot } from '../agent/AtWork'
import { Face, moodOf } from '../agent/pia'
import { turnText } from '../agent/receiptText'
import { asksPerson, runningTurn } from '../agent/conversation'
import { BillingPills } from './BillingPill'
import { openSharing } from './ExportCard'
import { PanelButton } from './PanelButton'
import { QueuePill } from './QueuePill'
import { Reveal } from './Reveal'
import { ServerStatus } from './ServerStatus'
import { SidebarButton } from './Sidebar'
import { Item, RenameField } from './ViewMenu'
import './header.css'

export function Header({ store }: { store: Store }) {
  const editor = useFilm(store)
  const page = useStore(store, (s) => s.workspace)
  const editing = useStore(store, (s) => s.edited !== null)
  const home = useStore(store, (s) => s.home)
  const away = useStore(store, (s) => s.place.place !== 'canvas')
  const people = useRef<HTMLDivElement>(null)
  const tight = useTight(people, MOST_TIGHT)
  const turnTo = (id: Workspace) => {
    if (away || id !== page) goTo(store, { workspace: id })
    // A picture's page is on 画布, which so leads back to the canvas from it.
    else if (editing) store.set({ leavePicture: true })
  }
  return (
    <header className="frame-header">
      {/* A place has its own heading. */}
      {!away && <h1 className="sr-only">{PAGES.find(([id]) => id === page)?.[1]}</h1>}
      {home ? (
        <div className="header-left">
          <span className="header-mark" />
          <ServerChip store={store} />
        </div>
      ) : (
        <ProjectSide store={store} editor={editor} tight={tight} />
      )}
      {home ? (
        <span />
      ) : (
        <nav className="header-pages" aria-label="视图">
          {PAGES.map(([id, label]) => (
            <button key={id} type="button" aria-current={!away && page === id ? 'page' : undefined} onClick={() => turnTo(id)}>
              {label}
            </button>
          ))}
        </nav>
      )}
      <PeopleSide store={store} film={editor.film} half={people} tight={tight > 0} />
    </header>
  )
}

/** Why a page that may only look at the open project cannot clean its files up. */
export const VIEW_ONLY = '不能清理这个项目的文件'

/** The person's part on a server, as its 服务器 place names it. */
export const SERVER_ROLE = { owner: '所有者', member: '成员' } as const

/** Work, machines and money are the server's in a window on one, which looks as one at home would otherwise. */
export function ServerChip({ store }: { store: Store }) {
  const server = useStore(store, (s) => s.server)
  if (!server) return null
  return (
    <span className="server-chip" data-tip={`这个窗口连着「${server.name}」，你是${SERVER_ROLE[server.role]}`}>
      <Chip icon={<icon.Machine />}>
        <span className="server-name">{server.name}</span>
        <span className="quiet-inline">{SERVER_ROLE[server.role]}</span>
      </Chip>
    </span>
  )
}

/** `tight` is how far the right half steps back (`useTight`): what is not shown there is in the project's menu. */
function ProjectSide({ store, editor, tight }: { store: Store; editor: FilmEditor; tight: number }) {
  const project = useStore(store, (s) => s.project)
  // Renaming, exporting and cleaning a project are its owner's, as on the project page; on a server, renaming one
  // another person shared is theirs alone, and cleaning it up is for whoever may change it.
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const away = useStore(store, (s) => s.place.place !== 'canvas')
  const [renaming, setRenaming] = useState(false)
  const there = usePeople(store)
  const spent = useSpend(store)
  const people = tight >= PEOPLE_AWAY && there
  const spend = tight >= SPEND_AWAY && spent
  const half = useRef<HTMLDivElement>(null)
  const steps = useTight(half, HISTORY_AWAY)
  const { episodes } = editor.film
  const episodesAway = steps >= EPISODES_AWAY && episodes.length > 1
  const open = activeEpisode(editor.film)
  const listed = { dir: project.dir, name: project.name, open: true }
  const rename = (name: string) => {
    setRenaming(false)
    if (name && name !== project.name) void act.projects.rename(store, listed, name).catch(act.failed)
  }
  const newEpisode = (close: () => void) => (
    <NewEpisode
      count={episodes.length}
      make={(name) => {
        close()
        leave(store, () => void editor.open(randomId(), name))
      }}
    />
  )
  const episodeRows = (close: () => void) =>
    episodes.map(({ id, name }) => (
      <MenuItem
        key={id}
        picked={id === open.id}
        onPick={() => {
          close()
          if (id !== open.id) leave(store, () => void editor.open(id))
        }}
      >
        {name}
      </MenuItem>
    ))
  return (
    <div className="header-left" ref={half}>
      {/* In a place the sidebar stands under it. */}
      {away ? <span className="header-mark" /> : <SidebarButton store={store} />}
      {renaming ? (
        <RenameField name={project.name} label="项目名称" done={rename} />
      ) : mayOwn || mayEdit || people || spend || episodesAway ? (
        <MenuButton
          look="home-nav-btn header-project"
          label={project.name}
          menuClass="flyout home-card-menu"
          align="left"
          menu={(close, button) => (
            <>
              {(people || spend) && (
                <div className="home-menu-facts">
                  {people}
                  {spend}
                </div>
              )}
              {mayEdit && steps === HISTORY_AWAY && <HistoryRows store={store} close={close} />}
              {episodesAway && <div className="home-menu-rows">{episodeRows(close)}</div>}
              <ProjectMenu store={store} close={close} button={button} rename={() => setRenaming(true)}>
                {mayEdit && newEpisode(close)}
              </ProjectMenu>
            </>
          )}
        >
          <span>{project.name}</span>
          <icon.ChevronDown />
        </MenuButton>
      ) : (
        <span className="header-project" data-tip={project.name}>
          <span>{project.name}</span>
        </span>
      )}
      {episodes.length > 1 && (
        <MenuButton
          look="home-nav-btn header-episode"
          menuClass="flyout home-card-menu"
          align="left"
          menu={(close) => (
            <div className="home-menu-rows">
              {episodeRows(close)}
              {mayEdit && newEpisode(close)}
            </div>
          )}
        >
          <span>{open.name}</span>
          <icon.ChevronDown />
        </MenuButton>
      )}
      <History store={store} />
      <ServerChip store={store} />
      {/* A page that may only look says so where the project is named, as nothing on the pages changes for it. */}
      {!mayEdit && (
        <span className="view-only" data-tip={blockedTip('viewer', '不能修改或生成')}>
          <Chip icon={<icon.Eye />}>{BLOCKED.viewer}</Chip>
        </span>
      )}
      <FailedSave store={store} editor={editor} />
    </div>
  )
}

/** What can be done with the open project; `children` are what can be made in it. */
function ProjectMenu({
  store,
  close,
  button,
  rename,
  children,
}: {
  store: Store
  close(): void
  button: HTMLElement | null
  rename(): void
  children: ReactNode
}) {
  const project = useStore(store, (s) => s.project)
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const onServer = useStore(store, (s) => s.server !== undefined)
  const theirs = project.owner && `由 ${project.owner} 共享`
  const pick = (go: () => void) => () => {
    close()
    go()
  }
  const owners = (label: string, go: () => void) =>
    theirs ? (
      <Unavailable look="item" reason="owner" why={theirs}>
        {label}
      </Unavailable>
    ) : (
      <Item onClick={pick(go)}>{label}</Item>
    )
  if (!mayOwn) return <div className="home-menu-rows">{children}</div>
  return (
    <div className="home-menu-rows">
      {owners('重命名', rename)}
      {children}
      {/* Sharing the open project with the server's people, which only its owner does. */}
      {onServer && owners('共享给成员', () => openSharing(button))}
      <Item onClick={pick(() => void act.projects.export({ dir: project.dir, name: project.name, open: true }).catch(act.failed))}>
        导出项目
      </Item>
      {/* The count of what it moves away is the project page's; its toast says what went and offers 撤销. */}
      {mayEdit ? (
        <Item onClick={pick(() => void act.projects.clean(() => undefined).catch(act.failed))}>清理未使用的文件</Item>
      ) : (
        <Unavailable look="item" reason="viewer" why={VIEW_ONLY}>
          清理未使用的文件
        </Unavailable>
      )}
      <Reveal path={project.dir} link="item" />
    </div>
  )
}

/** The row that makes an episode: a press asks for its name in place, with the next number already there. */
function NewEpisode({ count, make }: { count: number; make(name: string): void }) {
  const [name, setName] = useState<string>()
  if (name === undefined) return <Item onClick={() => setName(`第 ${count + 1} 集`)}>新建剧集</Item>
  return (
    <form
      className="new-episode"
      onSubmit={(e) => {
        e.preventDefault()
        if (name.trim()) make(name.trim())
      }}
    >
      <input
        aria-label="剧集名称"
        maxLength={128}
        value={name}
        autoFocus
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setName(e.target.value)}
      />
      <button type="submit" disabled={!name.trim()}>
        创建
      </button>
    </form>
  )
}

/** What undo and redo would take, neither while a comparison or 浏览结果 covers the canvas, whose keys rest then too. */
function useHistory(store: Store): State['history'] {
  const history = useStore(store, (s) => s.history)
  const covered = useStore(store, (s) => s.workspace === 'canvas' && (s.focus.comparing || s.focus.review))
  return covered ? {} : history
}

/** Undo and redo of what the project took last, by their keys too but on the canvas, which has keys of its own. */
function History({ store }: { store: Store }) {
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const { undo, redo } = useHistory(store)
  const keyOf = useKeyOf(store)
  const keymap = useKeymap(store)
  const context = useWhenContext(store)
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const { place, workspace, exportDialog } = store.state
      if (e.defaultPrevented || workspace === 'canvas' || place.place !== 'canvas' || exportDialog || held() || isTyping(e.target)) return
      const binding = matchKey(e, context, keymap)
      if (binding?.plugin !== APP) return
      if (binding.command === 'undo') void act.undo(store)
      else if (binding.command === 'redo') void act.redo(store)
      else if (binding.command === 'library') goTo(store, { home: true })
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })
  if (!mayEdit) return null
  return (
    <span className="header-history">
      <button
        type="button"
        className="home-nav-btn"
        aria-label="撤销"
        data-tip={undo ? `撤销${stepName(undo)} ${keyOf('undo')}` : '撤销'}
        disabled={!undo}
        onClick={() => void act.undo(store)}
      >
        <icon.Undo />
      </button>
      <button
        type="button"
        className="home-nav-btn"
        aria-label="重做"
        data-tip={redo ? `重做${stepName(redo)} ${keyOf('redo')}` : '重做'}
        disabled={!redo}
        onClick={() => void act.redo(store)}
      >
        <icon.Redo />
      </button>
    </span>
  )
}

function HistoryRows({ store, close }: { store: Store; close(): void }) {
  const { undo, redo } = useHistory(store)
  const pick = (go: () => Promise<unknown>) => () => {
    close()
    void go()
  }
  return (
    <div className="home-menu-rows">
      {undo && <Item onClick={pick(() => act.undo(store))}>撤销{stepName(undo)}</Item>}
      {redo && <Item onClick={pick(() => act.redo(store))}>重做{stepName(redo)}</Item>}
    </div>
  )
}

/**
 * That the project's file could not be written, and why, or that something written here is not saved, which leads to the
 * notice with what can be done about it (`SaveProblem`).
 */
function FailedSave({ store, editor }: { store: Store; editor: FilmEditor }) {
  const saved = useStore(store, (s) => s.saved)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const unsaved = useFailedSave()
  const [trying, setTrying] = useState(false)
  if (saved.state !== 'failed')
    return unsaved === undefined ? null : (
      <span className="save-failed">
        <button
          type="button"
          className="home-nav-btn"
          aria-description={unsaved}
          data-tip={unsaved}
          onClick={() => {
            const issue = document.querySelector<HTMLElement>('.film-save-issue')
            if (issue) issue.focus()
            else
              void saveAll().then(() => {
                const [left] = leftFiles()
                if (left) tell(left)
              })
          }}
        >
          <Status tone="danger">未保存</Status>
        </button>
      </span>
    )
  const why = inWords(saved.reason) ?? saved.reason
  const retry = async () => {
    setTrying(true)
    // Changing nothing, the kernel still writes a file it could not write before.
    await send('film.save', { put: [], remove: [] }, store.operation())
    setTrying(false)
  }
  return (
    <span className="save-failed" role="alert">
      <Status tone="danger">保存失败</Status>
      <span className="save-why" data-tip={why} aria-description={why}>
        {why}
      </span>
      {/* That of the notice, where an edit failed too, writes the file as well. */}
      {mayEdit && editor.status !== 'failed' && (
        <button type="button" className="home-nav-btn" disabled={trying} onClick={() => void retry()}>
          重试
        </button>
      )}
    </span>
  )
}

/**
 * How far what `half` of the bar holds steps back for the rest to fit, at most to level `most`; header.css draws it by the
 * levels reached, as `data-tight` lists them. Measured, as who is here, what is billed and what runs come and go.
 */
function useTight(half: RefObject<HTMLElement | null>, most: number): number {
  const [tight, setTight] = useState(0)
  useLayoutEffect(() => {
    const at = half.current
    if (!at) return
    const fit = () => {
      let level = 0
      let reached = ''
      at.setAttribute('data-tight', reached)
      while (level < most && at.scrollWidth > at.clientWidth) at.setAttribute('data-tight', (reached += ` ${++level}`))
      setTight(level)
    }
    fit()
    const size = new ResizeObserver(fit)
    size.observe(at)
    const content = new MutationObserver(fit)
    content.observe(at, { childList: true, subtree: true, characterData: true })
    return () => {
      size.disconnect()
      content.disconnect()
    }
  }, [half, most])
  return tight
}

/** The last level of the left half, where undo and redo are in the project's menu: a phone's browser has no room for them. */
const HISTORY_AWAY = 5
/** Its first level that hides the episode's own menu, when a save failed; without one it goes on to the next, which always does. */
const EPISODES_AWAY = 2
/** The levels of the right half from which the people there, then the spend, are in the project's menu instead. */
const PEOPLE_AWAY = 4
const SPEND_AWAY = 5
/** The last: for more machines than have room in the app's smallest window, then for a page narrower than that. */
const MOST_TIGHT = 10

/** Who has the project open; null for the person alone. */
function usePeople(store: Store): ReactNode {
  const clients = useStore(store, (s) => s.clients)
  return clients.length > 1 ? <PresenceDots people={clients} label={presenceLabel(clients)} /> : null
}

/** What the project spent; null with nothing to say of it. */
function useSpend(store: Store): ReactNode {
  const budget = useStore(store, (s) => s.preferences.budget)
  const spend = spendLook(useProjectSpent(store), budget)
  return (
    spend && (
      <span className="spend" data-tip={spend.tip}>
        <Stat label="本项目" mono>
          {spend.text}
        </Stat>
        {spend.share !== null && <Meter segments={[{ value: spend.share, tone: spend.tone }]} />}
      </span>
    )
  )
}

/** Opens the conversation with 小派 (AskPanel.tsx), and says while that is closed what 小派 does, that it waits for the person or that it has said something new. */
function AskAgent({ store }: { store: Store }) {
  const available = useStore(store, (s) => !s.home && holds(s, 'edit'))
  const open = useStore(store, (s) => s.agentLine)
  const doing = useStore(store, (s) => {
    const turn = runningTurn(s)
    if (!turn || s.agentLine) return
    const work = s.agents.find((a) => a.id === turn.turn)
    if (!work?.stopped) return turnText(turn)
  })
  const waits = useStore(store, (s) => !s.agentLine && asksPerson(s))
  /** The turn whose edit the page folded the conversation off. */
  const aside = useStore(store, (s) => (s.agentLine ? null : s.agentAside))
  const unread = useStore(store, (s) => s.unread)
  /** That it works, in the place of its name, and what it does where the page folded the conversation off that. */
  const line = doing && !waits ? (aside ? doing.split('\n')[0]! : '在做') : undefined
  const mood = useStore(store, moodOf)
  const keyOf = useKeyOf(store)
  if (!available) return null
  const button = (
    <button
      type="button"
      className={`home-nav-btn ask-agent${open ? ' lit' : ''}`}
      aria-expanded={open}
      aria-label={waits ? '等你决定，问小派' : '问小派'}
      aria-description={waits ? '小派在等你决定' : doing ? `小派正在做：${doing}` : unread ? '小派有新的话' : undefined}
      data-tip={open ? '收起小派' : waits ? '小派在等你决定' : doing ? `小派正在做：${doing}` : `问小派 ${keyOf('agent')}`}
      onClick={(e) => {
        const { workspace, place } = store.state
        // On the canvas Space moves the picture again, and would press the button; pressed by a key, it keeps the focus.
        if (open && e.detail && workspace === 'canvas' && place.place === 'canvas') e.currentTarget.blur()
        store.set(open ? { agentLine: false } : { openAgent: true })
      }}
      onKeyDown={open ? closesOnEscape(() => store.set({ agentLine: false })) : undefined}
    >
      <Face mood={mood} />
      {waits ? (
        <span className="ask-waits">等你</span>
      ) : (
        <span className={line ? 'wide-word ask-doing' : 'wide-word'}>{line ?? '问小派'}</span>
      )}
      {(doing || waits || unread) && <span className={doing && !waits ? 'menu-news busy' : 'menu-news'} />}
    </button>
  )
  return (
    <>
      {aside !== null && doing && (
        <icon.IconButton label="停止小派" onClick={() => void api.stopAgent(aside).catch(act.failed)}>
          <icon.Stop />
        </icon.IconButton>
      )}
      {button}
    </>
  )
}

function PeopleSide({
  store,
  film,
  half,
  tight,
}: {
  store: Store
  film: OpenFilm
  half: RefObject<HTMLDivElement | null>
  /** Whether what has an icon goes without its word. */
  tight: boolean
}) {
  const project = useStore(store, (s) => s.project)
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const home = useStore(store, (s) => s.home)
  const workspace = useStore(store, (s) => s.workspace)
  const away = useStore(store, (s) => s.place.place !== 'canvas')
  const library = usePanel(store, 'left') && !away
  const there = usePeople(store)
  const spent = useSpend(store)
  const lacking = film.entities.filter(lacksPicture).length
  return (
    <div className="header-right" ref={half}>
      {!home && there}
      {mayOwn && !project.owner && <CollaborationButton />}
      {!home && spent}
      <BillingPills store={store} />
      <ServerStatus store={store} />
      <QueuePill store={store} film={film} />
      <AskAgent store={store} />
      {!home && (
        <PanelButton
          side="left"
          open={library}
          set={(open) => {
            // It stands beside the page, so from a place it is that the window goes to.
            if (away) goTo(store, { workspace })
            if (store.state.place.place !== 'canvas') return
            openPanel(store, 'left', open)
          }}
          className="home-nav-btn"
          aria-label="设定与素材"
          aria-description={lacking ? `${lacking} 项缺参考图` : undefined}
          data-tip={[...(tight ? ['设定与素材'] : []), ...(lacking ? [`${lacking} 项缺参考图`] : [])].join('：') || undefined}
        >
          <icon.Book />
          <span className="wide-word">设定与素材</span>
          {lacking > 0 && (
            <Chip icon={<icon.Alert />} tone="warn">
              {lacking}
            </Chip>
          )}
        </PanelButton>
      )}
      <AgentsSlot tight={tight} />
    </div>
  )
}

/**
 * The way back from what covers the canvas, in words under the project's name: from a picture's focus view or its edit
 * view, a comparison or a review, not by Esc alone. `to` names where it goes.
 */
export function FocusBack({ to = '画布', onClick }: { to?: string; onClick(): void }) {
  return (
    <button type="button" className="focus-back" aria-label={`回到${to}`} data-tip="Esc" onClick={onClick}>
      <icon.Back />
      {to}
    </button>
  )
}

/**
 * Who has the project open, as the people's tip says it: each person once, with the devices their pages are on and how
 * many pictures those pages have selected, which is where they are at work.
 */
export function presenceLabel(people: readonly Presence[]): string {
  const each = people.map(({ name, devices, selected }) => {
    const about = [
      ...(devices.length ? [devices.map((device) => device.name).join('、')] : []),
      ...(selected.length ? [`选中了 ${selected.length} 张图`] : []),
    ]
    return about.length ? `${name}（${about.join('，')}）` : name
  })
  return `在线 ${people.length} 人：${each.join('、')}`
}

/** People shown as dots; the rest are counted. */
const SHOWN_PEOPLE = 4

/** A hue of each person's own, the same on every page, since an account has no colour of its own. */
export const hueOf = (id: string) => [...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 0)

function PresenceDots({ people, label }: { people: readonly Presence[]; label: string }) {
  const more = people.length - SHOWN_PEOPLE
  return (
    <span className="presence" role="img" aria-label={label} data-tip={label}>
      {people.slice(0, SHOWN_PEOPLE).map((p) => (
        <span key={p.principalId} className="person" style={{ '--hue': hueOf(p.principalId) } as CSSProperties}>
          {[...p.name][0]}
        </span>
      ))}
      {more > 0 && <span className="person more">+{more}</span>}
      <span className="person count">{people.length}</span>
    </span>
  )
}

/**
 * What the project spent, and against a budget its share of it, which warns from 80 % and is an error once reached;
 * null with nothing spent and no budget. Only the budget's currency counts towards it, as there are no exchange rates.
 */
function spendLook(spent: Cost[], budget: Cost | null): { text: string; tip: string; share: number | null; tone: Tone } | null {
  const text = spent.map(money).join(' + ')
  if (!budget) return spent.length ? { text, tip: '本项目已花费，没有设预算', share: null, tone: 'neutral' } : null
  const share = (spent.find((c) => c.currency === budget.currency)?.amount ?? 0) / budget.amount
  const tone = share >= 1 ? 'danger' : share >= 0.8 ? 'warn' : 'neutral'
  return {
    text: text || money({ amount: 0, currency: budget.currency }),
    tip: `预算 ${money(budget)}，已用 ${Math.round(share * 100)}%`,
    share,
    tone,
  }
}
