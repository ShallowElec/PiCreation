import { equal } from '@picreation/core'
import { assetUrl } from '@picreation/kernel/shared/api'
import { editCut, type EditAction } from '@picreation/kernel/shared/editCut'
import { activeCut, activeEpisode, filmId, replaceEpisode, reviewFrame, type Episode } from '@picreation/kernel/shared/film'
import { boardOf, followCut, storedCut, takeShots } from '@picreation/kernel/shared/followCut'
import { shotVersions } from '@picreation/kernel/shared/shots'
import {
  framesLeft,
  laidOut,
  ownSounds,
  pictureLength,
  playedCut,
  sourceSchema,
  tied,
  type Cut,
  type DrawnSound,
  type FilmClip,
  type FilmSource,
  type StoredCut,
} from '@picreation/kernel/shared/timeline'
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent, type DragEvent } from 'react'
import { redo, undo } from '../actions'
import { api, randomId } from '../bridge'
import { BillingPills } from '../chrome/BillingPill'
import { WorkspaceTabs } from '../chrome/TopClusters'
import * as icon from '../icons'
import { holds, useStore, type Store, type Workspace } from '../store'
import { toast } from '../toast'
import { Ring } from '../ui/meters'
import { changeRate, makePicture, timecode } from './assemble'
import { ExportDialog, OTHERS_EXPORT } from './ExportDialog'
import { exportUnderWay } from './exports'
import { Inspector } from './Inspector'
import { ImportCaptions } from './ImportCaptions'
import { Library } from './Library'
import { Monitor } from './Monitor'
import { elapsedFrames, shotToShow, visualSlices } from './playback'
import { useFilm, type FilmEditor } from './project'
import { Episodes, SaveProblem } from './ProjectTools'
import { Timeline } from './Timeline'
import { Versions } from './Versions'
import './workspace.css'

type Panel = 'inspector' | 'versions' | 'settings'
const audioUrl = (s: FilmSource) => assetUrl(s.asset)
const positions = new WeakMap<Store, Map<string, number>>()
const message = (e: unknown) => toast(e instanceof Error && /\p{Script=Han}/u.test(e.message) ? e.message : '无法编辑片段')
const sizes = [
  [1920, 1080],
  [1080, 1920],
  [1080, 1080],
  [1280, 720],
  [720, 1280],
  [3840, 2160],
] as const

export function FilmWorkspace({ store }: { store: Store }) {
  const editor = useFilm(store)
  const documentId = useStore(store, (s) => s.documentId)
  return <EpisodeWorkspace key={documentId + '-' + activeEpisode(editor.film).id} editor={editor} store={store} />
}

/** 导出, which while an export is under way shows how far it is, or that it waits, and opens on it. Each percent draws this alone again. */
function ExportButton({ store, readOnly, empty, onOpen }: { store: Store; readOnly: boolean; empty: boolean; onOpen(): void }) {
  const job = useStore(store, exportUnderWay)
  if (job?.state === 'queued')
    return (
      <button className="film-export-button" type="button" data-tip={`排队中：${OTHERS_EXPORT}`} onClick={onOpen}>
        排队中
      </button>
    )
  if (job)
    return (
      <button
        className="film-export-button"
        type="button"
        aria-label={`正在导出 ${job.progress}%`}
        data-tip={`正在导出「${job.cut}」`}
        onClick={onOpen}
      >
        <Ring value={job.progress} max={100} />
        {job.progress}%
      </button>
    )
  if (readOnly) return null
  return (
    <button className="film-export-button" type="button" disabled={empty} onClick={onOpen}>
      <icon.Download />
      导出
    </button>
  )
}

/**
 * The clips' own sounds that nothing is heard of. Whether a video has a sound the kernel is asked, if one may, until it knows:
 * it needs an FFmpeg for that, and downloads none because a cut is open.
 */
function useSilent(cut: Cut, mayAsk: boolean): string[] {
  const [heard, setHeard] = useState<Record<string, boolean>>({})
  const asked = useRef(new Set<string>())
  const own = useMemo(() => ownSounds(cut), [cut])
  useEffect(() => {
    if (!mayAsk) return
    for (const asset of new Set(own.flatMap(({ source }) => source?.asset ?? []))) {
      if (asked.current.has(asset)) continue
      asked.current.add(asset)
      api.filmHasSound(asset).then(
        (sound) => {
          if (sound === null) asked.current.delete(asset)
          else setHeard((known) => ({ ...known, [asset]: sound }))
        },
        // A video that cannot be read goes unmarked here, and an export names it.
        () => undefined,
      )
    }
  }, [own, mayAsk])
  return own.flatMap(({ id, source }) => (!source || heard[source.asset] === false ? id : []))
}

function EpisodeWorkspace({ store, editor }: { store: Store; editor: FilmEditor }) {
  const { film } = editor
  const episode = activeEpisode(film)
  const { story } = episode
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const seen = useCallback((cut: StoredCut) => followCut(doc, episode, cut, backend), [doc, episode, backend])
  const stored = activeCut(episode)
  const cut = useMemo(() => seen(stored), [seen, stored])
  const board = useMemo(() => boardOf(episode, cut), [episode, cut])
  const project = useStore(store, (s) => s.project)
  const author = useStore(store, (s) => s.principal.name)
  const own = useStore(store, (s) => holds(s, 'own'))
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayTranscribe = useStore(store, (s) => !s.server && holds(s, 'own') && holds(s, 'run') && holds(s, 'edit'))
  const readOnly = !mayEdit || editor.closed.has(filmId('cut', episode.id, cut.id))
  const [selected, setSelected] = useState<string>()
  const [panel, setPanel] = useState<Panel>()
  const [library, setLibrary] = useState(false)
  const [dropTarget, setDropTarget] = useState<string>()
  const [ripple, setRipple] = useState(false)
  const exporting = useStore(store, (s) => s.exportDialog !== null && !s.exportDialog.record)
  const [playing, setPlaying] = useState(false)
  const [reverse, setReverse] = useState(false)
  const [height, setHeight] = useState(32)
  const [markers, setMarkers] = useState<{ start?: number; end?: number }>({})
  const length = pictureLength(cut)
  const played = useMemo(() => playedCut(cut), [cut])
  const silent = useSilent(cut, mayEdit)
  const ranges = useMemo(() => visualSlices(played), [played])
  const key = store.state.documentId + '-' + episode.id
  const [opened] = useState(() => {
    const shot = store.state.focusShot
    const start = ranges.find((s) => s.clip.shotId && s.clip.shotId === shot)?.start
    return { shot, frame: start ?? positions.get(store)?.get(key) ?? 0 }
  })
  const [frame, setFrame] = useState(opened.frame)
  // The shot is asked for once: an episode opened again has its playhead where it was left.
  useEffect(() => store.set({ focusShot: undefined }), [store])
  const range = ranges.find((s) => s.start <= frame && frame < s.end)
  const pause = useCallback(() => {
    setPlaying(false)
    setReverse(false)
  }, [])
  const seek = useCallback(
    (value: number) => {
      pause()
      setFrame(Math.min(length, Math.max(0, value)))
    },
    [length, pause],
  )
  useEffect(() => {
    const saved = positions.get(store) ?? new Map<string, number>()
    saved.set(key, frame)
    positions.set(store, saved)
  }, [store, key, frame])
  useEffect(() => {
    pause()
    setFrame((f) => Math.min(f, length))
    setMarkers({})
  }, [length, cut.id, key, pause])
  useEffect(() => {
    if (!reverse) return
    let request = 0
    const start = performance.now()
    const initial = positions.get(store)?.get(key) ?? 0
    const tick = (now: number) => {
      const f = initial - elapsedFrames(start, now, cut.fps)
      setFrame(Math.max(0, f))
      if (f > 0) request = requestAnimationFrame(tick)
      else setReverse(false)
    }
    request = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(request)
  }, [reverse, key, store, cut.fps])
  const play = () => {
    if (playing || reverse) pause()
    else if (length) {
      if (frame >= length) setFrame(0)
      setPlaying(true)
    }
  }

  const changeEpisode = (next: Episode) => {
    pause()
    if (next.activeCut !== episode.activeCut) {
      const to = seen(activeCut(next))
      setSelected(undefined)
      setFrame(Math.min(pictureLength(to), Math.round((frame * to.fps) / cut.fps)))
    }
    return editor.change(replaceEpisode(film, next))
  }
  const update = (next: Cut) => {
    if (readOnly || equal(next, cut)) return
    if (next.fps !== cut.fps) setFrame(Math.round((frame * next.fps) / cut.fps))
    void changeEpisode({ ...episode, cuts: episode.cuts.map((c) => (c === stored ? storedCut(next) : c)) })
  }
  const edit = (action: EditAction) => {
    try {
      update(editCut(cut, action))
      if (action.type === 'addSound') {
        setSelected(action.sound.id)
        seek(action.sound.start)
      }
      return true
    } catch (error) {
      message(error)
      return false
    }
  }
  const jump = (id: string | undefined) => {
    setSelected(id)
    setPanel(id ? 'inspector' : undefined)
    if (!id) return
    const { sounds, captions } = laidOut(cut)
    const match = ranges.find((s) => s.clip.id === id) ?? (sounds.get(id) ?? captions.get(id))?.drawn
    if (match) seek(match.start)
  }
  const toggle = (section: Panel) => {
    setPanel(panel === section ? undefined : section)
  }
  const saveAs = () => {
    if (readOnly) return
    const copy = storedCut({ ...cut, id: randomId(), name: '剪辑 ' + (episode.cuts.length + 1) })
    void changeEpisode({ ...episode, cuts: [...episode.cuts, copy], activeCut: copy.id })
    setPanel('versions')
  }
  const assemble = (shots: { id: string }[]) => {
    try {
      const ids = shots.map(({ id }) => id)
      update(takeShots(doc, episode, cut, backend, ids))
    } catch (error) {
      message(error)
    }
  }
  const add = (source: FilmSource, target = selected, useDuration = ripple) => {
    if (readOnly) return
    if (source.kind === 'audio') {
      if (!source.duration) {
        toast('无法读取声音时长')
        return
      }
      const track = (['dialogue', 'ambience', 'effects', 'music'] as const).find(
        (t) =>
          !cut.locked.includes(t) &&
          !played.sounds.some((s) => s.track === t && s.start < frame + source.duration! * cut.fps && s.start + s.frames > frame),
      )
      if (!track) {
        toast('当前时间没有可用音轨')
        return
      }
      const sound = {
        id: randomId(),
        source,
        track,
        start: frame,
        inFrame: 0,
        frames: Math.max(1, framesLeft({ source, inFrame: 0 }, cut.fps)),
        volume: 1,
        fadeIn: 0,
        fadeOut: 0,
      }
      edit({ type: 'addSound', sound })
    } else {
      if (cut.locked.includes('picture')) {
        toast('画面轨已锁定')
        return
      }
      const chosenClip = cut.clips.find((c) => c.id === target)
      if (chosenClip) {
        if (!edit({ type: 'replaceTake', clip: chosenClip.id, source, ...(useDuration ? { ripple: true } : {}) })) return
        jump(chosenClip.id)
      } else {
        const clip = makePicture(cut.fps, source)
        update({ ...cut, clips: [...cut.clips, clip] })
        setSelected(clip.id)
        setFrame(length)
      }
    }
    setPanel('inspector')
  }
  const next = (clips: readonly FilmClip[]) => {
    const at = clips.findIndex((c) => c.id === selected)
    jump(clips[(at + 1) % clips.length]?.id)
  }
  const replace = () => {
    const id = chosen?.id ?? range?.clip.id
    if (id) jump(id)
    setLibrary(true)
  }
  const dropEvents = (monitor: boolean) => {
    const target = (e: DragEvent<HTMLElement>) =>
      monitor ? range?.clip.id : (e.target as Element).closest<HTMLElement>('[data-film-clip]')?.dataset.filmClip
    return {
      onDragOver(e: DragEvent<HTMLElement>) {
        if (readOnly || !e.dataTransfer.types.includes('application/x-picreation-media')) return
        e.preventDefault()
        setDropTarget(target(e) ?? 'append')
      },
      onDragLeave(e: DragEvent<HTMLElement>) {
        if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setDropTarget(undefined)
      },
      onDrop(e: DragEvent<HTMLElement>) {
        setDropTarget(undefined)
        const data = e.dataTransfer.getData('application/x-picreation-media')
        if (!data) return
        e.preventDefault()
        const source = film.materials.find((m) => JSON.stringify(m.source) === data)?.source
        if (source && sourceSchema.safeParse(source).success) add(source, target(e) ?? '', e.shiftKey || ripple)
      },
    }
  }
  const detachAudio = async (clip: FilmClip) => {
    if (readOnly || !(await editor.flush())) throw new Error('请先保存剪辑')
    if (!(await api.filmHasSound(clip.source!.asset, true))) throw new Error('视频没有原声')
    if (!editor.isCurrent(film)) throw new Error('剪辑已变更，请重试')
    const next = editCut(cut, { type: 'detachAudio', clip: clip.id, nextId: randomId() })
    update(next)
    setSelected(next.sounds.find(({ source, start }) => !source && tied(start)?.[0] === clip.id)!.id)
  }
  const transcribe = async (sound: DrawnSound, language: 'auto' | 'zh' | 'en', signal: AbortSignal) => {
    if (!mayTranscribe || readOnly || !(await editor.flush())) throw new Error('请先保存剪辑')
    signal.throwIfAborted()
    if (!editor.isCurrent(film)) throw new Error('剪辑已更改')
    const job = randomId()
    const cancel = () => void api.cancelFilm(job).catch((reason: unknown) => message(reason))
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const value = await api.transcribeFilmSound(
        { documentId: store.state.documentId, episodeId: episode.id, cut: stored, soundId: sound.id, language },
        job,
      )
      signal.throwIfAborted()
      if (!editor.isCurrent(film)) throw new Error('剪辑已更改，请重新转写')
      return value
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
  const addCaption = () => {
    const start = markers.start ?? frame
    const end = markers.end ?? Math.min(start + cut.fps * 2, length)
    if (start >= end || cut.locked.includes('captions')) {
      toast(cut.locked.includes('captions') ? '字幕轨已锁定' : '请在画面范围内添加字幕')
      return
    }
    // A blank field stays in the inspector until the author types. It cannot be exported as an empty subtitle.
    const caption = { id: randomId(), text: '', start, frames: end - start, review: true }
    update({ ...cut, captions: [...cut.captions, caption] })
    setSelected(caption.id)
    setPanel('inspector')
  }
  const split = () => {
    if (!range || frame === range.start) {
      toast('请将播放头移到镜头内')
      return
    }
    const nextId = randomId()
    edit({ type: 'split', clip: range.clip.id, at: frame - range.start, nextId })
    setSelected(nextId)
  }
  const go = async (next: Workspace, shot?: string | null, home = false) => {
    pause()
    if (await editor.flush()) store.set({ workspace: next, storyAt: null, focusShot: shot ?? null, home, exportDialog: null })
  }
  const travel = async (direction: 'undo' | 'redo') => {
    pause()
    if (await editor.flush()) await (direction === 'undo' ? undo(store) : redo(store))
  }
  const cutPoint = (forward: boolean) => {
    const points = ranges.map((s) => s.start)
    seek(forward ? (points.find((at) => at > frame) ?? length) : (points.reverse().find((at) => at < frame) ?? 0))
  }
  const showExport = async () => {
    pause()
    // What is under way is of the cut as it was saved then.
    if (exportUnderWay(store.state) || (await editor.flush())) store.set({ exportDialog: {} })
  }

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (
        store.state.exportDialog ||
        store.state.place.place !== 'canvas' ||
        e.defaultPrevented ||
        e.isComposing ||
        (e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable=true],[role=dialog]'))
      )
        return
      const key = e.key.toLowerCase()
      if (e.ctrlKey || e.metaKey) {
        if (key === 's' && e.shiftKey) saveAs()
        else if (key === 'z' && !readOnly) void travel(e.shiftKey ? 'redo' : 'undo')
        else return
      } else if (key === 'escape') {
        if (panel) setPanel(undefined)
        else setLibrary(false)
        pause()
      } else if (key === ' ' && !(e.target instanceof HTMLButtonElement)) play()
      else if (key === 'j') {
        setPlaying(false)
        setReverse(true)
      } else if (key === 'k') pause()
      else if (key === 'l') {
        setReverse(false)
        if (frame >= length) setFrame(0)
        setPlaying(true)
      } else if (key === 'arrowleft' || key === 'arrowright') seek(frame + (key === 'arrowleft' ? -1 : 1))
      else if (key === 'arrowup' || key === 'arrowdown') cutPoint(key === 'arrowdown')
      else if (key === 'i') setMarkers((m) => ({ ...m, start: frame }))
      else if (key === 'o') setMarkers((m) => ({ ...m, end: Math.min(frame + 1, length) }))
      else if (key === 'c' && !readOnly) split()
      else if (key === 'b') setLibrary(!library)
      else if (key === 'r' && !readOnly) replace()
      else if (key === 'v') setPanel(undefined)
      else if ((key === '[' || key === ']') && !readOnly && range && frame > range.start) {
        if (key === ']') edit({ type: 'rippleTrim', clip: range.clip.id, frames: frame - range.start })
        else if (edit({ type: 'trimStart', clip: range.clip.id, frames: range.end - frame })) seek(range.start)
      } else return
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown', handler, true)
    return () => window.removeEventListener('keydown', handler, true)
  })
  const resize = (event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const chosen = cut.clips.find((c) => c.id === selected)
  const shot = shotToShow(opened, frame, chosen, range?.clip)
  const placeholders = cut.clips.filter((c) => !c.excluded && !c.source)
  const reviewCount = episode.reviews.filter((r) => r.cutId === cut.id && r.status === 'open').length
  return (
    <main className="film-workspace" aria-label="剪辑" onDragEnd={() => setDropTarget(undefined)}>
      <header className="story-topbar">
        <div className="story-topbar-left">
          {own && (
            <button type="button" className="project-home" onClick={() => void go('canvas', shot, true)}>
              <icon.Back />
              项目
            </button>
          )}
          <span className="story-project-name">{project.name}</span>
          <Episodes editor={editor} readonly={!mayEdit} />
          <span className="film-save">
            {!mayEdit ? '仅查看' : editor.status === 'saved' ? '已保存' : editor.status === 'saving' ? '正在保存' : '未保存'}
          </span>
        </div>
        <WorkspaceTabs
          active="edit"
          onSelect={(next) => {
            if (next !== 'edit') void go(next, shot)
          }}
        />
        <div className="story-topbar-right">
          <BillingPills store={store} />
          <button className="film-tool" type="button" aria-pressed={panel === 'versions'} onClick={() => toggle('versions')}>
            版本与审阅{reviewCount > 0 && <b>{reviewCount}</b>}
          </button>
          {own && <ExportButton store={store} readOnly={readOnly} empty={!length} onOpen={() => void showExport()} />}
        </div>
      </header>
      <SaveProblem editor={editor} />
      <div className="film-upper">
        {library && (
          <Library
            store={store}
            film={film}
            onChange={editor.change}
            readOnly={!mayEdit}
            useLabel={chosen ? (chosen.source ? '替换画面' : '填入镜头') : '追加到末尾'}
            onUse={(source) => add(source)}
            onClose={() => setLibrary(false)}
            {...(chosen?.shotId ? { shotId: chosen.shotId } : {})}
          />
        )}
        <section className="film-program">
          <div className="film-commandbar">
            <button type="button" className="film-tool" aria-pressed={library} onClick={() => setLibrary(!library)}>
              <icon.Folder />
              素材
            </button>
            <select
              aria-label="剪辑版本"
              value={cut.id}
              onChange={(e) => {
                void changeEpisode({ ...episode, activeCut: e.target.value })
                setSelected(undefined)
              }}
            >
              {episode.cuts.map((c) => (
                <option value={c.id} key={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            {!readOnly && (
              <button type="button" className="film-tool" aria-label="另存版本" data-tip="另存版本" onClick={saveAs}>
                <icon.Copy />
              </button>
            )}
            {board.lacking.length > 0 && length > 0 && !readOnly && (
              <button type="button" className="film-tool" onClick={() => assemble(board.lacking)}>
                添加 {board.lacking.length} 镜
              </button>
            )}
            {board.gone.length > 0 && !readOnly && (
              <button type="button" className="film-tool film-alert" data-tip="定位下一个已删除的镜头" onClick={() => next(board.gone)}>
                {board.gone.length} 镜已删除
              </button>
            )}
            {placeholders.length > 0 && (
              <button
                type="button"
                className="film-tool film-alert"
                aria-label={placeholders.length + ' 镜待补画面'}
                data-tip="定位下一个缺少画面的镜头"
                onClick={() => next(placeholders)}
              >
                {placeholders.length} 镜待补画面
              </button>
            )}
            {library && chosen && !readOnly && (
              <select aria-label="替换时长" value={ripple ? 'ripple' : 'keep'} onChange={(e) => setRipple(e.target.value === 'ripple')}>
                <option value="keep">保持时长</option>
                <option value="ripple">波纹替换</option>
              </select>
            )}
            <span className="film-spacer" />
            <button
              type="button"
              className="film-tool"
              aria-label="剪辑设置"
              aria-pressed={panel === 'settings'}
              onClick={() => toggle('settings')}
            >
              {cut.width} × {cut.height} · {cut.fps} fps <icon.Settings />
            </button>
          </div>
          <div className="film-monitor-wrap" {...dropEvents(true)}>
            {dropTarget && (
              <span className="film-drop">{dropTarget === 'append' ? '追加到末尾' : ripple ? '波纹替换' : '替换画面 · 保持时长'}</span>
            )}
            {range && !range.clip.source && !readOnly && !playing && !reverse && !dropTarget && (
              <div className="film-fill">
                <button
                  type="button"
                  className="film-tool"
                  onClick={() => {
                    jump(range.clip.id)
                    setLibrary(true)
                  }}
                >
                  选择画面
                </button>
                {range.clip.shotId && (
                  <button type="button" className="film-tool" onClick={() => void go('board', range.clip.shotId)}>
                    查看分镜
                  </button>
                )}
              </div>
            )}
            {length ? (
              <Monitor cut={played} frame={Math.min(frame, length - 1)} playing={playing} onSeek={setFrame} onPause={pause} />
            ) : (
              <div className="film-start">
                <icon.Film />
                <h2>{story.shots.length ? '从分镜开始剪辑' : '添加画面'}</h2>
                {!readOnly && (
                  <div>
                    {story.shots.length > 0 ? (
                      <button type="button" className="film-export-button" onClick={() => assemble(story.shots)}>
                        添加 {story.shots.length} 个镜头
                      </button>
                    ) : (
                      <button type="button" className="film-export-button" onClick={() => setLibrary(true)}>
                        导入素材
                      </button>
                    )}
                    <button type="button" className="film-tool" onClick={() => void go('board')}>
                      查看分镜
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
          <div className="film-transport">
            <span className="film-clock">
              {timecode(frame, cut.fps)} <small>/ {timecode(length, cut.fps)}</small>
            </span>
            <div>
              <button type="button" className="film-tool" aria-label="上一个切点" onClick={() => cutPoint(false)}>
                <icon.ArrowBack />
              </button>
              <button
                type="button"
                className="film-tool play"
                aria-label={playing || reverse ? '暂停' : '播放'}
                disabled={!length}
                onClick={play}
              >
                <icon.Play playing={playing || reverse} />
              </button>
              <button type="button" className="film-tool" aria-label="下一个切点" onClick={() => cutPoint(true)}>
                <icon.ArrowForward />
              </button>
            </div>
            <div className="film-edit-tools">
              {(markers.start !== undefined || markers.end !== undefined) && (
                <button type="button" className="film-tool" onClick={() => setMarkers({})}>
                  {timecode(markers.start ?? 0, cut.fps)} – {timecode(markers.end ?? length, cut.fps)} ×
                </button>
              )}
            </div>
          </div>
        </section>
        {panel === 'inspector' && selected && (
          <>
            <Inspector
              cut={cut}
              selected={selected}
              onChange={update}
              onEdit={edit}
              readOnly={readOnly}
              onShot={(id) => void go('board', id)}
              onClose={() => setPanel(undefined)}
              versions={chosen?.shotId ? shotVersions(doc, chosen.shotId) : []}
              soundSources={film.materials.map((material) => material.source)}
              onDetachAudio={detachAudio}
              silent={silent}
              {...(mayTranscribe ? { onTranscribe: transcribe } : {})}
            />
          </>
        )}
        {panel === 'versions' && (
          <Versions
            episode={episode}
            seen={seen}
            frame={frame}
            author={author}
            readOnly={readOnly}
            onChange={changeEpisode}
            onSeek={seek}
            onReview={(review, target) => {
              const at = reviewFrame(review, target.fps)
              if (target.id === cut.id) return seek(at)
              void changeEpisode({ ...episode, activeCut: target.id })
              setFrame(Math.min(at, pictureLength(seen(target))))
            }}
            onClose={() => setPanel(undefined)}
          />
        )}
        {panel === 'settings' && (
          <aside className="film-settings">
            <header>
              <b>剪辑设置</b>
              <button type="button" className="film-tool" onClick={() => setPanel(undefined)}>
                关闭
              </button>
            </header>
            <label>
              分辨率
              <select
                disabled={readOnly}
                value={cut.width + 'x' + cut.height}
                onChange={(e) => {
                  const [width, height] = e.target.value.split('x').map(Number)
                  update({ ...cut, width: width!, height: height! })
                }}
              >
                {sizes.map(([w, h]) => (
                  <option key={w + 'x' + h} value={w + 'x' + h}>
                    {w} × {h}
                  </option>
                ))}
              </select>
            </label>
            <label>
              帧率
              <select
                aria-label="帧率"
                value={cut.fps}
                disabled={readOnly || cut.locked.length > 0}
                onChange={(e) => {
                  try {
                    update(changeRate(cut, Number(e.target.value)))
                  } catch (error) {
                    message(error)
                  }
                }}
              >
                {[24, 25, 30, 48, 50, 60].map((f) => (
                  <option key={f}>{f}</option>
                ))}
              </select>
            </label>
            <label>
              字幕大小
              <input
                disabled={readOnly}
                type="range"
                min={1}
                max={12}
                step=".1"
                value={cut.captionSize ?? 4.4}
                onChange={(e) => update({ ...cut, captionSize: Number(e.target.value) })}
              />
            </label>
            {!readOnly && <ImportCaptions key={cut.id} cut={cut} onChange={update} />}
            {cut.clips
              .filter((c) => c.excluded)
              .map((c) => (
                <button
                  type="button"
                  className="film-tool"
                  key={c.id}
                  disabled={readOnly}
                  onClick={() => edit({ type: 'exclude', clip: c.id, excluded: false })}
                >
                  恢复「{c.name}」
                </button>
              ))}
          </aside>
        )}
      </div>
      <div
        role="separator"
        tabIndex={0}
        aria-label="调整时间线高度"
        aria-orientation="horizontal"
        aria-valuemin={25}
        aria-valuemax={60}
        aria-valuenow={height}
        className="film-size"
        onPointerDown={resize}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId))
            setHeight(Math.min(60, Math.max(25, 100 - (e.clientY / window.innerHeight) * 100)))
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault()
            setHeight(Math.min(60, Math.max(25, height + (e.key === 'ArrowUp' ? 1 : -1))))
          }
        }}
      />
      <div className="film-lower" style={{ height: height + 'vh' }} {...dropEvents(false)}>
        <Timeline
          tools={
            !readOnly && (
              <>
                <button type="button" className="film-tool" onClick={split} disabled={!range}>
                  <icon.Scissors />
                  分割
                </button>
                <button type="button" className="film-tool" onClick={addCaption} disabled={!length}>
                  字幕
                </button>
                <button type="button" className="film-tool" aria-label="撤销" onClick={() => void travel('undo')}>
                  <icon.Undo />
                </button>
                <button type="button" className="film-tool" aria-label="重做" onClick={() => void travel('redo')}>
                  <icon.Redo />
                </button>
              </>
            )
          }
          cut={cut}
          frame={frame}
          {...(selected ? { selected } : {})}
          onSelect={jump}
          onSeek={seek}
          onEdit={edit}
          onChange={update}
          readOnly={readOnly}
          audioUrl={audioUrl}
          silent={silent}
        />
      </div>
      {exporting && <ExportDialog store={store} episode={episode} onClose={() => store.set({ exportDialog: null })} onSelect={jump} />}
    </main>
  )
}
