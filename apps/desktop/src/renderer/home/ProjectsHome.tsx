/**
 * The studio, the open project and the gallery of the others share one scroll position. The studio starts new projects;
 * only its 问小派 goes to the open one.
 */
import type { ProjectSummary } from '@picreation/kernel/shared/api'
import { BUNDLE_EXTENSION } from '@picreation/kernel/shared/calls/bundle'
import { filmUnderWay } from '@picreation/kernel/shared/filmExport'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import type { Worded } from '@picreation/kernel/shared/reason'
import * as act from '../actions'
import { ACTION_MS } from '../actions/projects'
import { api } from '../bridge'
import { MenuAction, MenuItem } from '../canvas/controls'
import { useHosting } from '../collaboration/Collaboration'
import { useFilm } from '../film/project'
import { useOpenSample, useSample } from '../firstRun/sample'
import * as icon from '../icons'
import { duration } from '../motion'
import { goTo, pageOf, startFromHome, startNext, type Start } from '../pages'
import { Said } from '../said'
import { pickPath } from '../shell'
import { holds, lastPage, startWritten, useStore, type Store, type ToRemove, type Workspace } from '../store'
import { toast } from '../toast'
import { SearchField } from '../ui/inputs'
import { Empty, Unavailable } from '../ui/labels'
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
import { Studio } from './Studio'

const LAYOUTS = [
  { layout: 'grid', label: '网格' },
  { layout: 'list', label: '列表' },
] as const
type LayoutMode = (typeof LAYOUTS)[number]['layout']

type HomeView = { query: string; scope: HomeScope; sort: HomeSort; layout: LayoutMode; scrollTop: number; still: boolean }

const emptyView: HomeView = { query: '', scope: 'all', sort: 'opened', layout: 'grid', scrollTop: 0, still: false }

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
      still: value.still === true,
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

/** Only her face travels. The real button is ready to take a click as soon as the canvas mounts. */
function handoff(scroll: HTMLDivElement | null) {
  const eyes = scroll?.querySelector('.home-blink')
  if (!scroll || !eyes || matchMedia('(prefers-reduced-motion: reduce)').matches) return
  const ms = duration('flight', 510)
  if (!ms) return
  const from = eyes.getBoundingClientRect()
  const page = scroll.getBoundingClientRect()
  if (!from.width || from.top < page.top || from.bottom > page.bottom || from.left < page.left || from.right > page.right) return
  requestAnimationFrame(() => {
    const friend = document.querySelector('.ask-agent .pia-face')
    if (!friend?.checkVisibility?.({ opacityProperty: true, visibilityProperty: true })) return
    const to = friend.getBoundingClientRect()
    if (!to.width || to.top < 0 || to.bottom > innerHeight || to.left < 0 || to.right > innerWidth) return
    const x = from.left - to.left + (from.width - to.width) / 2
    const y = from.top - to.top + (from.height - to.height) / 2
    const scale = from.width / to.width
    friend.animate(
      [
        { transform: `translate(${x}px, ${y}px) scale(${scale})`, pointerEvents: 'none' },
        { transform: `translate(${x * 0.55}px, ${y * 0.66}px) scale(${(1 + scale) / 2}) rotate(-7deg)`, offset: 0.45 },
        { transform: 'none', pointerEvents: 'none' },
      ],
      { duration: ms, easing: 'cubic-bezier(.35,.1,.2,1)' },
    )
  })
}

/**
 * The ways to bring a project in. Whether the app has a sample is asked only as they show, not as the page opens: the
 * answer is the first run's, which also counts the models in every folder found on the computer.
 */
function OpenRows({ openSample, close }: { openSample(): void; close(): void }) {
  const sample = useSample(true)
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
  const serverName = useStore(store, (s) => s.server?.name)
  const principal = useStore(store, (s) => s.principal)
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const hosting = useHosting()

  const [summaries, setSummaries] = useState<ProjectSummary[] | null>(null)
  const [error, setError] = useState<Worded | null>(null)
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
        setError(act.wordsOf(err))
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
    if (!online) return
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
  // By what the list says of it, as another window may have named it since; not while someone else is in it, its
  // empty canvas holds words, or something of its film is not saved yet.
  const { status } = useFilm(store)
  const written = useStore(store, startWritten) || status !== 'saved'
  const blank = hosting || written ? undefined : summaries?.find((p) => isBlank(p, project, doc))?.dir
  const listed = useMemo(() => merged.filter((p) => p.dir !== blank && !hidden.has(p.dir)), [merged, blank, hidden])
  const filters = useMemo(() => homeFilters(listed, organization), [listed, organization])
  const scope = filters.some((filter) => filter.scope === view.scope) ? view.scope : 'all'
  // The open one is in the row above them, but a search or a filter that fits it finds it here too.
  const plain = scope === 'all' && !query.trim()
  const visible = useMemo(
    () =>
      sortProjects(
        filterOrganizedProjects(listed, query, scope, organization).filter((p) => !(plain && p.open)),
        sort,
      ),
    [listed, query, scope, organization, sort, plain],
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
    const create = scroll.current?.querySelector<HTMLElement>('.home-create')
    const next = card ?? create
    next?.focus()
  })
  // Until the projects are read, the page cannot tell whether the open one is what 新建项目 would make.
  const reading = summaries === null && !error
  const none = summaries !== null && plain && visible.length === 0
  const current =
    reading || blank !== undefined ? undefined : (summaries ? merged : mergeCurrentProject([], project, doc)).find((p) => p.open)
  const left = lastPage({ project })
  const sample = useSample(mayOwn && none)

  /**
   * The second click of a double-click would hit the workspace already under the pointer, where it could start a
   * picture or press a button. Stop it whichever way the open project was entered.
   */
  const enter = (page: Workspace, action?: Start | 'agent') => {
    if (page === 'canvas' && !view.still) handoff(scroll.current)
    if (action) startFromHome(store, action)
    else goTo(store, { workspace: page })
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
    if (p.open) return enter(left ?? 'canvas')
    setBusy(true)
    void act.projects.open(p.dir).catch((err: unknown) => {
      setBusy(false)
      notDone(err)
    })
  }

  const createProject = (start?: Start) => {
    if (busy) return
    if (blank !== undefined) return enter(start ? pageOf(start) : 'canvas', start)
    setBusy(true)
    void act.projects
      .create((made) => startNext(store, start, made?.navigate))
      .catch((err: unknown) => {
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

  const cardOf = (p: ProjectSummary) => ({
    store,
    project: p,
    busy,
    organization,
    organize: updateOrganization,
    removeGroup,
    open: () => openCard(p),
    locate: () => locateMissing(p),
    remove: () => removeCard(p),
    held: p.open ? held : undefined,
    loseKeys,
    refresh,
  })

  const onDragOver = (e: DragEvent<HTMLElement>) => {
    if (!mayOwn) return
    if (e.dataTransfer?.types.includes('Files')) {
      e.preventDefault()
      setDraggingFile(true)
    }
  }

  const onDragLeave = (e: DragEvent<HTMLElement>) => {
    if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setDraggingFile(false)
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
      className={`projects-home${draggingFile ? ' dropping' : ''}${view.still ? ' still' : ''}`}
      aria-label="项目"
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <Studio
        store={store}
        scroll={scroll}
        onScroll={onScroll}
        still={view.still}
        toggleMotion={() => updateView({ still: !view.still, scrollTop: scroll.current?.scrollTop ?? 0 })}
        ask={busy || opener.opening ? undefined : () => enter('canvas', 'agent')}
        create={busy || reading || opener.opening ? undefined : createProject}
      >
        <div className="home-inner">
          {current && (
            <section aria-label="继续创作">
              <ProjectCard {...cardOf(current)} resume={{ left, turnTo: enter }} />
            </section>
          )}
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
              {mayOwn ? (
                <MenuButton
                  look="btn"
                  menuClass="menu"
                  role="menu"
                  disabled={busy || opener.opening}
                  menu={(close) => <OpenRows openSample={opener.open} close={close} />}
                >
                  <icon.Folder />
                  打开
                  <icon.ChevronDown />
                </MenuButton>
              ) : (
                <Unavailable look="btn" reason="owner">
                  打开
                </Unavailable>
              )}
            </div>
          </header>

          {error && !summaries ? (
            <Empty title="无法读取项目列表" text={error.message}>
              <button type="button" className="pill" onClick={refresh}>
                重试
              </button>
              <Said text={error.detail} />
            </Empty>
          ) : reading ? (
            <p className="home-loading">正在读取项目…</p>
          ) : none ? (
            sample ? (
              <div className="home-grid">
                <button type="button" className="home-start" disabled={opener.opening} onClick={opener.open}>
                  <span className="home-start-cover">
                    <icon.Play playing={false} />
                  </span>
                  打开示例
                </button>
              </div>
            ) : (
              <p className="home-loading">{current ? '没有其他项目' : '还没有项目'}</p>
            )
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
                <ProjectCard key={p.dir} {...cardOf(p)} />
              ))}
            </div>
          )}
        </div>
      </Studio>
    </main>
  )
}
