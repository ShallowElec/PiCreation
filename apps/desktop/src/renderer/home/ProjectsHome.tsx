/**
 * Independent Projects Home page: calm cover-first gallery backed entirely by existing project list, thumbnail, open,
 * create, import, rename, share, export, clean, reveal, forget and trash capabilities. Mounts without the canvas or its
 * keyboard shortcuts; opening the currently loaded project returns straight to its canvas. While there is no project
 * but an empty one never named, it shows the two ways to start instead.
 */
import type { ProjectSummary } from '@picreation/kernel/shared/api'
import { BUNDLE_EXTENSION } from '@picreation/kernel/shared/calls/bundle'
import { filmUnderWay } from '@picreation/kernel/shared/filmExport'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import * as act from '../actions'
import { ACTION_MS } from '../actions/projects'
import { api } from '../bridge'
import { MenuAction, MenuItem } from '../canvas/controls'
import { BillingPills } from '../chrome/BillingPill'
import { ServerStatus } from '../chrome/ServerStatus'
import { listAgentTokens, type ListedToken } from '../chrome/settings/ExternalAgents'
import { SERVER_ROLE } from '../chrome/TopClusters'
import { CollaborationButton, useHosting } from '../collaboration/Collaboration'
import { useOpenSample, useSample } from '../firstRun/sample'
import * as icon from '../icons'
import { jump, placeAt } from '../places/places'
import { pickPath } from '../shell'
import { holds, startWritten, useStore, type Store, type ToRemove } from '../store'
import { toast } from '../toast'
import { SearchField } from '../ui/inputs'
import { Chip, Empty, StatusDot } from '../ui/labels'
import {
  filterOrganizedProjects,
  HOME_SORTS,
  homeFilters,
  homeOrganizationKey,
  homeProjectKey,
  isBlank,
  mergeCurrentProject,
  moveHomeProject,
  readHomeOrganization,
  removeHomeGroup,
  sortProjects,
  writeHomeOrganization,
  type HomeOrganization,
  type HomeScope,
  type HomeSort,
} from './home'
import { MenuButton } from './MenuButton'
import { ProjectCard } from './ProjectCard'

const LAYOUTS = [
  { layout: 'grid', label: '网格' },
  { layout: 'list', label: '列表' },
] as const
type LayoutMode = (typeof LAYOUTS)[number]['layout']

type HomeView = { query: string; scope: HomeScope; sort: HomeSort; layout: LayoutMode; scrollTop: number }

const emptyView: HomeView = { query: '', scope: 'all', sort: 'opened', layout: 'grid', scrollTop: 0 }

function viewKey(key: string): string {
  return `${key}.view`
}

function readView(key: string): HomeView {
  try {
    const text = sessionStorage.getItem(viewKey(key))
    if (!text) return emptyView
    const value = JSON.parse(text) as Partial<HomeView>
    return {
      query: typeof value.query === 'string' ? value.query : '',
      // One that holds nothing now, or never was a filter, shows as 全部.
      scope: typeof value.scope === 'string' ? value.scope : 'all',
      sort: HOME_SORTS.find(({ sort }) => sort === value.sort)?.sort ?? 'opened',
      layout: value.layout === 'list' ? 'list' : 'grid',
      scrollTop: typeof value.scrollTop === 'number' && value.scrollTop >= 0 ? value.scrollTop : 0,
    }
  } catch {
    return emptyView
  }
}

function writeView(key: string, view: HomeView): void {
  try {
    sessionStorage.setItem(viewKey(key), JSON.stringify(view))
  } catch {
    // View restoration is helpful but never worth blocking the project page.
  }
}

/** How long after its last call an external agent still counts as connected: it calls when it has work, over no session. */
const CONNECTED_MS = 5 * 60_000

/** The way to the external agents a person lets in, with a dot while one of them is at work. */
function AgentsButton({ store }: { store: Store }) {
  const onServer = useStore(store, (s) => s.server !== undefined)
  const allowed = useStore(store, (s) => holds(s, onServer ? 'own' : 'admin'))
  const [tokens, setTokens] = useState<ListedToken[]>([])
  useEffect(() => {
    if (!allowed) return
    const read = () =>
      void listAgentTokens(onServer).then(setTokens, (error: unknown) => console.warn('[home] could not list the external agents:', error))
    read()
    // An agent works from another window, so it is read again as the person comes back to this one.
    window.addEventListener('focus', read)
    return () => window.removeEventListener('focus', read)
  }, [allowed, onServer])
  if (!allowed) return null
  const connected = tokens.some(({ lastUsedAt }) => lastUsedAt !== undefined && Date.now() - lastUsedAt < CONNECTED_MS)
  return (
    <button type="button" className="home-nav-btn" onClick={() => jump(store, placeAt('external-agents'))}>
      {connected && <StatusDot tone="ok" label="已连接" />}
      外部 Agent
    </button>
  )
}

/**
 * The ways to bring a project in. Whether the app has a sample is asked only as they show, not as the page opens: the
 * answer is the first run's, which also counts the models in every folder found on the computer.
 */
function OpenRows({ mayOwn, openSample, close }: { mayOwn: boolean; openSample(): void; close(): void }) {
  const sample = useSample(mayOwn)
  const pick = (open: () => void) => () => {
    close()
    open()
  }
  return (
    <>
      <MenuAction icon={<icon.FolderOpen />} label="打开文件夹…" onPick={pick(() => void act.openProject().catch(act.failed))} />
      <MenuAction icon={<icon.Import />} label="导入项目文件…" onPick={pick(() => void act.projects.importPicked().catch(act.failed))} />
      {sample && <MenuAction icon={<icon.Sheet />} label="打开示例" onPick={pick(openSample)} />}
    </>
  )
}

export function ProjectsHome({ store }: { store: Store }) {
  const project = useStore(store, (s) => s.project)
  const doc = useStore(store, (s) => s.doc)
  const server = useStore(store, (s) => s.server)
  const principal = useStore(store, (s) => s.principal)
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const hosting = useHosting()
  const serverName = server?.name

  const [summaries, setSummaries] = useState<ProjectSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const organizationKey = useMemo(
    () => homeOrganizationKey({ id: principal.id, account: principal.account }, serverName ? { name: serverName } : undefined),
    [principal.account, principal.id, serverName],
  )
  const [view, setView] = useState<HomeView>(() => readView(organizationKey))
  const { query, sort, layout } = view
  const [organization, setOrganization] = useState<HomeOrganization>(() => readHomeOrganization(organizationKey))
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [draggingFile, setDraggingFile] = useState(false)
  const scroll = useRef<HTMLDivElement>(null)
  const restoringScroll = useRef<number | null>(view.scrollTop)
  const opener = useOpenSample(store)

  useEffect(() => {
    const next = readView(organizationKey)
    restoringScroll.current = next.scrollTop
    setView(next)
    setOrganization(readHomeOrganization(organizationKey))
  }, [organizationKey])

  useLayoutEffect(() => {
    // Until the projects are there, the page is too short to scroll to where it was.
    if (restoringScroll.current === null || !scroll.current || !summaries) return
    scroll.current.scrollTop = restoringScroll.current
    restoringScroll.current = null
  }, [organizationKey, summaries])

  const updateView = useCallback(
    (change: Partial<HomeView>) =>
      setView((current) => {
        const next = { ...current, ...change }
        writeView(organizationKey, next)
        return next
      }),
    [organizationKey],
  )

  const updateOrganization = useCallback(
    (change: (current: HomeOrganization) => HomeOrganization) =>
      setOrganization((current) => {
        const next = change(current)
        writeHomeOrganization(organizationKey, next)
        return next
      }),
    [organizationKey],
  )

  const refresh = useCallback(() => {
    setError(null)
    void api.listProjects().then(
      (list) => setSummaries(list),
      (err: unknown) => {
        console.warn('[home] could not list the projects:', err)
        setError(act.reasonInWords(err))
      },
    )
  }, [])

  /** Says why something of the list did not go through, and lists it again: what its card tells is out of date. */
  const notDone = useCallback(
    (err: unknown) => {
      act.failed(err)
      refresh()
    },
    [refresh],
  )

  /** Deletes a project that is not open, or takes it off the list. */
  const remove = useCallback(
    (p: Omit<ToRemove, 'keyed'>) => {
      if (!p.forget) {
        const again = () => {
          // Its star, archive and group went with it, or came back.
          setOrganization(readHomeOrganization(organizationKey))
          refresh()
        }
        return void act.projects.trash(store, p, again).catch(notDone)
      }
      act.projects.forget(
        p,
        (on) =>
          setHidden((was) => {
            const next = new Set(was)
            if (on) next.add(p.dir)
            else next.delete(p.dir)
            return next
          }),
        refresh,
      )
    },
    [store, organizationKey, refresh, notDone],
  )

  // The last card left with the keyboard's focus in it: that goes on at what shows now, a card or else 新建项目.
  const keysLost = useRef(false)
  // Read anew as the connection comes back, for want of which it may not have been read.
  const online = useStore(store, (s) => s.online)
  useEffect(() => {
    const { toRemove } = store.state
    if (toRemove) {
      store.set({ toRemove: null })
      keysLost.current = toRemove.keyed
      remove(toRemove)
    }
    // Deleted, it goes before the projects are read, which `remove` then does, so its card never shows.
    if (!toRemove || toRemove.forget) refresh()
    // A disk plugged in or another window may have changed it by the time the person comes back to this one.
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [store, refresh, remove, online])

  const merged = useMemo(() => (summaries ? mergeCurrentProject(summaries, project, doc) : []), [summaries, project, doc])
  // By what the list says of it, as another window may have named it since; not while someone else is in it, or its
  // empty canvas holds words.
  const written = useStore(store, startWritten)
  const blank = hosting || written ? undefined : summaries?.find((p) => isBlank(p, project, doc))?.dir
  const listed = useMemo(() => merged.filter((p) => p.dir !== blank && !hidden.has(p.dir)), [merged, blank, hidden])
  const filters = useMemo(() => homeFilters(listed, organization), [listed, organization])
  const scope = filters.some((filter) => filter.scope === view.scope) ? view.scope : 'all'
  const visible = useMemo(
    () => sortProjects(filterOrganizedProjects(listed, query, scope, organization), sort),
    [listed, query, scope, organization, sort],
  )
  // A filter that holds nothing any more is over: kept, the next project to be starred, archived or grouped would bring
  // it back by itself, and hide the others.
  useEffect(() => {
    if (summaries && scope !== view.scope) updateView({ scope })
  }, [summaries, scope, view.scope, updateView])
  const loseKeys = useCallback(() => {
    keysLost.current = true
  }, [])
  useLayoutEffect(() => {
    if (!keysLost.current || !summaries) return
    keysLost.current = false
    const card = scroll.current?.querySelector<HTMLElement>('.home-card button:not(:disabled)')
    const create = scroll.current?.querySelector<HTMLElement>('.btn.primary, .home-start')
    const next = card ?? create
    next?.focus()
  })
  // Until the projects are read, the page cannot tell whether the open one is what 新建项目 would make.
  const reading = summaries === null && !error
  const none = summaries !== null && !query.trim() && visible.length === 0
  const sample = useSample(mayOwn && none)

  /**
   * Shows the canvas, which is under the pointer by the second click of a double-click. That one is meant for nothing
   * there, where it could start a picture or press a button, so it ends here.
   */
  const enter = () => {
    store.set({ home: false, library: false })
    const next = { capture: true, once: true }
    const end = (e: MouseEvent) => {
      e.preventDefault()
      e.stopPropagation()
    }
    const second = (e: MouseEvent) => {
      if (e.detail < 2) return
      end(e)
      window.addEventListener('dblclick', end, next)
    }
    window.addEventListener('click', second, next)
  }

  const openCard = (p: ProjectSummary) => {
    if (p.missing || busy) return
    if (p.open) return enter()
    setBusy(true)
    void act.projects.open(p.dir).catch((err: unknown) => {
      setBusy(false)
      notDone(err)
    })
  }

  const createProject = () => {
    if (busy) return
    if (blank !== undefined) return enter()
    setBusy(true)
    void act.projects.create().catch((err: unknown) => {
      setBusy(false)
      act.failed(err)
    })
  }

  /** Asks where the project whose folder is gone is now, and opens it there. */
  const locateMissing = (p: ProjectSummary) => {
    if (busy) return
    // Written as it is, not through the page's state, which the page loading anew may cut off.
    const followed = (now: ProjectSummary) =>
      writeHomeOrganization(organizationKey, moveHomeProject(readHomeOrganization(organizationKey), homeProjectKey(p), homeProjectKey(now)))
    void pickPath('folder', `重新定位「${p.name}」`)
      .then((dir) => (dir ? act.projects.locate(p.dir, dir, followed) : undefined))
      .catch(notDone)
  }

  const onScroll = () => {
    if (!scroll.current) return
    writeView(organizationKey, { ...view, scrollTop: scroll.current.scrollTop })
  }

  // What the open project's going would cut off is the person's to end first.
  const atWork = useStore(
    store,
    (s) =>
      [...s.runs.values()].some((run) => run.state === 'running' || (run.state === 'queued' && !run.paused)) ||
      !!s.agent?.running.length ||
      filmUnderWay(s.filmJob),
  )
  const held = hosting ? '先结束协作' : atWork ? '先停止进行中的任务' : undefined

  const removeCard = (p: ProjectSummary) => {
    const project = { key: p.key, dir: p.dir, name: p.name, forget: Boolean(p.elsewhere || p.missing) }
    if (!p.open) return remove(project)
    setBusy(true)
    const others = listed.filter((other) => !other.open && !other.missing && other.problem === undefined && !other.owner)
    const keyed = Boolean(scroll.current?.querySelector(':focus-visible'))
    void act.projects
      .removeOpen(
        { ...project, keyed },
        others.map(({ dir }) => dir),
      )
      .catch((err: unknown) => {
        setBusy(false)
        notDone(err)
      })
  }

  const removeGroup = (name: string) => {
    const members = organization.groups[name] ?? []
    const scope = `group:${name}` as const
    const shown = view.scope === scope
    updateOrganization((current) => removeHomeGroup(current, name))
    toast(`已删除分组「${name}」`, ACTION_MS, {
      label: '撤销',
      run: () => {
        updateOrganization((current) => ({ ...current, groups: { ...current.groups, [name]: members } }))
        if (shown) updateView({ scope })
      },
    })
  }

  const onDragOver = (e: DragEvent<HTMLElement>) => {
    if (!mayOwn) return
    if (e.dataTransfer?.types.includes('Files')) {
      e.preventDefault()
      setDraggingFile(true)
    }
  }

  const onDragLeave = (e: DragEvent<HTMLElement>) => {
    if (e.currentTarget === e.target) setDraggingFile(false)
  }

  const onDrop = (e: DragEvent<HTMLElement>) => {
    setDraggingFile(false)
    if (!mayOwn) return
    const file = [...(e.dataTransfer?.files ?? [])].find((f) => f.name.endsWith(`.${BUNDLE_EXTENSION}`))
    if (!file) return
    e.preventDefault()
    void act.projects.importFile(file).catch(act.failed)
  }

  return (
    <main
      className={`projects-home${draggingFile ? ' dropping' : ''}`}
      aria-label="项目"
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <header className="home-topbar">
        <div className="home-brand">
          PiCreation
          {server && (
            <Chip icon={<icon.Machine />} tip={`这个窗口连着「${server.name}」`}>
              {server.name}
              <span className="quiet-inline">{SERVER_ROLE[server.role]}</span>
            </Chip>
          )}
        </div>
        <nav className="home-nav" aria-label="页面">
          <BillingPills store={store} />
          <ServerStatus store={store} />
          <CollaborationButton home />
          <AgentsButton store={store} />
        </nav>
      </header>

      <div ref={scroll} className="home-scroll" onScroll={onScroll}>
        <div className="home-inner">
          <header className="home-head">
            <h1>项目</h1>
            {filters.length > 0 && (
              <div className="home-filters" role="group" aria-label="筛选项目">
                {[{ scope: 'all' as const, label: '全部' }, ...filters].map((filter) => (
                  <button
                    key={filter.scope}
                    type="button"
                    className="home-filter"
                    aria-pressed={scope === filter.scope}
                    onClick={() => updateView({ scope: filter.scope, scrollTop: 0 })}
                  >
                    {filter.label}
                  </button>
                ))}
              </div>
            )}
            <div className="home-head-end">
              {!none && (
                <>
                  <SearchField
                    value={query}
                    onChange={(next) => updateView({ query: next, scrollTop: 0 })}
                    label="搜索项目"
                    placeholder="搜索"
                  />
                  <MenuButton
                    look="home-sort"
                    label="排序"
                    menuClass="menu"
                    role="menu"
                    menu={(close) => (
                      <>
                        {HOME_SORTS.map((choice) => (
                          <MenuItem
                            key={choice.sort}
                            picked={sort === choice.sort}
                            onPick={() => {
                              close()
                              updateView({ sort: choice.sort, scrollTop: 0 })
                            }}
                          >
                            {choice.label}
                          </MenuItem>
                        ))}
                        <hr />
                        {LAYOUTS.map((choice) => (
                          <MenuItem
                            key={choice.layout}
                            picked={layout === choice.layout}
                            onPick={() => {
                              close()
                              updateView({ layout: choice.layout })
                            }}
                          >
                            {choice.label}
                          </MenuItem>
                        ))}
                      </>
                    )}
                  >
                    <icon.Sort />
                  </MenuButton>
                </>
              )}
              <MenuButton
                look="btn"
                menuClass="menu"
                role="menu"
                disabled={busy || opener.opening}
                menu={(close) => <OpenRows mayOwn={mayOwn} openSample={opener.open} close={close} />}
              >
                <icon.Folder />
                打开
                <icon.ChevronDown />
              </MenuButton>
              {!none && (
                <button type="button" className="btn primary" disabled={busy || reading} onClick={createProject}>
                  <icon.Plus />
                  新建项目
                </button>
              )}
            </div>
          </header>

          {error && !summaries ? (
            <Empty title="无法读取项目列表" text={error}>
              <button type="button" className="pill" onClick={refresh}>
                重试
              </button>
            </Empty>
          ) : reading ? (
            <p className="home-loading">正在读取项目…</p>
          ) : none ? (
            <div className="home-grid">
              <button type="button" className="home-start" disabled={busy} onClick={createProject}>
                <span className="home-start-cover">
                  <icon.Plus />
                </span>
                新建项目
              </button>
              {sample && (
                <button type="button" className="home-start" disabled={opener.opening} onClick={opener.open}>
                  <span className="home-start-cover sample">
                    <icon.Play playing={false} />
                  </span>
                  打开示例
                </button>
              )}
            </div>
          ) : visible.length === 0 ? (
            <div className="home-no-match">
              <p>没有匹配的项目</p>
              <button type="button" className="btn" onClick={() => updateView({ query: '', scrollTop: 0 })}>
                清除搜索
              </button>
            </div>
          ) : (
            <div className={layout === 'list' ? 'home-grid list' : 'home-grid'}>
              {visible.map((p) => (
                <ProjectCard
                  key={p.dir}
                  store={store}
                  project={p}
                  busy={busy}
                  organization={organization}
                  organize={updateOrganization}
                  removeGroup={removeGroup}
                  open={() => openCard(p)}
                  locate={() => locateMissing(p)}
                  remove={() => removeCard(p)}
                  held={p.open ? held : undefined}
                  loseKeys={loseKeys}
                  refresh={refresh}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </main>
  )
}
