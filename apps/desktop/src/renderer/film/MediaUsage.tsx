import { equal } from '@picreation/core'
import { assetUrl } from '@picreation/kernel/shared/api'
import type { MediaEntry } from '@picreation/kernel/shared/filmCreation'
import { creationMedia, searchMedia } from '@picreation/kernel/shared/creationMedia'
import { lockText } from '@picreation/kernel/shared/editCut'
import { activeCut, activeEpisode, filmId, replaceEpisode, type Episode } from '@picreation/kernel/shared/film'
import { followCut, storedCut } from '@picreation/kernel/shared/followCut'
import { readImage, shownResult, type Offering } from '@picreation/kernel/shared/image'
import { stillOf } from '@picreation/kernel/shared/media'
import type { Worded } from '@picreation/kernel/shared/reason'
import { relinkCut } from '@picreation/kernel/shared/relink'
import { lengthText } from '@picreation/kernel/shared/shotLength'
import { shotVersions } from '@picreation/kernel/shared/shots'
import { cutSources, tied, type Cut, type FilmSource } from '@picreation/kernel/shared/timeline'
import { useLayoutEffect, useMemo, useState } from 'react'
import { wordsOf } from '../../shared/failure'
import { api } from '../bridge'
import { Said } from '../said'
import { holds, personOf, useStore, type Store } from '../store'
import { timecode } from './assemble'
import { importMaterial } from './Library'
import { useFilm, type FilmEditor } from './project'
import './mediaUsage.css'

interface Props {
  store: Store
  episode: Episode
  disabled: boolean
  missing: readonly string[]
  onSelect(id: string): void
  onRefresh(): void
}

const kinds = { image: '图片', video: '视频', audio: '音频' }
const tracks = { dialogue: '对白', ambience: '环境', effects: '音效', music: '配乐' }
const batch = 40
const label = (s: FilmSource) => `${s.name} · ${s.asset.slice(0, 8)}`

type Location = { id: string; key: string; version: string; title: string; fps: number; frame: number | undefined; current: boolean }

/** A version uses its own timebase. Excluded shots and unheard sounds have no playback position but still need their file. */
function locations(entry: MediaEntry, editor: Pick<FilmEditor, 'doc' | 'film'>, backend: Offering) {
  const byVersion = Map.groupBy(entry.uses, (use) => filmId('cut', use.episodeId, use.cutId))
  const rows: Location[] = []
  const asset = entry.source.asset
  for (const ep of editor.film.episodes) {
    const shots = new Map(ep.story.shots.map((shot) => [shot.id, shot.number]))
    for (const stored of ep.cuts) {
      const versionId = filmId('cut', ep.id, stored.id)
      const uses = byVersion.get(versionId)
      const times = new Map(uses?.map((use) => [use.item, use.frame]))
      const cut = followCut(editor.doc, ep, stored, backend)
      const version = [ep.name, cut.name, cut.language].filter(Boolean).join(' · ')
      const current = ep.id === editor.film.activeEpisode && cut.id === ep.activeCut
      const add = (id: string, title: string) =>
        rows.push({ id, key: `${versionId}/${id}`, version, title, current, fps: cut.fps, frame: times.get(id) })
      for (const clip of cut.clips) {
        if (clip.source?.asset !== asset) continue
        const shot = clip.shotId && shots.get(clip.shotId)
        add(clip.id, `${shot ? `镜头 ${shot}` : '画面'} · ${clip.name}`)
      }
      for (const layer of cut.overlays ?? []) if (layer.source.asset === asset) add(layer.id, `叠加 ${layer.lane} · ${layer.name}`)
      for (const sound of cut.sounds) {
        if (sound.source?.asset === asset || times.has(sound.id)) add(sound.id, `${tracks[sound.track]} · ${sound.source?.name ?? '原声'}`)
      }
      for (const cue of cut.captions) if (times.has(cue.id)) add(cue.id, `${cue.lane ? '标题' : '字幕'} · ${cue.text}`)
    }
  }
  return rows.sort(
    (a, b) =>
      Number(b.current) - Number(a.current) ||
      (a.version === b.version ? (a.frame ?? Infinity) - (b.frame ?? Infinity) : a.version.localeCompare(b.version)),
  )
}

/** A shot can still have the file as a previous take or a reference even when no cut plays it. */
function storyboardUses(asset: string, { doc, film }: Pick<FilmEditor, 'doc' | 'film'>) {
  const references = new Set<string>()
  for (const entity of film.entities) {
    for (const revision of entity.revisions) {
      if (revision.references.some((s) => s.asset === asset)) references.add(`${entity.id}/${revision.id}`)
    }
  }
  const rows: string[] = []
  for (const episode of film.episodes) {
    const pinned = new Set(
      episode.shots
        .filter((record) => record.references.some(({ entityId, revisionId }) => references.has(`${entityId}/${revisionId}`)))
        .map((record) => record.id),
    )
    for (const shot of episode.story.shots) {
      const linked = shot.imageIds.some((id) => {
        const card = readImage(doc.nodes[id])
        return card && shownResult(card)?.asset === asset
      })
      const labels: string[] = []
      if (linked || pinned.has(shot.id)) labels.push('分镜参考')
      for (const [index, version] of shotVersions(doc, shot.id).entries()) {
        if (version.source.asset !== asset && version.result.asset !== asset) continue
        const status = version.source.asset !== asset ? '原片' : version.inUse ? '使用中' : ''
        labels.push(`版本 ${index + 1}${status ? `（${status}）` : ''}`)
      }
      if (labels.length) rows.push(`${episode.name} · 镜头 ${shot.number} · ${labels.join('、')}`)
    }
  }
  return rows
}

function blocked(cut: Cut, asset: string) {
  const pictures = new Set<string>()
  for (const items of [cut.clips, cut.overlays ?? []]) {
    for (const clip of items) {
      if (clip.source?.asset !== asset) continue
      if (clip.protected) return `镜头「${clip.name}」已保护，请先解除保护`
      if (cut.locked.includes('picture')) return lockText('picture')
      pictures.add(clip.id)
    }
  }
  for (const sound of cut.sounds) {
    if (!cut.locked.includes(sound.track)) continue
    if (sound.source ? sound.source.asset === asset : pictures.has(tied(sound.start)![0])) return lockText(sound.track)
  }
}

/** The project index can still name a deleted file. Bypass the immutable preview cache without downloading the whole original. */
async function checkFile(source: FilmSource, signal: AbortSignal) {
  const response = await fetch(assetUrl(source.asset), { headers: { Range: 'bytes=0-0' }, cache: 'no-store', signal })
  await response.body?.cancel()
  if (!response.ok) throw new Error('无法读取所选素材的原件，请另选文件')
}

function Relink({
  store,
  editor,
  cut,
  target,
  choices,
  onDone,
}: {
  store: Store
  editor: FilmEditor
  cut: Cut
  target: FilmSource
  choices: MediaEntry[]
  onDone(message: string): void
}) {
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState('')
  const [file, setFile] = useState<File>()
  const [pending, setPending] = useState<{ request: AbortController; restore: boolean }>()
  const [error, setError] = useState<Worded>()
  useLayoutEffect(() => () => pending?.request.abort(), [pending])
  const reason = useMemo(() => blocked(cut, target.asset), [cut, target.asset])
  const remote = useStore(store, (s) => !!s.server)
  const { documentId, rev } = store.state
  const options = useMemo(() => {
    if (!query.trim()) return choices
    const sources = new Map(choices.map((entry) => [entry.ref, entry]))
    return searchMedia(choices, query).map(({ ref }) => sources.get(ref)!)
  }, [choices, query])
  const alternative = options.find((entry) => entry.ref === selected)?.source
  const reset = (ref = '', local?: File) => {
    setSelected(ref)
    setFile(local)
    setError(undefined)
  }
  const run = async (restore: boolean) => {
    if (pending || (!restore && (reason || (!file && !alternative)))) return
    const request = new AbortController()
    const { signal } = request
    const check = () => {
      signal.throwIfAborted()
      const state = store.state
      if (!holds(state, 'edit') || !state.online || state.documentId !== documentId || state.rev !== rev || !editor.isCurrent(editor.film))
        throw new Error('项目或剪辑已变更，请重新检查素材')
    }
    setPending({ request, restore })
    setError(undefined)
    try {
      check()
      if (restore) {
        const missing = await api.adoptAssets([target.asset])
        check()
        if (missing.length) throw new Error('其他项目中没有同一原件，请选择替换素材或本机文件')
        onDone(`已找回「${target.name}」原件`)
        return
      }
      const imported = file && (await importMaterial(file, signal))
      check()
      const source = imported?.source ?? alternative!
      const next = relinkCut(cut, target.asset, source)
      if (!imported) await checkFile(source, signal)
      check()
      if (next === cut) {
        onDone(`已恢复「${target.name}」原件`)
        return
      }
      const { film } = editor
      const episode = activeEpisode(film)
      const cuts = episode.cuts.map((version) => (version.id === cut.id ? storedCut(next) : version))
      const edited = replaceEpisode(film, { ...episode, cuts })
      if (imported && !film.materials.some((m) => m.source.asset === source.asset)) edited.materials = [...film.materials, imported]
      if (!(await editor.change(edited)) || !(await editor.flush())) throw new Error('剪辑未保存，请检查项目后重试')
      if (store.state.documentId === documentId && editor.isCurrent(edited)) onDone(`已将本版「${target.name}」重连到「${source.name}」`)
    } catch (cause) {
      if (!signal.aborted) setError(wordsOf(cause, '无法重连素材，请重试'))
    } finally {
      if (!signal.aborted) setPending(undefined)
    }
  }
  return (
    <div className="film-relink">
      <div className="film-export-actions">
        <strong>原件缺失</strong>
        <button type="button" className="film-tool" disabled={!!pending} onClick={() => void run(true)}>
          从其他项目找回原件
        </button>
      </div>
      {reason ? (
        <p className="film-export-warning">{reason}</p>
      ) : (
        <>
          <p className="film-export-note">重连会替换「{cut.name}」中这份素材的所有引用，保留剪辑位置和时长，不改其他版本。</p>
          <fieldset className="film-export-actions" disabled={!!pending}>
            {choices.length > 0 && (
              <>
                <input
                  type="search"
                  aria-label="搜索替换素材"
                  placeholder="搜索项目中的替换素材"
                  value={query}
                  maxLength={4000}
                  onChange={(event) => {
                    setQuery(event.target.value)
                    reset()
                  }}
                />
                <select aria-label="替换素材" value={selected} onChange={(event) => reset(event.target.value)}>
                  <option value="">{options.length ? `选择项目${kinds[target.kind]}` : '未找到匹配素材'}</option>
                  {options.map(({ ref, source }) => (
                    <option value={ref} key={ref}>
                      {label(source)}
                      {source.duration && ` · ${lengthText(source.duration)}`}
                    </option>
                  ))}
                </select>
              </>
            )}
            <label className="film-tool film-usage-file">
              选择本机文件
              <input
                type="file"
                accept={`${target.kind}/*`}
                aria-label="选择本机文件"
                onChange={(event) => {
                  const picked = event.currentTarget.files?.[0]
                  event.currentTarget.value = ''
                  if (!picked) return
                  reset()
                  if (!picked.type.startsWith(`${target.kind}/`)) setError({ message: `请选择${kinds[target.kind]}文件` })
                  else setFile(picked)
                }}
              />
            </label>
          </fieldset>
          {file && (
            <p className="film-export-note">
              {file.name} · {remote ? '确认后会将完整文件上传至项目服务器' : '确认后导入当前项目'}
            </p>
          )}
          {!pending && (alternative || file) && (
            <div className="film-export-actions">
              <button type="button" className="primary" onClick={() => void run(false)}>
                {file ? (remote ? '上传并重连' : '导入并重连') : '确认重连'}
              </button>
              <button type="button" className="film-tool" onClick={() => reset()}>
                取消
              </button>
            </div>
          )}
        </>
      )}
      {pending && (
        <div className="film-export-actions" role="status">
          {pending.restore ? '正在查找原件，找到后会自动恢复…' : '正在检查并重连…'}
          <button
            type="button"
            className="film-tool"
            onClick={() => {
              pending.request.abort()
              setPending(undefined)
              reset()
            }}
          >
            {pending.restore ? '停止等待' : '取消重连'}
          </button>
        </div>
      )}
      {error && (
        <div className="film-export-errors" role="alert">
          {error.message}
          <Said text={error.detail} />
        </div>
      )}
    </div>
  )
}

export function MediaUsage({ store, episode, disabled, missing, onSelect, onRefresh }: Props) {
  const editor = useFilm(store)
  const backend = useStore(store, (s) => s.backend)
  const mayEdit = useStore(store, (s) => s.online && holds(s, 'edit'))
  const rev = useStore(store, (s) => s.rev)
  const person = useStore(store, personOf)
  const { doc, film } = editor
  const stored = activeCut(episode)
  const cut = useMemo(() => followCut(doc, episode, stored, backend), [doc, episode, stored, backend])
  const editable =
    !disabled &&
    mayEdit &&
    editor.status === 'saved' &&
    !editor.closed.has(filmId('cut', episode.id, cut.id)) &&
    film.activeEpisode === episode.id &&
    equal(activeCut(activeEpisode(film)), stored)
  const media = useMemo(() => creationMedia(doc, film, backend), [doc, film, backend])
  const here = useMemo(() => new Set(cutSources(cut).map((source) => source.asset)), [cut])
  const absent = useMemo(() => new Set(missing), [missing])
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<'all' | 'current' | 'missing'>('all')
  const [selected, setSelected] = useState<string>()
  const [limit, setLimit] = useState(batch)
  const [notice, setNotice] = useState('')
  const entries = useMemo(() => new Map(media.map((entry) => [entry.ref, entry])), [media])
  const rows = useMemo(() => {
    const matches = searchMedia(media, query).map(({ ref, reason }) => ({ entry: entries.get(ref)!, reason }))
    const rank = ({ entry: { source } }: (typeof matches)[number]) => (absent.has(source.asset) ? 2 : here.has(source.asset) ? 1 : 0)
    return matches.filter((match) => scope === 'all' || rank(match) >= (scope === 'current' ? 1 : 2)).sort((a, b) => rank(b) - rank(a))
  }, [media, entries, query, scope, here, absent])
  const active = rows.find(({ entry }) =>
    selected === undefined ? absent.has(entry.source.asset) : entry.source.asset === selected,
  )?.entry
  const trace = useMemo(() => (active ? locations(active, { doc, film }, backend) : []), [active, doc, film, backend])
  const board = useMemo(() => (active ? storyboardUses(active.source.asset, { doc, film }) : []), [active, doc, film])
  const choices = useMemo(
    () =>
      active && absent.has(active.source.asset)
        ? media.filter(({ source }) => source.kind === active.source.kind && !absent.has(source.asset))
        : [],
    [active, absent, media],
  )
  const choose = (scope: 'all' | 'current' | 'missing') => {
    setScope(scope)
    setSelected(undefined)
    setLimit(batch)
  }
  const done = (message: string) => {
    setNotice(message)
    setSelected(undefined)
    onRefresh()
  }
  return (
    <section className="film-usage" aria-label="素材使用情况">
      <div className="film-export-actions">
        <input
          type="search"
          aria-label="搜索素材使用情况"
          placeholder="素材名、镜号、剪辑版或对白"
          maxLength={4000}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            choose(scope)
          }}
        />
        <div className="film-export-actions" role="group" aria-label="素材范围">
          <button className="film-tool" type="button" aria-pressed={scope === 'all'} onClick={() => choose('all')}>
            项目 {media.length}
          </button>
          <button className="film-tool" type="button" aria-pressed={scope === 'current'} onClick={() => choose('current')}>
            本版 {here.size}
          </button>
          <button className="film-tool" type="button" aria-pressed={scope === 'missing'} onClick={() => choose('missing')}>
            本版缺失 {absent.size}
          </button>
        </div>
      </div>
      {notice && (
        <p className="film-export-ok" role="status">
          {notice}
        </p>
      )}
      {editor.error && (
        <div className="film-export-errors" role="alert">
          {editor.error}
          <Said text={editor.detail} />
        </div>
      )}
      {!rows.length && (
        <p className="film-export-note">
          {query.trim() ? '未找到匹配素材' : scope === 'missing' ? (disabled ? '暂无检查结果' : '本版没有缺失的原件') : '没有可追溯的素材'}
        </p>
      )}
      <ul aria-label="项目素材引用">
        {rows.slice(0, limit).map(({ entry, reason }) => {
          const { source } = entry
          const missingHere = absent.has(source.asset)
          const still = !missingHere && stillOf(source)
          const expanded = active === entry
          return (
            <li key={entry.ref}>
              <button
                type="button"
                className="film-usage-summary"
                aria-expanded={expanded}
                aria-label={`查看引用 ${label(source)}`}
                onClick={() => setSelected(expanded ? '' : source.asset)}
              >
                {still ? <img src={assetUrl(still)} alt="" loading="lazy" /> : <span>{kinds[source.kind]}</span>}
                <span>
                  <strong>{source.name}</strong>
                  <small>
                    {kinds[source.kind]} · {source.asset.slice(0, 8)}
                    {source.duration && ` · ${lengthText(source.duration)}`}
                    {query && ` · ${reason}`}
                  </small>
                </span>
                <span className={missingHere ? 'film-export-warning' : 'film-export-note'}>
                  {missingHere ? '缺失 · 重连' : here.has(source.asset) ? '本版使用' : '查看引用'}
                </span>
              </button>
              {expanded && (
                <div className="film-usage-detail">
                  {missingHere && editable && (
                    <Relink
                      key={JSON.stringify([person, store.state.documentId, episode.id, cut.id, rev])}
                      store={store}
                      editor={editor}
                      cut={cut}
                      target={source}
                      choices={choices}
                      onDone={done}
                    />
                  )}
                  {board.length > 0 && <p className="film-export-note">{board.join('；')}</p>}
                  {!trace.length && <p className="film-export-note">尚未用于剪辑 · {reason}</p>}
                  {trace.map(({ id, key, version, title, frame, fps, current }) => (
                    <div key={key} className="film-usage-position">
                      <span>
                        <strong>{version}</strong>
                        <small>{title}</small>
                      </span>
                      {frame === undefined ? (
                        <span>未播放</span>
                      ) : (
                        <time>
                          {timecode(frame, fps)} · 第 {frame} 帧
                        </time>
                      )}
                      {current && frame !== undefined && (
                        <button
                          className="film-tool"
                          type="button"
                          disabled={disabled}
                          aria-label={`定位 ${title} 第 ${frame} 帧`}
                          onClick={() => onSelect(id)}
                        >
                          定位
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </li>
          )
        })}
      </ul>
      {rows.length > limit && (
        <button type="button" className="film-tool" onClick={() => setLimit(limit + batch)}>
          显示更多素材
        </button>
      )}
    </section>
  )
}
