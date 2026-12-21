/**
 * Independent Projects Home page: calm cover-first gallery backed entirely by existing project list, thumbnail, open,
 * create, import, rename, share, export, clean, reveal, forget and trash capabilities. Mounts without the canvas or its
 * keyboard shortcuts; opening the currently loaded project returns straight to its canvas.
 */
import type { ProjectSummary } from '@picreation/kernel/shared/api'
import { BUNDLE_EXTENSION } from '@picreation/kernel/shared/calls/bundle'
import { useCallback, useContext, useEffect, useMemo, useState, type DragEvent, type MouseEvent } from 'react'
import * as act from '../actions'
import { api } from '../bridge'
import { howManyIn, Shared, VIEW_ONLY } from '../canvas/library/ProjectBar'
import { BillingPills } from '../chrome/BillingPill'
import { CollaborationButton } from '../collaboration/Collaboration'
import { openSharing } from '../chrome/ExportCard'
import { Flyout } from '../chrome/Flyout'
import { Reveal } from '../chrome/Reveal'
import { ServerStatus } from '../chrome/ServerStatus'
import { bytes } from '../chrome/settings/primitives'
import { SERVER_ROLE } from '../chrome/TopClusters'
import { Item, RenameField } from '../chrome/ViewMenu'
import * as icon from '../icons'
import { openPlace } from '../places/places'
import { backToLocal, servers } from '../shell'
import { holds, useStore, type Store } from '../store'
import { SearchField } from '../ui/inputs'
import { Card, Chip, Empty, OnServer, Status, Unavailable } from '../ui/labels'
import { coverThumbUrl, filterProjects, gridBalanceClass, mergeCurrentProject, type ProjectScope } from './home'

const DAY = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' })
const DATE = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })
const dateOf = (ms: number) => (new Date(ms).getFullYear() === new Date().getFullYear() ? DAY : DATE).format(ms)

type LayoutMode = 'grid' | 'list'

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
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayAdmin = useStore(store, (s) => holds(s, 'admin'))
  const onServer = useContext(OnServer)

  const [summaries, setSummaries] = useState<ProjectSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<ProjectScope>('all')
  const [layout, setLayout] = useState<LayoutMode>('grid')
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const [renaming, setRenaming] = useState<string | null>(null)
  const [menuDir, setMenuDir] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [draggingFile, setDraggingFile] = useState(false)
  const [unused, setUnused] = useState<{ count: number; bytes: number } | null>(null)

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
  const visible = useMemo(() => filterProjects(allProjects, query, hasShared ? scope : 'all'), [allProjects, query, hasShared, scope])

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
          <SearchField value={query} onChange={setQuery} label="搜索项目" placeholder="搜索项目" />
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

      <div className="home-scroll">
        <div className="home-inner">
          <header className="home-head">
            <div className="home-head-left">
              <h1>项目</h1>
              {hasShared && (
                <div className="home-filters" role="group" aria-label="筛选项目">
                  {(
                    [
                      ['all', '全部'],
                      ['mine', '我的'],
                      ['shared', '共享给我'],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      className={`home-filter${scope === value ? ' active' : ''}`}
                      aria-pressed={scope === value}
                      onClick={() => setScope(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="home-head-right">
              <div className="home-layout-seg" role="group" aria-label="视图方式">
                <button
                  type="button"
                  className={layout === 'grid' ? 'active' : ''}
                  aria-label="网格视图"
                  aria-pressed={layout === 'grid'}
                  onClick={() => setLayout('grid')}
                >
                  <icon.Grid />
                </button>
                <button
                  type="button"
                  className={layout === 'list' ? 'active' : ''}
                  aria-label="列表视图"
                  aria-pressed={layout === 'list'}
                  onClick={() => setLayout('list')}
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
                  <button type="button" className="pill" onClick={() => setQuery('')}>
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
                const theirs = p.owner && `由 ${p.owner} 共享`
                const isMenuOpen = menuDir === p.dir
                const isRenaming = renaming === p.dir
                const hasMeta = Boolean(p.missing || p.problem || p.pictures > 0 || p.bytes > 0 || p.owner || p.elsewhere)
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
                            <icon.IconButton small label="从列表移除" onClick={() => forgetProject(p)}>
                              <icon.Close size={14} />
                            </icon.IconButton>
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
                                <Flyout close={closeMenu}>
                                  <Item
                                    onClick={() => {
                                      closeMenu()
                                      openCard(p)
                                    }}
                                  >
                                    打开
                                  </Item>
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
                                        onClick={(e) => {
                                          openSharing(e.currentTarget.closest('.home-card-menu-wrap'))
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
                                </Flyout>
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
                              {p.bytes > 0 && <span className="home-card-size">{bytes(p.bytes)}</span>}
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
