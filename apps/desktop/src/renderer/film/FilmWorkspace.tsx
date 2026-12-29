import { equal } from '@picreation/core'
import { assetUrl } from '@picreation/kernel/shared/api'
import { changeRate, copyCut, uncaptioned } from '@picreation/kernel/shared/assemble'
import { changedLock, editCut, lockText, type EditAction } from '@picreation/kernel/shared/editCut'
import { activeCut, activeEpisode, FIRST_CUT, filmId, replaceEpisode, type Episode, type OpenFilm } from '@picreation/kernel/shared/film'
import { protectedChange } from '@picreation/kernel/shared/finish'
import { boardOf, followAgain, followCut, storedCut, takeShots } from '@picreation/kernel/shared/followCut'
import { reviewFrame } from '@picreation/kernel/shared/reviews'
import { shotVersions } from '@picreation/kernel/shared/shots'
import {
  cutSchema,
  ownSounds,
  pictureLength,
  sourceSchema,
  tied,
  type Cut,
  type DrawnSound,
  type FilmClip,
  type FilmSource,
  type StoredCut,
} from '@picreation/kernel/shared/timeline'
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent, type DragEvent, useLayoutEffect } from 'react'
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
import { holds, useStore, type Store } from '../store'
import { ConfirmBar } from '../storyboard/ConfirmBar'
import { toast } from '../toast'
import { Chip } from '../ui/labels'
import { Ring } from '../ui/meters'
import { ExportDialog, OTHERS_EXPORT } from './ExportDialog'
import { exportUnderWay } from './exports'
import { AllCaptions, Inspector } from './Inspector'
import { ImportCaptions } from './ImportCaptions'
import { Library } from './Library'
import { Monitor } from './Monitor'
import { alsoDeleted } from './names'
import { useFilm, type FilmEditor } from './project'
import { placeSource, type Destination } from './source'
import { Timeline } from './Timeline'
import { useCutFollow } from './useCutFollow'
import { usePlayhead } from './usePlayhead'
import { Versions } from './Versions'
import './workspace.css'

/** What the panel at the right shows: what is selected, else one of the others until something is. */
type Panel = 'inspector' | 'versions' | 'settings'
const audioUrl = (s: FilmSource) => assetUrl(s.asset)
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
  const { documentId } = store.state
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
  const [asking, setAsking] = useState<Cut>()
  if (asking && asking !== cut) setAsking(undefined)
  const exporting = useStore(store, (s) => s.exportDialog !== null && !s.exportDialog.record)
  const [height, setHeight] = useState(38)
  const silent = useSilent(cut, mayEdit)
  const head = usePlayhead(store, episode.id, cut)
  const { frame, setFrame, markers, loop, length, played, range, selected, pictures, select, pause, seek } = head
  const protectedPicture = useMemo(() => pictures.find((clip) => clip.protected), [pictures])
  const chosen = pictures.find((c) => c.id === selected)
  const selectedIds = useMemo(() => (selected ? [selected] : []), [selected])
  const marked = useMemo(() => {
    if (markers.start === undefined && markers.end === undefined) return
    const start = markers.start ?? 0
    const end = Math.min(markers.end ?? length, length)
    if (start < end) return { start, end }
  }, [markers, length])
  const displayFrame = Math.min(frame, Math.max(0, length - 1))
  useCutFollow(store, cut, seek, readOnly ? undefined : { episodeId: episode.id, frame: displayFrame, selectedIds, range: marked })
  // With nothing selected it shows the settings of the cut itself.
  const panel = side ? (asked === 'inspector' && !selected ? 'settings' : asked) : undefined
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

  const changeClock = (active: StoredCut) => {
    pause()
    if (active.id !== cut.id) {
      const to = seen(active)
      setFrame(Math.min(pictureLength(to), Math.round((frame * to.fps) / cut.fps)))
    } else if (active.fps !== cut.fps) setFrame(Math.round((frame * active.fps) / cut.fps))
  }
  const changeEpisode = (next: Episode) => {
    changeClock(activeCut(next))
    return editor.change(replaceEpisode(film, next))
  }
  const changeCut = (next: Cut, record?: StoredCut) => {
    if (readOnly || !holds(store.state, 'edit')) throw new Error('仅查看，不能编辑')
    return editor.changeEpisode((now, open) => {
      // A number field can commit as it unmounts, after another editor has protected the picture.
      const live = activeCut(open)
      if (
        store.state.documentId !== documentId ||
        open.id !== episode.id ||
        next.id !== cut.id ||
        (now !== doc && !equal(cut, followCut(now, open, live, store.state.backend)))
      )
        throw new Error('剪辑已变更，请重试')
      if (!cutSchema.safeParse(next).success) throw new Error('片段参数无效，请检查位置和时长')
      const locked = changedLock(cut, next)
      if (locked) {
        const name = locked === 'picture' && protectedChange(cut, next)
        throw new Error(name ? `镜头「${name}」已保护，请先解除保护` : lockText(locked))
      }
      const changed = record ?? storedCut(next)
      changeClock(changed)
      return { episode: { ...open, cuts: open.cuts.map((c) => (c === live ? changed : c)) } }
    })
  }
  const changeVersions = (next: Episode) => {
    // Switching A is navigation, not a replacement of the protected pictures in the previous version.
    const edited = next.cuts.find((version) => version.id === cut.id)
    return edited && edited !== stored ? changeCut(seen(edited), edited) : changeEpisode(next)
  }
  const update = (next: Cut) => {
    if (equal(next, cut)) return true
    try {
      void changeCut(next)
      return true
    } catch (error) {
      message(error)
      return false
    }
  }
  const edit = (action: EditAction) => {
    try {
      if (!update(editCut(cut, action))) return false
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
  const jump = (id: string | undefined, next = cut) => {
    select(id, next.clips.find((c) => c.id === id)?.shotId)
    setAsked('inspector')
    if (id) head.locate(id, next)
  }
  const show = (section: Panel) => {
    setAsked(section)
    openPanel(store, 'right', true)
  }
  const edited = useStore(store, (s) => (s.agentEdit?.workspace === 'edit' ? s.agentEdit : null))
  const available = !!edited?.piece && [cut.clips, cut.sounds, cut.captions].some((items) => items.some((item) => item.id === edited.piece))
  useLayoutEffect(() => {
    if (!available || !edited) return
    jump(edited.piece)
    if (!side) openPanel(store, 'right', true)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- seek only once per edit, as soon as the item exists in the open cut
  }, [edited, available, store])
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
    const copy = storedCut(copyCut(cut, randomId(), '剪辑 ' + (episode.cuts.length + 1)))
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
  const place = (file: FilmSource, at: number, destination: Destination) => {
    if (readOnly) return
    if (destination.kind !== 'audio' && cut.locked.includes('picture')) {
      toast('画面轨已锁定')
      return
    }
    try {
      const result = placeSource(cut, file, at, destination)
      if (update(result.cut)) jump(result.id, result.cut)
    } catch (error) {
      message(error)
    }
  }
  const add = (file: FilmSource, id = chosen?.id, useDuration = ripple) => {
    if (file.kind === 'audio') place(file, frame, { kind: 'audio' })
    else place(file, frame, id ? { kind: 'replace', id, ripple: useDuration } : { kind: 'append' })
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
        if (e.defaultPrevented) return setDropTarget(undefined)
        if (readOnly || !e.dataTransfer.types.includes('application/x-picreation-media')) return
        e.preventDefault()
        setDropTarget(target(e) ?? 'append')
      },
      onDragLeave(e: DragEvent<HTMLElement>) {
        if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setDropTarget(undefined)
      },
      onDrop(e: DragEvent<HTMLElement>) {
        setDropTarget(undefined)
        if (e.defaultPrevented || readOnly) return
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
    if (update(next)) select(next.sounds.find(({ source, start }) => !source && tied(start)?.[0] === clip.id)!.id)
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
    const clip = head.at(start)
    const sound = story.shots.find(({ id }) => id === clip?.clip.shotId)?.sound ?? ''
    const text = clip ? (uncaptioned(sound, played.captions, clip.start, clip.end)[0] ?? '') : ''
    const caption = { id: randomId(), text, start, frames: end - start, ...(!text && { review: true }) }
    if (!update({ ...cut, captions: [...cut.captions, caption] })) return
    select(caption.id)
    show('inspector')
  }
  const split = () => {
    if (!range || frame === range.start) {
      toast('请将播放头移到镜头内')
      return
    }
    const nextId = randomId()
    if (edit({ type: 'split', clip: range.clip.id, at: frame - range.start, nextId })) select(nextId, range.clip.shotId)
  }
  const toBoard = () => {
    pause()
    goTo(store, { workspace: 'board' })
  }
  const showShot = (clip: string, shot: string | undefined) => {
    pause()
    goTo(store, { workspace: 'board', shot: shot ?? null, clip })
  }
  const showExport = async () => {
    pause()
    // What is under way is of the cut as it was saved then.
    if (!exportUnderWay(store.state)) {
      const visit = store.operation()
      if (!(await editor.flush()) || !visit.here()) return
    }
    store.set({ exportDialog: {} })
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
      } else if (key === 'c' && !readOnly) split()
      else if (key === 'b') setLibrary(!library)
      else if (key === 'r' && !readOnly) replace()
      else if ((key === '[' || key === ']') && !readOnly && range && frame > range.start) {
        if (key === ']') edit({ type: 'rippleTrim', clip: range.clip.id, frames: frame - range.start })
        else if (edit({ type: 'trimStart', clip: range.clip.id, frames: range.end - frame })) seek(range.start)
      } else if (!head.handleKey(key, e.shiftKey)) return
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown', handler, true)
    return () => window.removeEventListener('keydown', handler, true)
  })
  const resize = (event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const placeholders = cut.clips.filter((c) => !c.excluded && !c.source)
  const mayFollow = !readOnly && cut.id === FIRST_CUT && !cut.follows && story.shots.length > 0
  const followBlocked = cut.locked.length ? '先解锁所有轨道' : protectedPicture ? '先解除镜头保护' : undefined
  const lost = () => {
    const ofShots = cut.clips.filter(({ shotId }) => shotId !== undefined)
    const titles = cut.captions.filter((caption) => caption.lane).length
    const deleted = {
      inserted: cut.clips.length - ofShots.length,
      overlays: cut.overlays?.length ?? 0,
      adjustments: cut.adjustments?.length ?? 0,
      sounds: cut.sounds.length,
      captions: cut.captions.length - titles,
      titles,
    }
    const resumed = followAgain(stored)
    const unlinked = (cut.templateLinks?.length ?? 0) - (resumed.templateLinks?.length ?? 0)
    return (
      alsoDeleted(deleted, !equal(ofShots, seen(resumed).clips)) +
      (cut.chapters?.length ? `，删除 ${cut.chapters.length} 个章节或标记` : '') +
      (unlinked ? `，解除 ${unlinked} 个模板关联` : '')
    )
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
                {...(followBlocked && { disabled: followBlocked })}
                onPick={() => {
                  close()
                  if (lost()) setAsking(cut)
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
        {range && !range.clip.source && !readOnly && head.direction === 'paused' && !dropTarget && (
          <div className="film-fill" role="group" aria-label="当前镜头">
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
              <button type="button" className="film-tool" onClick={() => showShot(range.clip.id, range.clip.shotId)}>
                查看分镜
              </button>
            )}
          </div>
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
      {mayFollow && !followBlocked && asking === cut && (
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
            {length ? (
              <Monitor
                cut={played}
                frame={Math.min(frame, length - 1)}
                playing={head.direction === 'forward'}
                onSeek={setFrame}
                onPause={pause}
                {...(loop && { loop })}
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
          <div className="film-transport">{head.transport}</div>
        </section>
        {panel === 'inspector' && selected && (
          <SidePart id="panel inspector" label="检视器" at={selected} close={closeSide}>
            <Inspector
              cut={cut}
              selected={selected}
              showWords={edited?.piece === selected}
              frame={frame}
              onSeek={seek}
              onChange={update}
              onEdit={edit}
              readOnly={readOnly}
              onShot={(shot) => showShot(selected, shot)}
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
              onChange={changeVersions}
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
                  <label data-tip={protectedPicture && '先解除镜头保护'}>
                    分辨率
                    <select
                      aria-label="分辨率"
                      disabled={readOnly || !!protectedPicture}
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
                  <label data-tip={protectedPicture && '先解除镜头保护'}>
                    帧率
                    <select
                      aria-label="帧率"
                      value={cut.fps}
                      disabled={readOnly || cut.locked.length > 0 || !!protectedPicture}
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
          onDropSource={(file, at, destination) => {
            setDropTarget(undefined)
            const material = film.materials.find((m) => equal(m.source, file))
            if (!material) {
              toast('请先将素材加入当前项目')
              return
            }
            if (destination.kind === 'picture') place(material.source, at, { kind: 'insert' })
            else if (destination.kind === 'overlay') place(material.source, at, { kind: 'overlay', lane: destination.lane })
            else
              place(material.source, at, { kind: 'audio', lane: destination.lane, ...(destination.track && { track: destination.track }) })
          }}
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
