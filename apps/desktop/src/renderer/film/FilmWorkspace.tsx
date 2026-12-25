import { equal } from '@picreation/core'
import { assetUrl } from '@picreation/kernel/shared/api'
import { editCut, type EditAction } from '@picreation/kernel/shared/editCut'
import { activeCut, activeEpisode, FIRST_CUT, filmId, replaceEpisode, type Episode, type OpenFilm } from '@picreation/kernel/shared/film'
import { boardOf, followAgain, followCut, storedCut, takeShots } from '@picreation/kernel/shared/followCut'
import { reviewFrame } from '@picreation/kernel/shared/reviews'
import { wordsIn } from '@picreation/kernel/shared/shotLength'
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
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type DragEvent } from 'react'
import * as act from '../actions'
import { AgentMark } from '../agent/AgentMark'
import { filmPiece } from '../agent/marks'
import { api, randomId } from '../bridge'
import { IconMenu, MenuAction } from '../canvas/controls'
import { PanelButton } from '../chrome/PanelButton'
import { SidePart } from '../chrome/Part'
import { SidePanel } from '../chrome/SidePanel'
import * as icon from '../icons'
import { held } from '../modal'
import { goTo } from '../pages'
import { openPanel, usePanel } from '../panels'
import { chooseShot, holds, useStore, type Store } from '../store'
import { ConfirmBar } from '../storyboard/ConfirmBar'
import { toast } from '../toast'
import { Chip } from '../ui/labels'
import { Ring } from '../ui/meters'
import { changeRate, makePicture, timecode } from './assemble'
import { ExportDialog, OTHERS_EXPORT } from './ExportDialog'
import { exportUnderWay } from './exports'
import { AllCaptions, Inspector } from './Inspector'
import { ImportCaptions } from './ImportCaptions'
import { Library } from './Library'
import { Monitor } from './Monitor'
import { alsoDeleted } from './names'
import { elapsedFrames, visualSlices } from './playback'
import { useFilm, type FilmEditor } from './project'
import { Timeline } from './Timeline'
import { Versions } from './Versions'
import './workspace.css'

/** What the panel at the right shows: what is selected, else one of the others until something is. */
type Panel = 'inspector' | 'versions' | 'settings'
const audioUrl = (s: FilmSource) => assetUrl(s.asset)
const positions = new WeakMap<Store, Map<string, number>>()
const message = (e: unknown) => act.tell(act.wordsOf(e, '无法编辑片段，请重试'))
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
  const { film, doc } = editor
  const episode = activeEpisode(film)
  const { story } = episode
  const backend = useStore(store, (s) => s.backend)
  const seen = useCallback((cut: StoredCut) => followCut(doc, episode, cut, backend), [doc, episode, backend])
  const stored = activeCut(episode)
  const cut = useMemo(() => seen(stored), [seen, stored])
  const board = useMemo(() => boardOf(episode, cut), [episode, cut])
  const author = useStore(store, (s) => s.principal.name)
  const own = useStore(store, (s) => holds(s, 'own'))
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayTranscribe = useStore(store, (s) => !s.server && holds(s, 'own') && holds(s, 'run') && holds(s, 'edit'))
  const readOnly = !mayEdit || editor.closed.has(filmId('cut', episode.id, cut.id))
  const [asked, setAsked] = useState<Panel>('inspector')
  const side = usePanel(store, 'right')
  const library = usePanel(store, 'left')
  const setLibrary = (open: boolean) => openPanel(store, 'left', open)
  const [dropTarget, setDropTarget] = useState<string>()
  const [ripple, setRipple] = useState(false)
  /** The cut 重新跟随分镜 asks about. */
  const [asking, setAsking] = useState<string>()
  const exporting = useStore(store, (s) => s.exportDialog !== null && !s.exportDialog.record)
  const [playing, setPlaying] = useState(false)
  const [reverse, setReverse] = useState(false)
  const plays = playing || reverse
  useEffect(() => {
    store.set({ filmPlays: plays })
    return () => store.set({ filmPlays: false })
  }, [store, plays])
  const [height, setHeight] = useState(38)
  const [markers, setMarkers] = useState<{ start?: number; end?: number }>({})
  const length = pictureLength(cut)
  const played = useMemo(() => playedCut(cut), [cut])
  const silent = useSilent(cut, mayEdit)
  const ranges = useMemo(() => visualSlices(played), [played])
  const key = store.state.documentId + '-' + episode.id
  const [frame, setFrame] = useState(() => positions.get(store)?.get(key) ?? 0)
  const range = ranges.find((s) => s.start <= frame && frame < s.end)
  const [begun] = useState(range?.clip.id)
  const focusShot = useStore(store, (s) => s.focusShot)
  const focusClip = useStore(store, (s) => s.focusClip)
  const ofShot = focusShot ? ranges.find((s) => s.clip.shotId === focusShot) : undefined
  // The clip, sound or caption chosen here, else the selected shot's clip, though it be left out of the film. Until
  // something is chosen, the page begins with the clip that was under its playhead.
  const selected = (
    [...cut.clips, ...cut.sounds, ...cut.captions].find((item) => item.id === focusClip) ??
    ofShot?.clip ??
    cut.clips.find((c) => (focusShot === undefined ? c.id === begun : c.shotId === focusShot))
  )?.id
  // With nothing selected it shows the settings of the cut itself.
  const panel = side ? (asked === 'inspector' && !selected ? 'settings' : asked) : undefined
  const select = (id: string | undefined, shot = cut.clips.find((c) => c.id === id)?.shotId) => chooseShot(store, shot ?? null, id)
  // A caption nothing was written in goes as another is chosen or the page is left, from whatever the film holds by then.
  // It gives way to words another person writes in it meanwhile, and stays while a redo can bring back its own, which any
  // edit would end.
  const captionId = cut.captions.find(({ id }) => id === selected)?.id
  const change = useRef(editor.change)
  useEffect(() => {
    if (captionId === undefined) return
    const { current: changeFilm } = change
    const written = ({ locked, captions }: StoredCut) =>
      locked.includes('captions') ? captions : captions.filter(({ id, text }) => id !== captionId || text.trim())
    return () => {
      if (store.state.history.redo !== undefined) return
      const without = (film: OpenFilm) => ({
        ...film,
        episodes: film.episodes.map((e) => (e.id === episode.id ? { ...e, cuts: e.cuts.map((c) => ({ ...c, captions: written(c) })) } : e)),
      })
      void changeFilm(without, { yields: true })
    }
  }, [store, captionId, episode.id])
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
  // A shot chosen away from the timeline comes without its clip, which is chosen here then, with the playhead at it.
  useLayoutEffect(() => {
    if (!ofShot || focusClip !== undefined) return
    select(ofShot.clip.id)
    if (ofShot !== range) seek(ofShot.start)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- as another is chosen, not as the cut or the playhead changes
  }, [focusShot, focusClip])
  useEffect(() => {
    const saved = positions.get(store) ?? new Map<string, number>()
    saved.set(key, frame)
    positions.set(store, saved)
  }, [store, key, frame])
  useEffect(() => {
    pause()
    setMarkers({})
  }, [cut.id, cut.fps, key, pause])
  // A cut that gets longer or shorter as a video arrives plays on.
  useEffect(() => setFrame((f) => Math.min(f, length)), [length])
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
        select(action.sound.id)
        seek(action.sound.start)
      }
      return true
    } catch (error) {
      message(error)
      return false
    }
  }
  const jump = (id: string | undefined) => {
    select(id)
    setAsked('inspector')
    if (!id) return
    const { sounds, captions } = laidOut(cut)
    const match = ranges.find((s) => s.clip.id === id) ?? (sounds.get(id) ?? captions.get(id))?.drawn
    if (match) seek(match.start)
  }
  const show = (section: Panel) => {
    setAsked(section)
    openPanel(store, 'right', true)
  }
  const closeSide = () => {
    setAsked('inspector')
    openPanel(store, 'right', false)
  }
  /** What the button of a section of the panel at the right carries. */
  const opens = (section: Panel) => ({
    side: 'right' as const,
    open: panel === section,
    set: (open: boolean) => (open ? show(section) : closeSide()),
  })
  const saveAs = () => {
    if (readOnly) return
    const copy = storedCut({ ...cut, id: randomId(), name: '剪辑 ' + (episode.cuts.length + 1) })
    void changeEpisode({ ...episode, cuts: [...episode.cuts, copy], activeCut: copy.id })
    show('versions')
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
        select(clip.id)
        setFrame(length)
      }
    }
    setAsked('inspector')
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
    select(next.sounds.find(({ source, start }) => !source && tied(start)?.[0] === clip.id)!.id)
  }
  const transcribe = async (sound: DrawnSound, language: 'auto' | 'zh' | 'en', signal: AbortSignal) => {
    if (!mayTranscribe || readOnly || !(await editor.flush())) throw new Error('请先保存剪辑')
    signal.throwIfAborted()
    if (!editor.isCurrent(film)) throw new Error('剪辑已更改')
    const job = randomId()
    const cancel = () => void api.cancelFilm(job).catch(act.failed)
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
    const end = Math.min(markers.end ?? start + cut.fps * 2, length)
    if (start >= end || cut.locked.includes('captions')) {
      toast(cut.locked.includes('captions') ? '字幕轨已锁定' : '请在画面范围内添加字幕')
      return
    }
    // The first of the shot's lines that no caption over the clip has yet; the words are the author's own, so nobody has to
    // look at them again. With none left the field is blank, and goes with its caption when nothing is typed.
    const clip = ranges.find((slice) => slice.start <= start && start < slice.end)
    const over = clip ? played.captions.filter((one) => one.start < clip.end && one.start + one.frames > clip.start) : []
    const said = over.map(({ text }) => text.replace(/\s/gu, '')).join('')
    const lines = wordsIn(story.shots.find(({ id }) => id === clip?.clip.shotId)?.sound ?? '')
    const text = lines.find((line) => !said.includes(line.replace(/\s/gu, ''))) ?? ''
    const caption = { id: randomId(), text, start, frames: end - start, ...(!text && { review: true }) }
    update({ ...cut, captions: [...cut.captions, caption] })
    select(caption.id)
    show('inspector')
  }
  const split = () => {
    if (!range || frame === range.start) {
      toast('请将播放头移到镜头内')
      return
    }
    const nextId = randomId()
    edit({ type: 'split', clip: range.clip.id, at: frame - range.start, nextId })
    select(nextId, range.clip.shotId)
  }
  const toBoard = () => {
    pause()
    goTo(store, { workspace: 'board' })
  }
  /** 分镜 at the shot of clip `id`. */
  const showShot = (id: string) => {
    select(id)
    toBoard()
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
        held() ||
        e.defaultPrevented ||
        e.isComposing ||
        (e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable=true],[role=dialog]'))
      )
        return
      const key = e.key.toLowerCase()
      if (e.ctrlKey || e.metaKey) {
        if (key === 's' && e.shiftKey) saveAs()
        else return
      } else if (key === ' ') {
        // On a button too, which Enter presses: the focus is often on the one whose panel Escape just closed.
        play()
      } else if (key === 'j') {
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
  const placeholders = cut.clips.filter((c) => !c.excluded && !c.source)
  const mayFollow = !readOnly && cut.id === FIRST_CUT && !cut.follows && story.shots.length > 0
  const lost = () => {
    const ofShots = cut.clips.filter(({ shotId }) => shotId !== undefined)
    const deleted = { inserted: cut.clips.length - ofShots.length, sounds: cut.sounds.length, captions: cut.captions.length }
    return alsoDeleted(deleted, !equal(ofShots, seen(followAgain(stored)).clips))
  }
  const follow = () => void changeEpisode({ ...episode, cuts: episode.cuts.map((c) => (c === stored ? followAgain(c) : c)) })
  const reviewCount = episode.reviews.filter((r) => r.cutId === cut.id && r.status === 'open').length
  return (
    <main className="film-workspace" aria-label="剪辑" onDragEnd={() => setDropTarget(undefined)}>
      <div className="film-commandbar">
        <select aria-label="剪辑版本" value={cut.id} onChange={(e) => void changeEpisode({ ...episode, activeCut: e.target.value })}>
          {episode.cuts.map((c) => (
            <option value={c.id} key={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        {cut.follows && length > 0 && <Chip tip="画面按分镜排列，编辑后不再跟随">跟随分镜</Chip>}
        {!readOnly && (
          <button type="button" className="film-tool" aria-label="另存版本" data-tip="另存版本" onClick={saveAs}>
            <icon.Copy />
          </button>
        )}
        {mayFollow && (
          <IconMenu label="更多" icon={<icon.More />}>
            {(close) => (
              <MenuAction
                icon={<icon.Shots />}
                label="重新跟随分镜"
                {...(cut.locked.length > 0 && { disabled: '先解锁所有轨道' })}
                onPick={() => {
                  close()
                  if (lost()) setAsking(cut.id)
                  else follow()
                }}
              />
            )}
          </IconMenu>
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
        <PanelButton className="film-tool" aria-label="剪辑设置" {...opens('settings')}>
          {cut.width} × {cut.height} · {cut.fps} fps <icon.Settings />
        </PanelButton>
        <PanelButton className="film-tool" {...opens('versions')}>
          版本与审阅{reviewCount > 0 && <b>{reviewCount}</b>}
        </PanelButton>
        {own && <ExportButton store={store} readOnly={readOnly} empty={!length} onOpen={() => void showExport()} />}
        <PanelButton
          className="icon-button"
          aria-label="检视器"
          data-tip={selected ? '检视器' : '先在时间线上选择片段'}
          disabled={!selected}
          {...opens('inspector')}
        >
          <icon.SidePanel />
        </PanelButton>
      </div>
      {mayFollow && asking === cut.id && (
        <ConfirmBar
          question={{ text: `重新跟随分镜${lost()}？`, actionLabel: '重新跟随分镜', danger: true, run: follow }}
          onClose={() => setAsking(undefined)}
        />
      )}
      <div className="film-upper">
        {library && (
          <SidePart id="panel library" label="设定与素材" close={() => setLibrary(false)}>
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
          </SidePart>
        )}
        <section className="film-program">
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
                  <button type="button" className="film-tool" onClick={() => showShot(range.clip.id)}>
                    查看分镜
                  </button>
                )}
              </div>
            )}
            {length ? (
              <Monitor
                cut={played}
                frame={Math.min(frame, length - 1)}
                playing={playing}
                onSeek={setFrame}
                onPause={pause}
                {...(!readOnly &&
                  !cut.locked.includes('captions') && {
                    onCaptionHeight: (captionHeight: number) => update({ ...cut, captionHeight }),
                  })}
              />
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
                    <button type="button" className="film-tool" onClick={toBoard}>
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
          <SidePart id="panel inspector" label="检视器" at={selected} close={closeSide}>
            <Inspector
              cut={cut}
              selected={selected}
              onChange={update}
              onEdit={edit}
              readOnly={readOnly}
              onShot={() => showShot(selected)}
              onClose={closeSide}
              versions={chosen?.shotId ? shotVersions(doc, chosen.shotId) : []}
              soundSources={film.materials.map((material) => material.source)}
              onDetachAudio={detachAudio}
              silent={silent}
              {...(mayTranscribe ? { onTranscribe: transcribe } : {})}
            />
          </SidePart>
        )}
        {panel === 'versions' && (
          <SidePart id="panel versions" label="版本与审阅" at={episode.id} close={closeSide}>
            <Versions
              store={store}
              episode={episode}
              seen={seen}
              frame={frame}
              author={author}
              readOnly={readOnly}
              onChange={changeEpisode}
              onSeek={seek}
              onReview={(review, target) => {
                const at = reviewFrame(review, target, episode)
                if (target.id === cut.id) return seek(at)
                void changeEpisode({ ...episode, activeCut: target.id })
                setFrame(Math.min(at, pictureLength(target)))
              }}
              onClose={closeSide}
            />
          </SidePart>
        )}
        {panel === 'settings' && (
          <SidePart id="panel settings" label="剪辑设置" at={cut.id} close={closeSide}>
            {() => (
              <SidePanel label="剪辑设置" name="剪辑设置" close={closeSide}>
                <div className="film-settings">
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
                  {!readOnly && <ImportCaptions key={cut.id} store={store} cut={cut} onChange={update} />}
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
                </div>
                {cut.captions.length > 0 && (
                  <div className="film-inspector">
                    <AllCaptions cut={cut} disabled={readOnly || cut.locked.includes('captions')} change={update} fail={toast} />
                  </div>
                )}
              </SidePanel>
            )}
          </SidePart>
        )}
      </div>
      <div
        role="separator"
        tabIndex={0}
        aria-label="调整时间线高度"
        aria-orientation="horizontal"
        aria-valuemin={30}
        aria-valuemax={60}
        aria-valuenow={height}
        className="film-size"
        onPointerDown={resize}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId))
            setHeight(Math.min(60, Math.max(30, 100 - (e.clientY / window.innerHeight) * 100)))
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault()
            setHeight(Math.min(60, Math.max(30, height + (e.key === 'ArrowUp' ? 1 : -1))))
          }
        }}
      />
      <div className="film-lower" style={{ height: height + 'vh' }} {...dropEvents(false)}>
        <Timeline
          mark={(id) => <AgentMark store={store} place={filmPiece(id)} />}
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
