/**
 * Independent Projects Home page: calm cover-first gallery backed entirely by existing project list, thumbnail, open,
 * create, import, rename, share, export, clean, reveal, forget and trash capabilities. Mounts without the canvas or its
 * keyboard shortcuts; opening the currently loaded project returns straight to its canvas.
 */
import type { ProjectSummary } from '@picreation/kernel/shared/api'
import { BUNDLE_EXTENSION } from '@picreation/kernel/shared/calls/bundle'
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from 'react'
import * as act from '../actions'
import { api } from '../bridge'
import { howManyIn, Shared, VIEW_ONLY } from '../canvas/library/ProjectBar'
import { BillingPills } from '../chrome/BillingPill'
import { CollaborationButton } from '../collaboration/Collaboration'
import { openSharing } from '../chrome/ExportCard'
import { Reveal } from '../chrome/Reveal'
import { ServerStatus } from '../chrome/ServerStatus'
import { bytes } from '../chrome/settings/primitives'
import { SERVER_ROLE } from '../chrome/TopClusters'
import { Item, RenameField } from '../chrome/ViewMenu'
import * as icon from '../icons'
import { openPlace } from '../places/places'
import { place, Popover } from '../popover'
import { backToLocal, pickPath, servers } from '../shell'
import { holds, useStore, type Store } from '../store'
import { SearchField } from '../ui/inputs'
import { Card, Chip, Empty, OnServer, Status, Unavailable } from '../ui/labels'
import {
  addHomeGroup,
  coverThumbUrl,
  filterOrganizedProjects,
  gridBalanceClass,
  homeOrganizationKey,
  homeProjectKey,
  mergeCurrentProject,
  readHomeOrganization,
  removeHomeGroup,
  setHomeGroup,
  toggleArchived,
  toggleFavorite,
  writeHomeOrganization,
  type HomeOrganization,
  type HomeScope,
} from './home'

const DAY = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' })
const DATE = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })
const dateOf = (ms: number) => (new Date(ms).getFullYear() === new Date().getFullYear() ? DAY : DATE).format(ms)
const durationOf = (seconds: number) => `${seconds.toFixed(seconds % 1 ? 1 : 0)}s`

type LayoutMode = 'grid' | 'list'

type HomeView = { query: string; scope: HomeScope; layout: LayoutMode; scrollTop: number }

const emptyView: HomeView = { query: '', scope: 'all', layout: 'grid', scrollTop: 0 }

function viewKey(key: string): string {
  return `${key}.view`
}

function readView(key: string): HomeView {
  try {
    const text = sessionStorage.getItem(viewKey(key))
    if (!text) return emptyView
    const value = JSON.parse(text) as Partial<HomeView>
    const scope = typeof value.scope === 'string' ? value.scope : 'all'
    return {
      query: typeof value.query === 'string' ? value.query : '',
      scope:
        scope === 'all' ||
        scope === 'mine' ||
        scope === 'shared' ||
        scope === 'favorites' ||
        scope === 'archived' ||
        scope.startsWith('group:')
          ? scope
          : 'all',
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

/** Cover thumbnail that falls back to 暂无封面 on load error; keyed by `src` so a new cover or project switch retries cleanly. */
function CoverImage({ src }: { src: string }) {
  const [broken, setBroken] = useState(false)
  if (broken)
    return (
      <div className="home-cover-empty">
        <span>暂无封面</span>
      </div>
    )
  return <img className="home-cover-img" src={src} alt="" draggable={false} onError={() => setBroken(true)} />
}

export function ProjectsHome({ store }: { store: Store }) {
  const project = useStore(store, (s) => s.project)
  const doc = useStore(store, (s) => s.doc)
  const server = useStore(store, (s) => s.server)
  const principal = useStore(store, (s) => s.principal)
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayAdmin = useStore(store, (s) => holds(s, 'admin'))
  const onServer = useContext(OnServer)
  const serverName = server?.name

  const [summaries, setSummaries] = useState<ProjectSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const organizationKey = useMemo(
    () => homeOrganizationKey({ id: principal.id, account: principal.account }, serverName ? { name: serverName } : undefined),
    [principal.account, principal.id, serverName],
  )
  const [view, setView] = useState<HomeView>(() => readView(organizationKey))
  const { query, scope, layout } = view
  const [organization, setOrganization] = useState<HomeOrganization>(() => readHomeOrganization(organizationKey))
  const [organizing, setOrganizing] = useState(false)
  const [groupName, setGroupName] = useState('')
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const [renaming, setRenaming] = useState<string | null>(null)
  const [menuDir, setMenuDir] = useState<string | null>(null)
  const menuAnchor = useRef<HTMLElement | null>(null)
  const [busy, setBusy] = useState(false)
  const [draggingFile, setDraggingFile] = useState(false)
  const [unused, setUnused] = useState<{ count: number; bytes: number } | null>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const restoringScroll = useRef<number | null>(view.scrollTop)

  useEffect(() => {
    const next = readView(organizationKey)
    restoringScroll.current = next.scrollTop
    setView(next)
    setOrganization(readHomeOrganization(organizationKey))
  }, [organizationKey])

  useLayoutEffect(() => {
    if (restoringScroll.current === null || !scroll.current) return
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
      (err: unknown) => setError(err instanceof Error ? err.message : String(err)),
    )
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  const countUnused = useCallback(() => {
    if (!mayEdit) return
    void api.unusedFiles().then(setUnused, () => undefined)
  }, [mayEdit])

  const allProjects = useMemo(
    () => (summaries ? mergeCurrentProject(summaries, project, doc).filter((p) => !hidden.has(p.dir)) : []),
    [summaries, project, doc, hidden],
  )
  const hasShared = useMemo(() => allProjects.some((p) => p.owner !== undefined), [allProjects])
  const visible = useMemo(
    () => filterOrganizedProjects(allProjects, query, hasShared ? scope : scope === 'shared' ? 'all' : scope, organization),
    [allProjects, query, hasShared, scope, organization],
  )
  const groups = useMemo(
    () => Object.keys(organization.groups).sort((left, right) => left.localeCompare(right, 'zh-CN')),
    [organization.groups],
  )
  const hasOrganization = organization.favorites.length > 0 || organization.archived.length > 0 || groups.length > 0

  const closeMenu = useCallback(() => setMenuDir(null), [])

  const openCard = (p: ProjectSummary) => {
    if (p.missing || busy) return
    if (p.open) {
      store.set({ home: false, library: false })
      return
    }
    setBusy(true)
    void act.projects.open(p.dir).catch((err: unknown) => {
      setBusy(false)
      act.failed(err)
    })
  }

  const createProject = () => {
    if (busy) return
    setBusy(true)
    void act.projects.create().catch((err: unknown) => {
      setBusy(false)
      act.failed(err)
    })
  }

  const openFolder = () => {
    if (busy) return
    void act.openProject().catch(act.failed)
  }

  /** Opens a chosen folder without guessing that it is the missing project. The old library record remains until removed. */
  const locateMissing = (p: ProjectSummary) => {
    if (busy) return
    closeMenu()
    void pickPath('folder', `重新定位「${p.name}」`).then((dir) => {
      if (dir) return act.projects.open(dir).catch(act.failed)
    }, act.failed)
  }

  const onScroll = () => {
    if (!scroll.current) return
    writeView(organizationKey, { ...view, scrollTop: scroll.current.scrollTop })
  }

  const importBundle = () => {
    if (busy) return
    void act.projects.importPicked().catch(act.failed)
  }

  const commitRename = (p: ProjectSummary, name: string) => {
    setRenaming(null)
    if (name && name !== p.name) void act.projects.rename(store, p, name).then(refresh, act.failed)
  }

  const forgetProject = (p: ProjectSummary) => {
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

  const openCardMenu = (e: MouseEvent<HTMLButtonElement>, p: ProjectSummary) => {
    e.stopPropagation()
    const next = menuDir === p.dir ? null : p.dir
    menuAnchor.current = next ? e.currentTarget.parentElement : null
    setMenuDir(next)
    if (next && p.open && mayEdit) countUnused()
  }

  const balance = layout === 'grid' ? gridBalanceClass(visible.length) : ''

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
          <icon.Star size={18} />
          <span>PiCreation</span>
          {server && (
            <Chip icon={<icon.Machine />} tip={`这个窗口连着「${server.name}」`}>
              {server.name}
              <span className="quiet-inline">{SERVER_ROLE[server.role]}</span>
            </Chip>
          )}
        </div>

        <div className="home-search">
          <SearchField
            value={query}
            onChange={(next) => updateView({ query: next, scrollTop: 0 })}
            label="搜索项目"
            placeholder="搜索项目"
          />
        </div>

        <nav className="home-nav" aria-label="页面">
          <BillingPills store={store} />
          <ServerStatus store={store} />
          <CollaborationButton home />
          {mayOwn && (
            <button type="button" className="home-nav-btn" onClick={() => openPlace(store, 'models')}>
              <icon.Models />
              <span>模型库</span>
            </button>
          )}
          {mayOwn && (
            <button type="button" className="home-nav-btn" onClick={() => openPlace(store, 'engines')}>
              <icon.Engine />
              <span>引擎与平台</span>
            </button>
          )}
          {mayAdmin && server && (
            <button type="button" className="home-nav-btn" onClick={() => openPlace(store, 'members')}>
              <icon.People />
              <span>成员</span>
            </button>
          )}
          {(servers || backToLocal) && (
            <button type="button" className="home-nav-btn" onClick={() => store.set({ place: { place: 'servers' } })}>
              <icon.Machine />
              <span>服务器</span>
            </button>
          )}
          <button type="button" className="home-nav-btn" onClick={() => openPlace(store, 'settings')}>
            <icon.Settings />
            <span>设置</span>
          </button>
        </nav>
      </header>

      <div ref={scroll} className="home-scroll" onScroll={onScroll}>
        <div className="home-inner">
          <header className="home-head">
            <div className="home-head-left">
              <h1>项目</h1>
              {(hasShared || hasOrganization) && (
                <div className="home-filters" role="group" aria-label="筛选项目">
                  {(
                    [
                      ['all', '全部'],
                      ...(hasShared
                        ? ([
                            ['mine', '我的'],
                            ['shared', '共享给我'],
                          ] as const)
                        : []),
                      ...(organization.favorites.length ? ([['favorites', '收藏']] as const) : []),
                      ...(organization.archived.length ? ([['archived', '归档']] as const) : []),
                      ...groups.map((name) => [`group:${name}`, name] as const),
                    ] as readonly (readonly [HomeScope, string])[]
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      className={`home-filter${scope === value ? ' active' : ''}`}
                      aria-pressed={scope === value}
                      onClick={() => updateView({ scope: value, scrollTop: 0 })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="home-head-right">
              <button
                type="button"
                className={`home-btn${organizing ? ' active' : ''}`}
                aria-expanded={organizing}
                onClick={() => setOrganizing((open) => !open)}
              >
                <icon.Folder />
                <span>整理</span>
              </button>
              <div className="home-layout-seg" role="group" aria-label="视图方式">
                <button
                  type="button"
                  className={layout === 'grid' ? 'active' : ''}
                  aria-label="网格视图"
                  aria-pressed={layout === 'grid'}
                  onClick={() => updateView({ layout: 'grid' })}
                >
                  <icon.Grid />
                </button>
                <button
                  type="button"
                  className={layout === 'list' ? 'active' : ''}
                  aria-label="列表视图"
                  aria-pressed={layout === 'list'}
                  onClick={() => updateView({ layout: 'list' })}
                >
                  <icon.Queue />
                </button>
              </div>
              <button type="button" className="home-btn" disabled={busy} onClick={openFolder}>
                <icon.FolderOpen />
                <span>打开文件夹…</span>
              </button>
              <button type="button" className="home-btn" disabled={busy} onClick={importBundle}>
                <icon.Import />
                <span>导入项目…</span>
              </button>
              <button type="button" className="home-btn primary" disabled={busy} onClick={createProject}>
                <icon.Plus />
                <span>新建项目</span>
              </button>
            </div>
          </header>

          {organizing && (
            <section className="home-organize" aria-label="整理项目">
              <div className="home-organize-add">
                <label htmlFor="home-group-name">新建分组</label>
                <input
                  id="home-group-name"
                  aria-label="新建分组"
                  value={groupName}
                  maxLength={40}
                  placeholder="例如：短片"
                  onChange={(event) => setGroupName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter') return
                    event.preventDefault()
                    updateOrganization((current) => addHomeGroup(current, groupName))
                    setGroupName('')
                  }}
                />
                <button
                  type="button"
                  className="home-btn"
                  disabled={!groupName.trim()}
                  onClick={() => {
                    updateOrganization((current) => addHomeGroup(current, groupName))
                    setGroupName('')
                  }}
                >
                  添加
                </button>
              </div>
              {groups.length > 0 && (
                <div className="home-organize-groups" aria-label="已有分组">
                  {groups.map((name) => (
                    <span key={name} className="home-group-tag">
                      {name}
                      <button
                        type="button"
                        aria-label={`删除分组「${name}」`}
                        onClick={() => {
                          updateOrganization((current) => removeHomeGroup(current, name))
                          if (scope === `group:${name}`) updateView({ scope: 'all', scrollTop: 0 })
                        }}
                      >
                        <icon.Close size={12} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <p>收藏、归档和分组只保存在这台设备。</p>
            </section>
          )}

          {error ? (
            <Empty title="无法读取项目列表" text={error}>
              <button type="button" className="pill primary" onClick={refresh}>
                重试
              </button>
            </Empty>
          ) : summaries === null ? (
            <p className="home-loading">正在读取项目…</p>
          ) : visible.length === 0 ? (
            query.trim() ? (
              <Card className="ui-empty">
                <h3>没有匹配的项目</h3>
                <div className="ui-empty-ways">
                  <button type="button" className="pill" onClick={() => updateView({ query: '', scrollTop: 0 })}>
                    清除搜索
                  </button>
                </div>
              </Card>
            ) : (
              <Empty title="还没有项目" text="新建一个项目，或打开已有项目文件夹">
                <button type="button" className="pill primary" disabled={busy} onClick={createProject}>
                  新建项目
                </button>
                <button type="button" className="pill" disabled={busy} onClick={openFolder}>
                  打开文件夹…
                </button>
              </Empty>
            )
          ) : (
            <div className={`home-grid ${layout} ${balance}`}>
              {visible.map((p) => {
                const cover = coverThumbUrl(p)
                const organizationId = homeProjectKey(p)
                const favorite = organization.favorites.includes(organizationId)
                const archived = organization.archived.includes(organizationId)
                const group = groups.find((name) => organization.groups[name]?.includes(organizationId))
                const theirs = p.owner && `由 ${p.owner} 共享`
                const isMenuOpen = menuDir === p.dir
                const isRenaming = renaming === p.dir
                const hasMeta = Boolean(
                  p.missing ||
                  p.problem ||
                  p.pictures > 0 ||
                  p.bytes > 0 ||
                  p.shots !== undefined ||
                  p.duration !== undefined ||
                  p.episodes !== undefined ||
                  p.owner ||
                  p.elsewhere ||
                  favorite ||
                  archived ||
                  group,
                )
                const cleanLabel =
                  !unused || !p.open
                    ? '清理未使用的文件'
                    : unused.count
                      ? `清理未使用的文件（${unused.count} 个，${bytes(unused.bytes)}）`
                      : '清理未使用的文件'
                return (
                  <article key={p.dir} className={`home-card${p.open ? ' current' : ''}${p.missing ? ' missing' : ''}`}>
                    <button
                      type="button"
                      className="home-card-open"
                      aria-label={`打开「${p.name}」`}
                      aria-current={p.open ? 'true' : undefined}
                      disabled={busy || Boolean(p.missing)}
                      onClick={() => openCard(p)}
                    >
                      {cover ? (
                        <CoverImage key={cover} src={cover} />
                      ) : p.missing || p.problem ? (
                        <div className="home-cover-empty bad">
                          <icon.Alert />
                        </div>
                      ) : (
                        <div className="home-cover-empty">
                          <span>暂无封面</span>
                        </div>
                      )}
                      {p.open && visible.length > 1 && <span className="home-current-tag">当前</span>}
                    </button>

                    <div className="home-card-foot">
                      <div className="home-card-row1">
                        {isRenaming ? (
                          <RenameField name={p.name} label="项目名称" done={(name) => commitRename(p, name)} />
                        ) : (
                          <h2 className="home-card-name" data-tip={p.name}>
                            {p.name}
                          </h2>
                        )}
                        <div className="home-card-end">
                          {!p.missing && p.modified > 0 && <span className="home-card-date">{dateOf(p.modified)}</span>}
                          {p.missing ? (
                            <div className="home-card-missing-actions">
                              <icon.IconButton small label="从新位置打开" onClick={() => locateMissing(p)}>
                                <icon.FolderOpen />
                              </icon.IconButton>
                              <icon.IconButton small label="从列表移除" onClick={() => forgetProject(p)}>
                                <icon.Close size={14} />
                              </icon.IconButton>
                            </div>
                          ) : (
                            <div className="home-card-menu-wrap">
                              <button
                                type="button"
                                className="icon-button small"
                                aria-label={`更多操作：${p.name}`}
                                aria-expanded={isMenuOpen}
                                onClick={(e) => openCardMenu(e, p)}
                              >
                                <icon.More />
                              </button>
                              {isMenuOpen && (
                                <Popover
                                  anchor={menuAnchor}
                                  close={closeMenu}
                                  className="flyout home-card-menu"
                                  where={({ right, top, bottom }, size, screen) =>
                                    place({ top, bottom, right, left: right - size.width }, size, screen, 'below', 'start', 6)
                                  }
                                >
                                  <Item
                                    onClick={() => {
                                      closeMenu()
                                      openCard(p)
                                    }}
                                  >
                                    打开
                                  </Item>
                                  <Item
                                    onClick={() => {
                                      closeMenu()
                                      updateOrganization((current) => toggleFavorite(current, organizationId))
                                    }}
                                  >
                                    {favorite ? '取消收藏' : '收藏'}
                                  </Item>
                                  <Item
                                    onClick={() => {
                                      closeMenu()
                                      updateOrganization((current) => toggleArchived(current, organizationId))
                                    }}
                                  >
                                    {archived ? '取消归档' : '归档'}
                                  </Item>
                                  {groups.map((name) => (
                                    <Item
                                      key={name}
                                      onClick={() => {
                                        closeMenu()
                                        updateOrganization((current) =>
                                          setHomeGroup(current, organizationId, group === name ? undefined : name),
                                        )
                                      }}
                                    >
                                      {group === name ? `移出「${name}」` : `移到「${name}」`}
                                    </Item>
                                  ))}
                                  {theirs ? (
                                    <Unavailable look="item" reason="owner" why={theirs}>
                                      重命名
                                    </Unavailable>
                                  ) : (
                                    <Item
                                      onClick={() => {
                                        closeMenu()
                                        setRenaming(p.dir)
                                      }}
                                    >
                                      重命名
                                    </Item>
                                  )}
                                  {onServer &&
                                    p.open &&
                                    (theirs ? (
                                      <Unavailable look="item" reason="owner" why={theirs}>
                                        共享给成员
                                      </Unavailable>
                                    ) : (
                                      <Item
                                        onClick={() => {
                                          openSharing(menuAnchor.current)
                                          closeMenu()
                                        }}
                                      >
                                        共享给成员
                                      </Item>
                                    ))}
                                  <Item
                                    onClick={() => {
                                      closeMenu()
                                      void act.projects.export(p).catch(act.failed)
                                    }}
                                  >
                                    导出项目
                                  </Item>
                                  {p.open &&
                                    (mayEdit ? (
                                      <Item
                                        disabled={unused?.count === 0}
                                        onClick={() => {
                                          closeMenu()
                                          void act.projects.clean(countUnused).catch(act.failed)
                                        }}
                                      >
                                        {cleanLabel}
                                      </Item>
                                    ) : (
                                      <Unavailable look="item" reason="viewer" why={VIEW_ONLY}>
                                        清理未使用的文件
                                      </Unavailable>
                                    ))}
                                  <Reveal path={p.dir} link="item" />
                                  <hr />
                                  {theirs ? (
                                    <Unavailable look="item" reason="owner" why={theirs}>
                                      删除
                                    </Unavailable>
                                  ) : p.elsewhere ? (
                                    <Item
                                      disabled={p.open}
                                      tip={p.open ? '先打开其他项目' : undefined}
                                      onClick={() => {
                                        closeMenu()
                                        forgetProject(p)
                                      }}
                                    >
                                      从列表移除
                                    </Item>
                                  ) : (
                                    <Item
                                      disabled={p.open}
                                      tip={p.open ? '先打开其他项目' : undefined}
                                      onClick={() => {
                                        closeMenu()
                                        void act.projects.trash(p, refresh).catch(act.failed)
                                      }}
                                    >
                                      删除
                                    </Item>
                                  )}
                                </Popover>
                              )}
                            </div>
                          )}
                        </div>
                      </div>

                      {hasMeta && (
                        <div className="home-card-row2">
                          {p.missing ? (
                            <Status tone="danger">找不到文件夹</Status>
                          ) : p.problem ? (
                            <Status tone="danger">{p.problem}</Status>
                          ) : (
                            <>
                              {p.pictures > 0 && <Chip>{howManyIn(p)}</Chip>}
                              {p.shots !== undefined && <Chip>{p.shots} 镜</Chip>}
                              {p.duration !== undefined && <Chip>{durationOf(p.duration)}</Chip>}
                              {p.episodes !== undefined && <Chip>{p.episodes} 集</Chip>}
                              {p.bytes > 0 && <span className="home-card-size">{bytes(p.bytes)}</span>}
                              {favorite && <Chip>收藏</Chip>}
                              {archived && <Chip>已归档</Chip>}
                              {group && <Chip>{group}</Chip>}
                              <Shared project={p} />
                              {p.elsewhere && <Chip>外部</Chip>}
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  </article>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </main>
  )
}
