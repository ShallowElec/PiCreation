import { assetUrl, libraryThumbUrl, type ProjectSummary } from '@picreation/kernel/shared/api'
import { kindOf, readImage, shownResult } from '@picreation/kernel/shared/image'
import type { Entity, EntityRevision, Film, Material } from '@picreation/kernel/shared/film'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import { useEffect, useRef, useState, type ChangeEvent, type DragEvent, type MouseEvent } from 'react'
import { api } from '../bridge'
import type { Store } from '../store'
import './library.css'

export interface LibraryProps {
  store: Store
  film: Film
  onChange(film: Film): Promise<boolean>
  readOnly: boolean
  onUse(source: FilmSource): void
  onClose(): void
  shotId?: string
  useLabel?: string
}

type Tab = 'materials' | 'entities'
const kinds: readonly Entity['kind'][] = ['character', 'place', 'prop', 'voice', 'world', 'style']
const kindName: Record<Entity['kind'], string> = {
  character: '人物',
  place: '场景',
  prop: '道具',
  voice: '声音',
  world: '世界',
  style: '视听',
}
const newId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
const materialOf = (source: FilmSource, name = source.name): Material => ({
  id: newId('media'),
  source: { ...source, name },
  tags: [],
  collection: '',
  origin: '导入',
  created: Date.now(),
})

async function mediaInfo(file: File): Promise<Pick<FilmSource, 'kind' | 'duration' | 'width' | 'height'> | null> {
  const kind = file.type.startsWith('video/') ? 'video' : file.type.startsWith('audio/') ? 'audio' : null
  if (!kind) return null
  const url = URL.createObjectURL(file)
  const element = document.createElement(kind === 'video' ? 'video' : 'audio')
  try {
    const metadata = await new Promise<{ duration: number; width?: number; height?: number } | null>((resolve) => {
      element.onloadedmetadata = () =>
        resolve(
          Number.isFinite(element.duration) && element.duration > 0
            ? {
                duration: element.duration,
                ...('videoWidth' in element && element.videoWidth > 0 ? { width: element.videoWidth, height: element.videoHeight } : {}),
              }
            : null,
        )
      element.onerror = () => resolve(null)
      element.src = url
    })
    return metadata ? { kind, ...metadata } : null
  } finally {
    element.removeAttribute('src')
    URL.revokeObjectURL(url)
  }
}

export function canvasMedia(store: Store): FilmSource[] {
  return Object.entries(store.state.doc.nodes).flatMap(([nodeId, node]) => {
    const image = readImage(node)
    const shown = image && shownResult(image)
    if (!image || !shown) return []
    const kind = kindOf(shown)
    return [
      {
        asset: shown.asset,
        kind,
        name: image.name,
        nodeId,
        ...('poster' in shown && shown.poster ? { poster: shown.poster } : {}),
        ...('duration' in shown && shown.duration ? { duration: shown.duration } : {}),
      },
    ]
  })
}

function VideoPreview({ source }: { source: FilmSource }) {
  const seek = (event: MouseEvent<HTMLVideoElement>) => {
    const element = event.currentTarget
    if (!Number.isFinite(element.duration) || element.duration <= 0) return
    const box = element.getBoundingClientRect()
    if (!box.width) return
    element.currentTime = Math.min(element.duration, Math.max(0, ((event.clientX - box.left) / box.width) * element.duration))
  }
  return (
    <video
      className="film-library-thumb"
      muted
      playsInline
      preload="metadata"
      poster={source.poster ? assetUrl(source.poster) : undefined}
      src={assetUrl(source.asset)}
      aria-label={`刷帧 ${source.name}`}
      onMouseMove={seek}
    />
  )
}

function MediaPreview({ source }: { source: FilmSource }) {
  const src = assetUrl(source.asset)
  if (source.kind === 'audio')
    return (
      <div className="film-library-audio">
        <span>音频</span>
        <audio controls preload="metadata" src={src} aria-label={`试听 ${source.name}`} />
      </div>
    )
  if (source.kind === 'video') return <VideoPreview source={source} />
  return <img className="film-library-thumb" src={src} alt={source.name} />
}

function updateEpisode(film: Film, episode: Film['episodes'][number]): Film {
  return { ...film, episodes: film.episodes.map((item) => (item.id === episode.id ? episode : item)) }
}

const hasPicture = (revision: EntityRevision) => revision.references.some((source) => source.kind === 'image')

const compatibleReference = (entity: Entity, source: FilmSource) =>
  entity.kind === 'voice' ? source.kind === 'audio' : source.kind === 'image'

const wrongReference = (entity: Entity, revision: EntityRevision) =>
  revision.references.some((source) => (entity.kind === 'voice' ? source.kind !== 'audio' : source.kind !== 'image'))

export function Library({ store, film, onChange, readOnly, onUse, onClose, shotId, useLabel }: LibraryProps) {
  const [tab, setTab] = useState<Tab>('materials')
  const [expanded, setExpanded] = useState(false)
  const [query, setQuery] = useState('')
  const [tag, setTag] = useState('')
  const [collection, setCollection] = useState('')
  const [origin, setOrigin] = useState('')
  const [entityName, setEntityName] = useState('')
  const [entityKind, setEntityKind] = useState<Entity['kind']>('character')
  const [url, setUrl] = useState('')
  const [projects, setProjects] = useState<ProjectSummary[]>([])
  const [fromProject, setFromProject] = useState<string>('')
  const [projectSources, setProjectSources] = useState<FilmSource[]>([])
  const [importing, setImporting] = useState<{ done: number; total: number } | null>(null)
  const [importReport, setImportReport] = useState('')
  const [saving, setSaving] = useState(false)
  const [focusMaterial, setFocusMaterial] = useState<string | null>(null)
  const filmRef = useRef(film)
  const materialRefs = useRef(new Map<string, HTMLElement>())
  const writes = useRef(Promise.resolve(true))
  const episode = film.episodes.find((item) => item.id === film.activeEpisode)!
  const shot = shotId ? episode.shots.find((item) => item.id === shotId) : undefined
  const sources = canvasMedia(store)
  useEffect(() => {
    filmRef.current = film
  }, [film])
  useEffect(() => {
    void api.listProjects().then(
      (listed) =>
        setProjects(
          listed.filter((project) => Boolean(project.key) && !project.owner && !project.open && !project.problem && !project.missing),
        ),
      () => setProjects([]),
    )
  }, [])
  const visible = film.materials.filter((material) => {
    const haystack = `${material.source.name} ${material.tags.join(' ')} ${material.collection} ${material.origin}`.toLowerCase()
    return (
      (!query || haystack.includes(query.toLowerCase())) &&
      (!tag || material.tags.includes(tag)) &&
      (!collection || material.collection === collection) &&
      (!origin || material.origin === origin)
    )
  })
  const filtering = Boolean(query || tag || collection || origin)
  useEffect(() => {
    if (!focusMaterial) return
    const target = materialRefs.current.get(focusMaterial)
    target?.scrollIntoView({ block: 'nearest' })
  }, [focusMaterial, visible])
  const commit = (build: (current: Film) => Film) => {
    const write = async () => {
      const next = build(filmRef.current)
      filmRef.current = next
      setSaving(true)
      try {
        const done = await onChange(next)
        if (!done) setImportReport('保存失败，请重试')
        return done
      } catch {
        setImportReport('保存失败，请重试')
        return false
      } finally {
        setSaving(false)
      }
    }
    const next = writes.current.then(write, write)
    writes.current = next
    return next
  }
  const save = (next: Film) => void commit(() => next)
  const addMaterials = async (materials: readonly Material[]) => {
    if (!materials.length) return [] as Material[]
    let added: Material[] = []
    const saved = await commit((current) => {
      const seen = new Set(current.materials.map((material) => material.source.asset))
      added = materials.filter((material) => {
        if (seen.has(material.source.asset)) return false
        seen.add(material.source.asset)
        return true
      })
      return { ...current, materials: [...current.materials, ...added] }
    })
    if (saved && added.length) setFocusMaterial(added[0]?.id ?? null)
    return saved ? added : []
  }
  const addEntity = () => {
    if (!entityName.trim()) return
    const revision: EntityRevision = { id: newId('rev'), created: Date.now(), notes: '', avoid: '', references: [], variant: '' }
    save({
      ...film,
      entities: [
        ...film.entities,
        { id: newId('entity'), name: entityName.trim(), kind: entityKind, revisions: [revision], current: revision.id },
      ],
    })
    setEntityName('')
  }
  const revise = (entity: Entity) => {
    const current = entity.revisions.find((revision) => revision.id === entity.current)!
    const revision: EntityRevision = { ...current, id: newId('rev'), created: Date.now(), references: [...current.references] }
    save({
      ...film,
      entities: film.entities.map((item) =>
        item.id === entity.id ? { ...item, revisions: [...item.revisions, revision], current: revision.id } : item,
      ),
    })
  }
  const addReference = (entity: Entity, source: FilmSource) => {
    if (!compatibleReference(entity, source)) return
    void commit((currentFilm) => ({
      ...currentFilm,
      entities: currentFilm.entities.map((item) => {
        if (item.id !== entity.id) return item
        const current = item.revisions.find((revision) => revision.id === item.current)!
        if (current.references.some((reference) => reference.asset === source.asset)) return item
        return {
          ...item,
          revisions: item.revisions.map((revision) =>
            revision.id === current.id ? { ...revision, references: [...revision.references, source] } : revision,
          ),
        }
      }),
    }))
  }
  const assign = (entity: Entity, revision = entity.current) => {
    if (!shotId || readOnly) return
    void commit((currentFilm) => {
      const currentEpisode = currentFilm.episodes.find((item) => item.id === episode.id)
      if (!currentEpisode) return currentFilm
      const savedShot = currentEpisode.shots.find((item) => item.id === shotId) ?? { id: shotId, references: [] }
      const references = savedShot.references
        .filter((reference) => reference.entityId !== entity.id)
        .concat({ entityId: entity.id, revisionId: revision })
      const shots = currentEpisode.shots.some((item) => item.id === shotId)
        ? currentEpisode.shots.map((item) => (item.id === shotId ? { ...item, references } : item))
        : [...currentEpisode.shots, { ...savedShot, references }]
      return updateEpisode(currentFilm, { ...currentEpisode, shots })
    })
  }
  const importFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.target.files ?? [])]
    event.target.value = ''
    if (!files.length || readOnly || importing) return
    setImportReport('')
    setImporting({ done: 0, total: files.length })
    const added: Material[] = []
    const failures: string[] = []
    for (let index = 0; index < files.length; index++) {
      const file = files[index]!
      const name = file.name.replace(/\.[^.]+$/, '') || '导入媒体'
      try {
        if (file.type.startsWith('image/')) {
          const asset = await api.importImage(new Uint8Array(await file.arrayBuffer()))
          added.push(materialOf({ asset, kind: 'image', name }))
        } else {
          const info = await mediaInfo(file)
          if (!info) throw new Error('无法读取媒体信息')
          const asset = await api.importMedia(file)
          added.push(materialOf({ asset, name, ...info }))
        }
      } catch (reason) {
        failures.push(`${file.name}：${reason instanceof Error ? reason.message : '导入失败'}`)
      } finally {
        setImporting({ done: index + 1, total: files.length })
      }
    }
    const saved = await addMaterials(added)
    const duplicateCount = added.length - saved.length
    const details = failures.slice(0, 2).join('；')
    setImportReport(
      [
        saved.length ? `已导入 ${saved.length} 个` : added.length ? '媒体已存在' : '',
        duplicateCount ? `${duplicateCount} 个已跳过` : '',
        failures.length ? `${failures.length} 个失败` : '',
        details,
      ]
        .filter(Boolean)
        .join('；') || '没有可导入的媒体',
    )
    setImporting(null)
  }
  const importFromUrl = async () => {
    if (!url.trim() || readOnly) return
    const asset = await api.importUrl(url.trim())
    const name = decodeURIComponent(new URL(url.trim()).pathname.split('/').pop() ?? '').replace(/\.[^.]+$/, '') || '网页图片'
    setUrl('')
    await addMaterials([materialOf({ asset, kind: 'image', name })])
  }
  const chooseProject = async (key: string) => {
    setFromProject(key)
    setProjectSources(key ? await api.projectMedia(key) : [])
  }
  const adopt = async (source: FilmSource) => {
    if (readOnly || !fromProject) return
    const missing = await api.adoptAssets([source.asset, ...(source.poster ? [source.poster] : [])])
    if (missing.length) return
    const origin = projects.find((project) => project.key === fromProject)?.name ?? '其他项目'
    await addMaterials([{ ...materialOf(source), origin }])
  }
  const drag = (event: DragEvent<HTMLElement>, source: FilmSource) => {
    event.dataTransfer.setData('application/x-picreation-media', JSON.stringify(source))
    event.dataTransfer.effectAllowed = 'copy'
  }
  return (
    <aside className={`film-library${expanded ? ' expanded' : ''}`} aria-label="素材与设定">
      <header className="film-library-head">
        <nav aria-label="素材与设定分区">
          <button type="button" aria-pressed={tab === 'materials'} onClick={() => setTab('materials')}>
            素材
          </button>
          <button type="button" aria-pressed={tab === 'entities'} onClick={() => setTab('entities')}>
            设定
          </button>
        </nav>
        <button type="button" aria-label={expanded ? '收起管理器' : '展开管理器'} onClick={() => setExpanded((value) => !value)}>
          {expanded ? '收起' : '管理'}
        </button>
        <button type="button" aria-label="关闭素材与设定" onClick={onClose}>
          ×
        </button>
      </header>
      {tab === 'materials' ? (
        <section className="film-library-section" aria-label="素材">
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索素材" aria-label="搜索素材" />
          {expanded && (
            <div className="film-library-filters">
              <input value={tag} onChange={(event) => setTag(event.target.value)} placeholder="标签" aria-label="按标签筛选" />
              <input
                value={collection}
                onChange={(event) => setCollection(event.target.value)}
                placeholder="合集"
                aria-label="按合集筛选"
              />
              <input value={origin} onChange={(event) => setOrigin(event.target.value)} placeholder="来源" aria-label="按来源筛选" />
            </div>
          )}
          {!readOnly && (
            <div className="film-library-import">
              <label>
                导入媒体
                <input
                  id="film-library-import"
                  type="file"
                  aria-label="导入媒体"
                  accept="image/*,video/*,audio/*"
                  multiple
                  disabled={Boolean(importing) || saving}
                  onChange={(event) => void importFiles(event)}
                />
              </label>
              <input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="图片网址" aria-label="图片网址" />
              <button type="button" onClick={() => void importFromUrl()} disabled={!url.trim()}>
                导入
              </button>
            </div>
          )}
          {(importing || importReport) && (
            <div className="film-library-import-status" role="status">
              {importing ? `正在导入 ${importing.done}/${importing.total}` : importReport}
              {!importing && focusMaterial && (
                <button type="button" onClick={() => setFocusMaterial(focusMaterial)}>
                  定位
                </button>
              )}
            </div>
          )}
          {sources.length > 0 && !readOnly && (
            <div className="film-library-canvas">
              <span>画布结果</span>
              {sources.map((source) => (
                <button key={source.asset} type="button" onClick={() => void addMaterials([materialOf(source, source.name)])}>
                  加入素材
                </button>
              ))}
            </div>
          )}
          {expanded && projects.length > 0 && (
            <div className="film-library-projects">
              <label>
                其他项目
                <select value={fromProject} onChange={(event) => void chooseProject(event.target.value)} aria-label="选择其他项目">
                  <option value="">选择项目</option>
                  {projects.map((project) => (
                    <option key={project.key} value={project.key}>
                      {project.name}
                    </option>
                  ))}
                </select>
              </label>
              {projectSources.map((source) => (
                <article key={source.asset} className="film-library-project-media">
                  <img
                    src={
                      source.kind === 'image'
                        ? libraryThumbUrl(fromProject, source.asset, 256)
                        : source.poster
                          ? libraryThumbUrl(fromProject, source.poster, 256)
                          : undefined
                    }
                    alt=""
                  />
                  <span>{source.name}</span>
                  <button type="button" disabled={readOnly} onClick={() => void adopt(source)}>
                    加入素材
                  </button>
                </article>
              ))}
            </div>
          )}
          <div className="film-library-list film-library-materials">
            {visible.map((material) => (
              <article
                key={material.id}
                ref={(element) => {
                  if (element) materialRefs.current.set(material.id, element)
                  else materialRefs.current.delete(material.id)
                }}
                className={`film-library-material${focusMaterial === material.id ? ' located' : ''}`}
                draggable
                onDragStart={(event) => drag(event, material.source)}
              >
                <MediaPreview source={material.source} />
                <div className="film-library-material-info">
                  <b data-tip={material.source.name}>{material.source.name}</b>
                  <small>{[material.collection, material.origin, ...material.tags].filter(Boolean).join(' · ') || '未分类'}</small>
                </div>
                <button type="button" onClick={() => onUse(material.source)}>
                  {material.source.kind === 'audio' ? '添加音频' : (useLabel ?? '使用')}
                </button>
              </article>
            ))}
            {!visible.length && (
              <div className="film-library-empty">
                <p>{film.materials.length === 0 ? '暂无素材' : filtering ? '没有匹配的素材' : '暂无素材'}</p>
                {!readOnly && film.materials.length === 0 && <label htmlFor="film-library-import">导入媒体</label>}
              </div>
            )}
          </div>
        </section>
      ) : (
        <section className="film-library-section" aria-label="设定">
          {!readOnly && (
            <form
              className="film-library-new"
              onSubmit={(event) => {
                event.preventDefault()
                addEntity()
              }}
            >
              <input
                value={entityName}
                onChange={(event) => setEntityName(event.target.value)}
                placeholder="新设定"
                aria-label="新设定名称"
              />
              <select value={entityKind} onChange={(event) => setEntityKind(event.target.value as Entity['kind'])} aria-label="设定类型">
                {kinds.map((kind) => (
                  <option key={kind} value={kind}>
                    {kindName[kind]}
                  </option>
                ))}
              </select>
              <button type="button" onClick={addEntity}>
                添加
              </button>
            </form>
          )}
          <div className="film-library-list">
            {film.entities.map((entity) => {
              const current = entity.revisions.find((revision) => revision.id === entity.current)!
              const frozen = film.episodes.reduce(
                (count, item) =>
                  count +
                  item.shots.filter((shot) =>
                    shot.references.some((reference) => reference.entityId === entity.id && reference.revisionId === current.id),
                  ).length,
                0,
              )
              const assigned = shot?.references.find((reference) => reference.entityId === entity.id)
              const usableMaterials = film.materials.filter((material) => compatibleReference(entity, material.source))
              return (
                <article key={entity.id} className="film-library-entity">
                  <header>
                    <b>{entity.name}</b>
                    <small>{kindName[entity.kind]}</small>
                    {entity.kind !== 'voice' && !hasPicture(current) && <em>缺图</em>}
                    {wrongReference(entity, current) && <em>参考类型不符</em>}
                  </header>
                  <textarea
                    value={current.notes}
                    placeholder="说明"
                    aria-label={`${entity.name} 说明`}
                    disabled={readOnly || frozen > 0}
                    onChange={(event) =>
                      save({
                        ...film,
                        entities: film.entities.map((item) =>
                          item.id === entity.id
                            ? {
                                ...item,
                                revisions: item.revisions.map((revision) =>
                                  revision.id === current.id ? { ...revision, notes: event.target.value } : revision,
                                ),
                              }
                            : item,
                        ),
                      })
                    }
                  />
                  {frozen > 0 && (
                    <div className="film-library-frozen">
                      <small>已用于 {frozen} 个镜头；先保存新版本再修改</small>
                      {!readOnly && (
                        <button type="button" onClick={() => revise(entity)}>
                          保存新版本
                        </button>
                      )}
                    </div>
                  )}
                  {expanded && (
                    <>
                      <input
                        value={current.avoid}
                        placeholder="避免项"
                        aria-label={`${entity.name} 避免项`}
                        disabled={readOnly || frozen > 0}
                        onChange={(event) =>
                          save({
                            ...film,
                            entities: film.entities.map((item) =>
                              item.id === entity.id
                                ? {
                                    ...item,
                                    revisions: item.revisions.map((revision) =>
                                      revision.id === current.id ? { ...revision, avoid: event.target.value } : revision,
                                    ),
                                  }
                                : item,
                            ),
                          })
                        }
                      />
                      <input
                        value={current.variant}
                        placeholder="变体"
                        aria-label={`${entity.name} 变体`}
                        disabled={readOnly || frozen > 0}
                        onChange={(event) =>
                          save({
                            ...film,
                            entities: film.entities.map((item) =>
                              item.id === entity.id
                                ? {
                                    ...item,
                                    revisions: item.revisions.map((revision) =>
                                      revision.id === current.id ? { ...revision, variant: event.target.value } : revision,
                                    ),
                                  }
                                : item,
                            ),
                          })
                        }
                      />
                      {!frozen && <small>当前版本可编辑</small>}
                      {!readOnly && !frozen && (
                        <button type="button" onClick={() => revise(entity)}>
                          新版本
                        </button>
                      )}
                      {!readOnly && usableMaterials.length > 0 && (
                        <span className="film-library-reference-add">
                          {usableMaterials.map((material) => (
                            <button
                              key={material.id}
                              type="button"
                              disabled={frozen > 0}
                              onClick={() => addReference(entity, material.source)}
                            >
                              添加{entity.kind === 'voice' ? '音频' : '图片'}：{material.source.name}
                            </button>
                          ))}
                        </span>
                      )}
                    </>
                  )}
                  {shotId && (
                    <div className="film-library-assignment">
                      <span>{assigned ? (assigned.revisionId === entity.current ? '当前版本' : '旧版本') : '未用于此镜'}</span>
                      <button type="button" disabled={readOnly || assigned?.revisionId === entity.current} onClick={() => assign(entity)}>
                        {assigned?.revisionId === entity.current ? '已使用' : '用于此镜'}
                      </button>
                      {assigned && assigned.revisionId !== entity.current && (
                        <button type="button" disabled={readOnly} onClick={() => assign(entity, entity.current)}>
                          更新版本
                        </button>
                      )}
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        </section>
      )}
    </aside>
  )
}
