import { assetUrl, libraryThumbUrl, type ProjectSummary } from '@picreation/kernel/shared/api'
import {
  activeEpisode,
  newMaterials,
  replaceEpisode,
  type Entity,
  type EntityRevision,
  type Material,
  type OpenFilm,
} from '@picreation/kernel/shared/film'
import { shotsNaming, withNamedShots } from '@picreation/kernel/shared/shotNames'
import { describe } from '@picreation/kernel/shared/shotWords'
import { withBinding } from '@picreation/kernel/shared/storyboard'
import type { Worded } from '@picreation/kernel/shared/reason'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import { useEffect, useRef, useState, type ChangeEvent, type DragEvent, type MouseEvent, type ReactNode } from 'react'
import { failureOf } from '../../shared/failure'
import * as act from '../actions'
import { AgentMark } from '../agent/AgentMark'
import { filmPiece } from '../agent/marks'
import { api } from '../bridge'
import { focusOpener } from '../chrome/PanelButton'
import { closesOnEscape, useEscapeBack } from '../modal'
import { useForms, useUnsent } from '../panels'
import { Said } from '../said'
import { useStore, type Store } from '../store'
import { drawingCard, startCast } from '../storyboard/shotMakes'
import { OlderElsewhere } from './OlderElsewhere'
import { ScriptPeople } from './ScriptPeople'
import { isUnsaved, SettingNotes, SettingPicture } from './SettingPicture'
import {
  compatibleReference,
  currentRevision,
  isFrozen,
  lacksPicture,
  newSetting,
  olderShots,
  revised,
  takesPictures,
  withLatest,
  withPicture,
  withNotes,
  withReference,
} from '@picreation/kernel/shared/settingPictures'
import { canvasMedia, givePicture } from './settingPictures'
import { kindName } from './shotSettings'
import './library.css'

export interface LibraryProps {
  store: Store
  film: OpenFilm
  /** Takes the film changed, or how to change it as it is when the change is made. */
  onChange(next: OpenFilm | ((film: OpenFilm) => OpenFilm)): Promise<boolean>
  readOnly: boolean
  onUse(source: FilmSource): void
  onPreview?(source: FilmSource): void
  preview?: ReactNode
  onClose(): void
  shotId?: string
  useLabel?: string
}

type Tab = 'materials' | 'entities' | 'source'
type MaterialDraft = Pick<Material, 'collection' | 'origin'> & { name: string; tags: string }
const kinds: readonly Entity['kind'][] = ['character', 'place', 'prop', 'voice', 'world', 'style']
const newId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
const materialOf = (source: FilmSource, name = source.name): Material => ({
  id: newId('media'),
  source: { ...source, name },
  tags: [],
  collection: '',
  origin: '导入',
  created: Date.now(),
})

function materialDraft(material: Material): MaterialDraft {
  return { name: material.source.name, tags: material.tags.join('，'), collection: material.collection, origin: material.origin }
}

function tags(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[，,\n]/)
        .map((tag) => tag.trim())
        .filter(Boolean),
    ),
  ]
}

/** Import only the chosen file; the caller adds it to the project with the edit that uses it. */
export async function importMaterial(file: File, signal?: AbortSignal): Promise<Material> {
  signal?.throwIfAborted()
  const name = file.name.replace(/\.[^.]+$/, '') || '导入媒体'
  if (file.type.startsWith('image/')) {
    const asset = await api.importImage(new Uint8Array(await file.arrayBuffer()), signal)
    return materialOf({ asset, kind: 'image', name })
  }
  const kind = file.type.startsWith('video/') ? 'video' : file.type.startsWith('audio/') ? 'audio' : null
  if (!kind) throw new Error('无法读取媒体信息')
  const url = URL.createObjectURL(file)
  const element = document.createElement(kind)
  const loaded = Promise.withResolvers<{ duration: number; width?: number; height?: number }>()
  const abort = () => loaded.reject(signal?.reason)
  const failed = () => loaded.reject(new Error('无法读取媒体信息'))
  signal?.addEventListener('abort', abort, { once: true })
  element.onloadedmetadata = () => {
    const { duration } = element
    if (!Number.isFinite(duration) || duration <= 0) return failed()
    const size = 'videoWidth' in element && element.videoWidth > 0 ? { width: element.videoWidth, height: element.videoHeight } : {}
    loaded.resolve({ duration, ...size })
  }
  element.onerror = failed
  element.preload = 'metadata'
  element.src = url
  const info = await loaded.promise.finally(() => {
    signal?.removeEventListener('abort', abort)
    element.removeAttribute('src')
    URL.revokeObjectURL(url)
  })
  const asset = await api.importMedia(file, signal)
  return materialOf({ asset, name, kind, ...info })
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

const wrongReference = (entity: Entity, revision: EntityRevision) =>
  revision.references.some((source) => !compatibleReference(entity, source))

/** Binding a setting and sending its picture are separate choices. Say which one this shot can use before the click. */
function settingUse(plan: ReturnType<typeof startCast> | undefined, entity: Entity, notes: string) {
  if (!plan || !takesPictures(entity)) return
  const member = plan.cast.find(({ entityId }) => entityId === entity.id)
  if ((plan.own || plan.excluded?.includes(entity.id)) && !member) return '这张卡片单独选过设定，请在画布中调整。'
  const full = member?.lacks === 'full'
  if (!plan.noRefs && !full && !plan.source) return
  if (plan.conflict) return `${plan.conflict}，请换模型或移除手选参考图。`
  if (plan.source?.asset) {
    const pictures =
      member?.pictures ??
      currentRevision(entity)
        .references.filter(({ kind }) => kind === 'image')
        .map(({ asset }) => asset)
    if (pictures.includes(plan.source.asset))
      return `${entity.name}的设定图将作为原图上传。${pictures.length > 1 ? '其余设定图不会上传。' : ''}`
  }
  const reason = plan.source?.label ?? (full ? '参考图已满' : '此镜的模型不支持参考图')
  const picture = `${entity.name}的${member?.sent.length ? '其余' : ''}设定图不会上传`
  const words = !plan.accepts.prompt
    ? '此模型也不接收提示词，请换模型。'
    : describe(member ?? { name: entity.name, description: notes })
      ? '改用说明中的文字，外观可能不同。'
      : '请在上方补写说明。'
  return `${reason}，${picture}。${words}`
}

export function Library({ store, film, onChange, readOnly, onUse, onPreview, preview, onClose, shotId, useLabel }: LibraryProps) {
  const [asked, setTab] = useState<Tab>('materials')
  const tab = asked === 'source' && !preview ? 'materials' : asked
  const [expanded, setExpanded] = useState(false)
  useEscapeBack('library', () => setExpanded(false), expanded)
  const [query, setQuery] = useState('')
  const [tag, setTag] = useState('')
  const [collection, setCollection] = useState('')
  const [origin, setOrigin] = useState('')
  const [entityName, setEntityName] = useUnsent(store, 'setting', '')
  const [entityKind, setEntityKind] = useUnsent<Entity['kind']>(store, 'setting kind', 'character')
  /** The setting just added here, which the shots before may tell of. */
  const [added, setAdded] = useState<string | null>(null)
  const naming = added === null ? [] : shotsNaming(film, added)
  const [url, setUrl] = useUnsent(store, 'picture address', '')
  const [projects, setProjects] = useState<ProjectSummary[]>([])
  const [fromProject, setFromProject] = useState<string>('')
  const [projectSources, setProjectSources] = useState<FilmSource[]>([])
  const [importing, setImporting] = useState<{ done: number; total: number } | null>(null)
  const [importReport, setImportReport] = useState<Worded | null>(null)
  const [sending, setSending] = useState(false)
  /** With the connection lost there is no telling when a save ends, so the forms are free again. */
  const saving = useStore(store, (s) => s.online) && sending
  const [focusMaterial, setFocusMaterial] = useState<string | null>(null)
  const forms = useForms<MaterialDraft>(store, 'materials')
  /** The materials whose form was opened here; one with something typed in it shows as well. */
  const [editing, setEditing] = useState<readonly string[]>([])
  const openForm = (id: string) => setEditing((now) => (now.includes(id) ? now : [...now, id]))
  const closeForm = (id: string) => {
    setEditing((now) => now.filter((other) => other !== id))
    forms.drop(id)
  }
  const [removing, setRemoving] = useState<string | null>(null)
  const materialRefs = useRef(new Map<string, HTMLElement>())
  const episode = activeEpisode(film)
  const shot = shotId ? episode.shots.find((item) => item.id === shotId) : undefined
  const row = tab === 'entities' && shotId ? episode.story.shots.find((item) => item.id === shotId) : undefined
  const doc = useStore(store, (s) => row && s.doc)
  const backend = useStore(store, (s) => row && s.backend)
  useStore(store, (s) => row && s.boardPicks)
  useStore(store, (s) => row && s.settings)
  const plan = row && doc && backend?.models.length ? startCast(store, doc, episode, row, drawingCard(doc, row)) : undefined
  const sources = canvasMedia(store)
  const canvasAssets = new Set(film.materials.map((material) => material.source.asset))
  const canvasSources = sources.filter((source) => {
    if (canvasAssets.has(source.asset)) return false
    canvasAssets.add(source.asset)
    return true
  })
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
  /** The 说明 written of versions that stay as they are, by setting, until each is saved as a new one. */
  const [typed, setTyped] = useState<Readonly<Record<string, string | undefined>>>({})
  const commit = async (next: Parameters<LibraryProps['onChange']>[0]) => {
    setSending(true)
    try {
      const done = await onChange(next)
      if (!done) setImportReport({ message: '保存失败，请重试' })
      return done
    } finally {
      setSending(false)
    }
  }
  const save = (next: OpenFilm) => void commit(next)
  const addMaterials = async (materials: readonly Material[]) => {
    if (!materials.length) return [] as Material[]
    let added: Material[] = []
    const saved = await commit((current) => {
      added = newMaterials(current.materials, materials)
      return added.length ? { ...current, materials: [...current.materials, ...added] } : current
    })
    if (saved && added.length) setFocusMaterial(added[0]?.id ?? null)
    return saved ? added : []
  }
  const addEntity = async () => {
    if (!entityName.trim()) return
    const entity = newSetting(newId('entity'), entityKind, entityName, newId('rev'), Date.now())
    // It shows in the list at once, and the next one may be typed while it is saved.
    setEntityName('')
    if (await commit({ ...film, entities: [...film.entities, entity] })) setAdded(entity.id)
    else setEntityName((now) => now || entityName)
  }
  const revise = (entity: Entity) => {
    save({ ...film, entities: film.entities.map((item) => (item.id === entity.id ? revised(item, {}, newId('rev')) : item)) })
  }
  const setReference = (entity: Entity, source: FilmSource, add: boolean) => {
    if (readOnly || (add && !compatibleReference(entity, source))) return
    void commit((currentFilm) => ({
      ...currentFilm,
      entities: currentFilm.entities.map((item) =>
        item.id === entity.id && item.current === entity.current ? withReference(item, source, add) : item,
      ),
    }))
  }
  /** Has the shot have `entity` at version `revision`, or with null not have it, whatever its words name from then on. */
  const assign = (entity: Entity, revision: string | null = entity.current) => {
    if (!shotId || readOnly) return
    void commit((currentFilm) => {
      const currentEpisode = currentFilm.episodes.find((item) => item.id === episode.id)
      if (!currentEpisode) return currentFilm
      return replaceEpisode(currentFilm, withBinding(currentEpisode, shotId, entity.id, revision))
    })
  }
  const importFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.target.files ?? [])]
    event.target.value = ''
    if (!files.length || readOnly || importing) return
    setImportReport(null)
    setImporting({ done: 0, total: files.length })
    const added: Material[] = []
    const failures: Worded[] = []
    for (let index = 0; index < files.length; index++) {
      const file = files[index]!
      try {
        added.push(await importMaterial(file))
      } catch (reason) {
        const { message, ...said } = act.wordsOf(reason, '无法导入，请重试')
        failures.push({ ...said, message: `${file.name}：${message}` })
      } finally {
        setImporting({ done: index + 1, total: files.length })
      }
    }
    const saved = await addMaterials(added)
    const duplicateCount = added.length - saved.length
    const details = failures
      .slice(0, 2)
      .map(({ message }) => message)
      .join('；')
    const said = failures.flatMap(({ detail }) => detail ?? []).join('\n')
    setImportReport({
      ...(said && { detail: said }),
      message:
        [
          saved.length ? `已导入 ${saved.length} 个` : added.length ? '媒体已存在' : '',
          duplicateCount ? `${duplicateCount} 个已跳过` : '',
          failures.length ? `${failures.length} 个失败` : '',
          details,
        ]
          .filter(Boolean)
          .join('；') || '没有可导入的媒体',
    })
    setImporting(null)
  }
  const importFromUrl = async () => {
    if (!url.trim() || readOnly) return
    try {
      const address = url.trim()
      const asset = await api.importUrl(address)
      const name = decodeURIComponent(new URL(address).pathname.split('/').pop() ?? '').replace(/\.[^.]+$/, '') || '网页图片'
      const added = await addMaterials([{ ...materialOf({ asset, kind: 'image', name }), origin: '网址' }])
      if (added.length) setUrl('')
    } catch (reason) {
      setImportReport(failureOf('导入失败', reason))
    }
  }
  const chooseProject = async (key: string) => {
    setFromProject(key)
    setProjectSources(key ? await api.projectMedia(key) : [])
  }
  const adopt = async (source: FilmSource) => {
    if (readOnly || !fromProject) return
    setImportReport(null)
    const missing = await api.adoptAssets([source.asset, ...(source.poster ? [source.poster] : [])])
    if (missing.length) return setImportReport({ message: `无法从原来的项目取得「${source.name}」，请用「导入媒体」加入` })
    await addMaterials([{ ...materialOf(source), origin: '其他项目' }])
  }
  const saveMaterial = async (id: string) => {
    const sent = forms.now(id)
    const done = await commit((current) => ({
      ...current,
      materials: current.materials.map((material) => {
        if (material.id !== id) return material
        const draft = forms.filled(id, materialDraft(material))
        return {
          ...material,
          source: { ...material.source, name: draft.name.trim() || material.source.name },
          tags: tags(draft.tags),
          collection: draft.collection.trim(),
          origin: draft.origin.trim(),
        }
      }),
    }))
    // What was typed since is not in it.
    if (done && forms.now(id) === sent) closeForm(id)
  }
  const removeMaterial = async () => {
    if (!removing) return
    const id = removing
    const done = await commit((current) => ({ ...current, materials: current.materials.filter((material) => material.id !== id) }))
    if (!done) return
    setRemoving(null)
    closeForm(id)
  }
  const drag = (event: DragEvent<HTMLElement>, source: FilmSource) => {
    event.dataTransfer.setData('application/x-picreation-media', JSON.stringify(source))
    event.dataTransfer.effectAllowed = 'copy'
  }
  /** Closed by a key, it gives the focus back to its button. */
  const shut = (byKey: boolean) => {
    if (byKey) focusOpener('left')
    onClose()
  }
  return (
    <aside
      className={`film-library${expanded ? ' expanded' : ''}`}
      aria-label="素材与设定"
      tabIndex={-1}
      onKeyDown={closesOnEscape(() => shut(true))}
    >
      <header className="film-library-head">
        <nav aria-label="素材与设定分区">
          <button type="button" aria-pressed={tab === 'materials'} onClick={() => setTab('materials')}>
            素材
          </button>
          <button type="button" aria-pressed={tab === 'entities'} onClick={() => setTab('entities')}>
            设定
          </button>
          {preview && !expanded && (
            <button type="button" aria-pressed={tab === 'source'} onClick={() => setTab('source')}>
              源片
            </button>
          )}
        </nav>
        {tab !== 'source' && (
          <button type="button" aria-label={expanded ? '收起管理器' : '展开管理器'} onClick={() => setExpanded((value) => !value)}>
            {expanded ? '收起' : '管理'}
          </button>
        )}
        {/* A press by a key counts no clicks. */}
        <button type="button" aria-label="关闭素材与设定" onClick={(event) => shut(event.detail === 0)}>
          ×
        </button>
      </header>
      {tab === 'source' ? (
        preview
      ) : tab === 'materials' ? (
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
              {importing ? `正在导入 ${importing.done}/${importing.total}` : importReport?.message}
              {!importing && focusMaterial && (
                <button type="button" onClick={() => setFocusMaterial(focusMaterial)}>
                  定位
                </button>
              )}
              {!importing && <Said text={importReport?.detail} />}
            </div>
          )}
          {canvasSources.length > 0 && !readOnly && (
            <div className="film-library-canvas">
              <span>画布结果</span>
              {canvasSources.map((source) => (
                <article key={source.asset} className="film-library-canvas-media">
                  <MediaPreview source={source} />
                  <b data-tip={source.name}>{source.name}</b>
                  <small>画布</small>
                  <button
                    type="button"
                    aria-label={`加入素材 ${source.name}`}
                    onClick={() => void addMaterials([{ ...materialOf(source, source.name), origin: '画布' }])}
                  >
                    加入素材
                  </button>
                </article>
              ))}
            </div>
          )}
          {expanded && projects.length > 0 && (
            <div className="film-library-projects">
              <label>
                其他项目
                <select
                  value={fromProject}
                  onChange={(event) => void chooseProject(event.target.value).catch(act.failed)}
                  aria-label="选择其他项目"
                >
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
                  <button type="button" disabled={readOnly} onClick={() => void adopt(source).catch(act.failed)}>
                    加入素材
                  </button>
                </article>
              ))}
            </div>
          )}
          <div className="film-library-list film-library-materials">
            {visible.map((material) => {
              const form = (editing.includes(material.id) || forms.has(material.id)) && forms.filled(material.id, materialDraft(material))
              const edit = (fields: Partial<MaterialDraft>) => {
                openForm(material.id)
                forms.fill(material.id, materialDraft(material), fields)
              }
              return (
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
                  {!readOnly && (
                    <button type="button" onClick={() => onUse(material.source)}>
                      {material.source.kind === 'audio' ? '添加音频' : (useLabel ?? '使用')}
                    </button>
                  )}
                  {onPreview && !expanded && (
                    <button
                      type="button"
                      className="film-library-preview"
                      aria-label={`选段 ${material.source.name}`}
                      data-tip="在源监视器设置出入点"
                      onClick={() => {
                        onPreview(material.source)
                        setTab('source')
                      }}
                    >
                      选段
                    </button>
                  )}
                  {expanded && !readOnly && (
                    <button type="button" aria-label={`编辑 ${material.source.name}`} onClick={() => openForm(material.id)}>
                      编辑
                    </button>
                  )}
                  {form && !readOnly && (
                    <form
                      className="film-library-material-edit"
                      onSubmit={(event) => {
                        event.preventDefault()
                        void saveMaterial(material.id)
                      }}
                    >
                      <input
                        value={form.name}
                        readOnly={saving}
                        onChange={(event) => edit({ name: event.target.value })}
                        aria-label={`${material.source.name} 名称`}
                        placeholder="名称"
                      />
                      <input
                        value={form.tags}
                        readOnly={saving}
                        onChange={(event) => edit({ tags: event.target.value })}
                        aria-label={`${material.source.name} 标签`}
                        placeholder="标签"
                      />
                      <input
                        value={form.collection}
                        readOnly={saving}
                        onChange={(event) => edit({ collection: event.target.value })}
                        aria-label={`${material.source.name} 合集`}
                        placeholder="合集"
                      />
                      <input
                        value={form.origin}
                        readOnly={saving}
                        onChange={(event) => edit({ origin: event.target.value })}
                        aria-label={`${material.source.name} 来源`}
                        placeholder="来源"
                      />
                      <span className="film-library-material-actions">
                        <button type="button" disabled={saving} onClick={() => void saveMaterial(material.id)}>
                          {saving ? '正在保存' : '保存'}
                        </button>
                        <button type="button" disabled={saving} onClick={() => closeForm(material.id)}>
                          取消
                        </button>
                        <button type="button" disabled={saving} onClick={() => setRemoving(material.id)}>
                          移出素材
                        </button>
                      </span>
                      {removing === material.id && (
                        <div className="film-library-material-remove" role="alert">
                          移出不会删除原文件或既有镜头
                          <button type="button" disabled={saving} onClick={() => void removeMaterial()}>
                            确认移出
                          </button>
                          <button type="button" disabled={saving} onClick={() => setRemoving(null)}>
                            取消
                          </button>
                        </div>
                      )}
                    </form>
                  )}
                </article>
              )
            })}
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
                void addEntity()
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
              <button type="button" onClick={() => void addEntity()}>
                添加
              </button>
            </form>
          )}
          {!readOnly && <ScriptPeople store={store} film={film} />}
          {added !== null && naming.length > 0 && !readOnly && (
            <div className="film-library-naming" role="status">
              <span>
                有 {naming.length} 个镜头提到{film.entities.find(({ id }) => id === added)?.name}
              </span>
              <button
                type="button"
                onClick={() => void commit((now) => withNamedShots(now, added)).then((saved) => saved && setAdded(null))}
              >
                全部加上
              </button>
              <button type="button" aria-label="忽略" onClick={() => setAdded(null)}>
                ×
              </button>
            </div>
          )}
          <div className="film-library-list">
            {film.entities.map((entity) => {
              const current = currentRevision(entity)
              const used = film.episodes.flatMap((item) => {
                const { shots } = item.story
                return item.shots
                  .filter(({ references }) => references.some((ref) => ref.entityId === entity.id && ref.revisionId === current.id))
                  .map(({ id }) => shots.findIndex((s) => s.id === id))
                  .toSorted((a, b) => (a < 0 ? shots.length : a) - (b < 0 ? shots.length : b))
                  .map((index) => {
                    const number = shots[index]?.number || (index >= 0 ? index + 1 : '已存档')
                    return (film.episodes.length > 1 ? item.name + ' · ' : '') + '镜头 ' + number
                  })
              })
              const frozen = isFrozen(film, store.state.doc.nodes, entity)
              const older = olderShots(film, entity.id)
              const assigned = shot?.references.find((reference) => reference.entityId === entity.id)
              const notice = settingUse(plan, entity, current.notes)
              const usableMaterials = film.materials.filter(
                ({ source }) => compatibleReference(entity, source) && !current.references.some((ref) => ref.asset === source.asset),
              )
              const usage = (
                <small data-tip={used.join('、')}>
                  {used.join('、')} · 版本 {entity.revisions.indexOf(current) + 1}
                </small>
              )
              return (
                <article key={entity.id} className="film-library-entity">
                  <AgentMark store={store} place={filmPiece(entity.id)} />
                  <header>
                    <b>{entity.name}</b>
                    <small>{kindName[entity.kind]}</small>
                    {lacksPicture(entity) && <em>缺图</em>}
                    {wrongReference(entity, current) && <em>参考类型不符</em>}
                  </header>
                  {!readOnly && older.open + older.others > 0 && (
                    <div className="film-library-naming" role="status">
                      {older.open > 0 && (
                        <>
                          <span>{older.open} 个镜头还在用旧版</span>
                          <button
                            type="button"
                            onClick={() => void commit((now) => withLatest(now, entity.id, { episodes: [film.activeEpisode] }))}
                          >
                            全部更新
                          </button>
                        </>
                      )}
                      <OlderElsewhere film={film} entity={entity} change={commit} />
                    </div>
                  )}
                  {current.references.map((source, index) => (
                    <div className="film-entity-ref" key={source.asset}>
                      {source.kind === 'image' ? (
                        <img alt={source.name} src={assetUrl(source.asset)} loading="lazy" />
                      ) : (
                        <audio aria-label={source.name} controls preload="none" src={assetUrl(source.asset)} />
                      )}
                      <span>{source.name}</span>
                      {takesPictures(entity) && current.references.length > 1 && index === 0 && <small>主图</small>}
                      {!readOnly && takesPictures(entity) && index > 0 && (
                        <button
                          type="button"
                          aria-label={`设为主图：${source.name}`}
                          onClick={() => void givePicture(store, entity, source)}
                        >
                          设为主图
                        </button>
                      )}
                      {!readOnly && !frozen && (
                        <button type="button" aria-label={`移除参考：${source.name}`} onClick={() => setReference(entity, source, false)}>
                          移除
                        </button>
                      )}
                    </div>
                  ))}
                  {readOnly ? (
                    <textarea value={current.notes} placeholder="说明" aria-label={`${entity.name} 说明`} disabled />
                  ) : (
                    <SettingNotes
                      entity={entity}
                      as="textarea"
                      frozen={frozen}
                      typed={typed[entity.id]}
                      type={(notes) => setTyped((now) => ({ ...now, [entity.id]: notes }))}
                      write={(notes) => save(withNotes(film, entity.id, notes))}
                      save={(notes) =>
                        void commit(withNotes(film, entity.id, notes, newId('rev'))).then(
                          (kept) =>
                            kept &&
                            setTyped(({ [entity.id]: was, ...others }) =>
                              was === undefined || was === notes ? others : { ...others, [entity.id]: was },
                            ),
                        )
                      }
                    >
                      <div>
                        {usage}
                        {frozen && <small>已有镜头使用，保存新版本后才能更换{takesPictures(entity) ? '图片' : '参考'}</small>}
                      </div>
                    </SettingNotes>
                  )}
                  {frozen && readOnly && <div className="film-library-frozen">{usage}</div>}
                  {!readOnly && !frozen && !isUnsaved(entity, typed[entity.id]) && takesPictures(entity) && (
                    <SettingPicture
                      store={store}
                      film={film}
                      entity={entity}
                      give={(source) => void commit((now) => withPicture(now, store.state.doc.nodes, entity.id, source, newId('rev')))}
                    />
                  )}
                  {!readOnly && !frozen && !takesPictures(entity) && usableMaterials.length > 0 && (
                    <details className="film-entity-available">
                      <summary>
                        添加{entity.kind === 'voice' ? '音频' : '参考图'} · {usableMaterials.length}
                      </summary>
                      {usableMaterials.map(({ id, source }) => (
                        <button
                          key={id}
                          type="button"
                          className="film-entity-ref"
                          aria-label={`添加${entity.kind === 'voice' ? '音频' : '图片'}：${source.name}`}
                          onClick={() => setReference(entity, source, true)}
                        >
                          {source.kind === 'image' && <img src={assetUrl(source.asset)} alt="" loading="lazy" />}
                          <span>{source.name}</span>
                          <span>＋</span>
                        </button>
                      ))}
                    </details>
                  )}
                  {expanded && (!frozen || current.avoid || current.variant) && (
                    <>
                      <input
                        value={current.avoid}
                        placeholder="避免项"
                        aria-label={`${entity.name} 避免项`}
                        disabled={readOnly || frozen}
                        onChange={(event) =>
                          save({
                            ...film,
                            entities: film.entities.map((item) =>
                              item.id === entity.id ? revised(item, { avoid: event.target.value }) : item,
                            ),
                          })
                        }
                      />
                      <input
                        value={current.variant}
                        placeholder="变体"
                        aria-label={`${entity.name} 变体`}
                        disabled={readOnly || frozen}
                        onChange={(event) =>
                          save({
                            ...film,
                            entities: film.entities.map((item) =>
                              item.id === entity.id ? revised(item, { variant: event.target.value }) : item,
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
                    </>
                  )}
                  {notice && <em role="status">{notice}</em>}
                  {shotId && (
                    <div className="film-library-assignment">
                      <span>{assigned ? (assigned.revisionId === entity.current ? '当前版本' : '旧版本') : '未用于此镜'}</span>
                      {(!assigned || assigned.revisionId === entity.current) && (
                        <button type="button" disabled={readOnly || !!assigned} onClick={() => assign(entity)}>
                          {assigned ? (notice ? '已选设定' : '已用于此镜') : '用于此镜'}
                        </button>
                      )}
                      {assigned && assigned.revisionId !== entity.current && (
                        <button type="button" disabled={readOnly} onClick={() => assign(entity, entity.current)}>
                          更新版本
                        </button>
                      )}
                      {assigned && !readOnly && (
                        <button type="button" aria-label={`从此镜移除「${entity.name}」`} onClick={() => assign(entity, null)}>
                          移除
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
