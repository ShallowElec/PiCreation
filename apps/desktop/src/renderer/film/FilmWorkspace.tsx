import { equal } from '@picreation/core'
import { assetUrl } from '@picreation/kernel/shared/api'
import { changeRate, copyCut, uncaptioned } from '@picreation/kernel/shared/assemble'
import { selectedTimelineItem } from '@picreation/kernel/shared/clipProperties'
import type { CreateOf } from '@picreation/kernel/shared/filmCreation'
import type { CutMark, CutVisit } from '@picreation/kernel/shared/cutDesk'
import { changedLock, editCut, lockText, type EditAction } from '@picreation/kernel/shared/editCut'
import {
  activeCut,
  activeEpisode,
  FIRST_CUT,
  filmId,
  replaceEpisode,
  type Episode,
  type OpenFilm,
  type Review,
} from '@picreation/kernel/shared/film'
import { protectedChange, type Box } from '@picreation/kernel/shared/finish'
import { boardOf, followAgain, followCut, storedCut, takeShots } from '@picreation/kernel/shared/followCut'
import { balanceAudio, copyItems, groupItems, moveItems, removeItems, selectionOf } from '@picreation/kernel/shared/montage'
import { motionAt, setKey, type Transform } from '@picreation/kernel/shared/motion'
import { reviewFrame } from '@picreation/kernel/shared/reviews'
import { shotVersions } from '@picreation/kernel/shared/shots'
import { placeCaption } from '@picreation/kernel/shared/textAnimation'
import {
  cutSchema,
  endOf,
  filmLength,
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
import { openCutVisit, useCutDesk } from '../agent/useCutDesk'
import { api, randomId } from '../bridge'
import { IconMenu, MenuAction } from '../canvas/controls'
import { PanelButton } from '../chrome/PanelButton'
import { SidePart } from '../chrome/Part'
import { SidePanel } from '../chrome/SidePanel'
import * as icon from '../icons'
import { chordText } from '../keymap'
import { held } from '../modal'
import { goTo, leave, useAskToLeave, type Leaving } from '../pages'
import { openPanel, usePanel } from '../panels'
import { chooseShot, holds, useStore, type Store } from '../store'
import { ConfirmBar } from '../storyboard/ConfirmBar'
import { toast } from '../toast'
import { Chip, StatusDot } from '../ui/labels'
import { Ring } from '../ui/meters'
import { AiTools } from './AiTools'
import { Comments } from './Comments'
import { PAID_STOP, type ToolWork } from './ToolForms'
import { chooseTool, runs, type AiTool, type Runner } from './toolParts'
import { AgentChanges } from './AgentChanges'
import { timecode } from './assemble'
import { CompareMonitor } from './CompareMonitor'
import { ExportDialog, OTHERS_EXPORT } from './ExportDialog'
import { exportUnderWay } from './exports'
import { AllCaptions, Inspector } from './Inspector'
import { ImportCaptions } from './ImportCaptions'
import { Library } from './Library'
import { Monitor } from './Monitor'
import { PreviewCache } from './PreviewCache'
import { alsoDeleted } from './names'
import { useFilm, type FilmEditor } from './project'
import { nextLane, placeSource, type Destination, type Marks } from './source'
import { SourceMonitor } from './SourceMonitor'
import { TakeDesk } from './TakeDesk'
import { Timeline } from './Timeline'
import { useCutFollow } from './useCutFollow'
import { usePlayhead } from './usePlayhead'
import { Versions, type Comparison } from './Versions'
import './workspace.css'

type Panel = 'inspector' | 'versions' | 'settings' | 'tools' | 'comments'
const audioUrl = (s: FilmSource) => assetUrl(s.asset)
const pictureChannels = ['x', 'y', 'scale', 'rotation', 'opacity'] as const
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
  const principal = useStore(store, (s) => s.principal)
  const own = useStore(store, (s) => holds(s, 'own'))
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayTranscribe = useStore(store, (s) => !s.server && holds(s, 'own') && holds(s, 'run') && holds(s, 'edit'))
  const readOnly = !mayEdit || editor.closed.has(filmId('cut', episode.id, cut.id))
  const [asked, setAsked] = useState<Panel>('inspector')
  const tool = useStore(store, (s) => s.aiTools[0]!)
  const [handoff, setHandoff] = useState(false)
  const [analysis, setAnalysis] = useState<CreateOf<'trackMask' | 'matchCut'>>()
  const [comparison, setComparison] = useState<Comparison>()
  const [finding, setFinding] = useState<{ cutId: string; id: string }>()
  const side = usePanel(store, 'right')
  const { desk: loaded, refreshing, loading, error } = useCutDesk(store)
  const request = useStore(store, (s) => s.agentVisit)
  // Another live edit can arrive while the person is typing. Keep this visit mounted, but never decide on the old version.
  const desk = loaded ?? (request?.turn === refreshing?.turn ? refreshing : undefined)
  const [pointed, point] = useState<{ request: NonNullable<typeof request>; mark: CutMark }>()
  const { review, local, latest } = useMemo(() => {
    const here = (visit: CutVisit) => visit.episodeId === episode.id && visit.cutId === cut.id
    const asked = side && request?.turn === desk?.turn ? desk?.visits.find((visit) => visit.id === request?.visit) : undefined
    // A deleted target still needs a way to decline its pending edit, never an edit of the cut underneath.
    const gone = asked?.state === 'pending' && !film.episodes.find((e) => e.id === asked.episodeId)?.cuts.some((c) => c.id === asked.cutId)
    return {
      review: asked && (here(asked) || gone) ? asked : undefined,
      local: asked && here(asked) ? asked : desk?.visits.findLast(here),
      latest: desk?.visits.findLast((visit) => visit.state === 'pending') ?? desk?.visits.at(-1),
    }
  }, [cut.id, desk, episode.id, film.episodes, request, side])
  const library = usePanel(store, 'left')
  const setLibrary = (open: boolean) => openPanel(store, 'left', open)
  const [dropTarget, setDropTarget] = useState<string>()
  const [ripple, setRipple] = useState(false)
  const [sourceAsset, setSourceAsset] = useState<string>()
  const [zones, setZones] = useState<Record<string, Marks>>({})
  const source = library && sourceAsset ? film.materials.find((m) => m.source.asset === sourceAsset)?.source : undefined
  const sourceKey = `${sourceAsset}:${cut.fps}`
  /** The cut 重新跟随分镜 asks about. */
  const [asking, setAsking] = useState<Cut>()
  if (asking && asking !== cut) setAsking(undefined)
  const exporting = useStore(store, (s) => s.exportDialog !== null && !s.exportDialog.record)
  if (handoff && !exporting) setHandoff(false)
  const [height, setHeight] = useState(38)
  const program = useRef<HTMLElement>(null)
  const [fullscreen, setFullscreen] = useState(false)
  const [resolution, setResolution] = useState(1)
  const head = usePlayhead(store, episode.id, cut)
  const { frame, setFrame, length, played, range, selected, pictures, items, pause, seek } = head
  const { markers, setMarkers, marked, loop, zoom, setZoom } = head
  const playing = head.direction === 'forward'
  const reverse = head.direction === 'reverse'
  const [proofCut, setProofCut] = useState<string>()
  const proofIndex = proofCut === cut.id ? played.clips.findIndex((c) => c.id === selected) : -1
  const comparing = proofIndex >= 0
  const page = useRef<HTMLElement>(null)
  const compareButton = useRef<HTMLButtonElement>(null)
  // The desk can also give way to an export or to the agent, which keep the focus.
  const left = useRef(false)
  useLayoutEffect(() => {
    if (!comparing && left.current) compareButton.current?.focus({ preventScroll: true })
    left.current = false
  }, [comparing])
  // A file's own player, as a sound's in the library, hears of no other playback.
  useLayoutEffect(() => {
    if (comparing) for (const player of page.current!.querySelectorAll<HTMLMediaElement>('audio,video')) player.pause()
  }, [comparing])
  // Both side panels can be open. Starting either audition takes the sound without moving the other playheads.
  const [audition, setAudition] = useState<'source' | 'preview'>()
  const previewAudio = {
    playing: playing || reverse || comparing || audition === 'source',
    onPause: useCallback(() => {
      pause()
      setAudition('preview')
    }, [pause]),
  }
  const pictureEnd = useMemo(() => pictureLength(cut), [cut])
  const silent = useSilent(cut, mayEdit)
  // The playhead can be at the exclusive end; a box or a request about the picture cannot.
  const displayFrame = Math.min(frame, Math.max(0, length - 1))
  const [multi, setMulti] = useState<{ cut: string; primary: string; ids: string[] }>()
  const selectedIds = useMemo(() => {
    if (!selected) return []
    const ids = multi?.cut === cut.id && multi.primary === selected ? multi.ids : [selected]
    return selectionOf(cut, ids)
  }, [cut, multi, selected])
  useEffect(() => {
    if (multi && (multi.cut !== cut.id || multi.primary !== selected)) setMulti(undefined)
  }, [cut.id, selected, multi])
  const { groups, protectedSelection } = useMemo(() => {
    const ids = new Set(selectedIds)
    const groups = new Set<string | undefined>()
    let protectedSelection = false
    for (const item of items) {
      if (!ids.has(item.id)) continue
      groups.add(item.group)
      if ('protected' in item && item.protected) protectedSelection = true
    }
    return { groups, protectedSelection }
  }, [items, selectedIds])
  const protectedPicture = useMemo(() => pictures.find((clip) => clip.protected), [pictures])
  const grouped = groups.size > 1 || (groups.size === 1 && !groups.has(undefined))
  const canGroup = selectedIds.length > 1 && (groups.size > 1 || !grouped)
  const chosen = pictures.find((c) => c.id === selected)
  const chosenOverlay = cut.overlays?.find((c) => c.id === selected)
  const agentSeeking = useStore(store, (s) => !!s.agentSeek)
  if (proofCut && (proofIndex < 0 || exporting || review || agentSeeking)) setProofCut(undefined)
  const current = useMemo(() => (selected ? selectedTimelineItem(cut, selected) : undefined), [cut, selected])
  const replacement = source?.kind === 'audio' ? (current?.kind === 'sound' ? current.item.id : undefined) : chosen?.id
  // Main-track tools follow the playhead. A selected layer, sound or title is edited in its own lane instead.
  const target = current && (current.kind !== 'clip' || chosenOverlay) ? current.item : range?.clip
  // With nothing selected it shows the settings of the cut itself.
  const panel = review ? 'changes' : side ? (asked === 'inspector' && !selected ? 'settings' : asked) : undefined
  // What the tools are at goes on under another panel and with the side closed. Only 停止 ends it, or what is asked first.
  const [tooled, keepTools] = useState(false)
  if (panel === 'tools' && !tooled) keepTools(true)
  const [works, setWorks] = useState<Partial<Record<Runner, ToolWork | undefined>>>({})
  const onWork = useCallback((runner: Runner, work: ToolWork | undefined) => setWorks((all) => ({ ...all, [runner]: work })), [])
  const doing = Object.values(works).filter((work) => work !== undefined)
  const working = doing.find(({ left }) => !left)
  const waiting = doing.find(({ left }) => left)
  /** What the tools would lose by `what`, and what goes on with it. What a job makes is for the item that was selected. */
  const [leaving, setLeaving] = useState<{ what: Leaving; go(): void }>()
  const ending = (what: Leaving) => doing.filter(({ left }) => !left || (left === '待确认' && what !== '打开片段'))
  useAskToLeave({ loses: (what) => ending(what).length > 0, ask: (go, what) => setLeaving({ what, go }) })
  // It ended while the question was open, or was stopped at the tool: what the person asked for goes on by itself.
  const free = leaving && !ending(leaving.what).length ? leaving : undefined
  useLayoutEffect(() => {
    if (!free) return
    setLeaving(undefined)
    free.go()
  }, [free])
  const reviewing = panel === 'comments' && mayEdit
  /** A comment for everyone has no box. */
  const [toAll, setToAll] = useState(false)
  const reviewer = useMemo(
    () => (reviewing ? JSON.stringify([principal.account, principal.id, store.state.documentId, episode.id, cut.id]) : undefined),
    [reviewing, principal.account, principal.id, store, episode.id, cut.id],
  )
  if (finding && (panel !== 'tools' || tool !== '质检' || finding.cutId !== cut.id)) setFinding(undefined)
  const right = useMemo(() => {
    if (panel !== 'versions' || comparison?.left !== cut.id || comparison.right === cut.id) return
    const other = episode.cuts.find((version) => version.id === comparison.right)
    return other && playedCut(seen(other))
  }, [comparison, panel, cut.id, episode.cuts, seen])
  if (comparison && !right) setComparison(undefined)
  const [region, setRegion] = useState<{ cut: Cut; frame: number; boxing: boolean; box?: Box; reviewer?: string }>()
  const onFrame = (clip: { start: number; frames: number }) => clip.start <= displayFrame && displayFrame < endOf(clip)
  const main = frame === displayFrame ? range?.clip : played.clips.find(onFrame)
  const boxTarget = main?.source && main.source.kind !== 'audio' ? main : played.overlays?.findLast(onFrame)
  if (
    region &&
    (readOnly ||
      right ||
      !boxTarget ||
      playing ||
      reverse ||
      region.frame !== frame ||
      (region.reviewer && region.reviewer !== reviewer) ||
      !equal(region.cut, cut))
  )
    setRegion(undefined)
  const box = region?.box
  const inspectSelection = () => {
    if (panel === 'changes') store.set({ agentVisit: null })
    if (panel !== 'comments' && panel !== 'tools') setAsked('inspector')
  }
  const select = (id: string | undefined, shot?: string) => {
    setMulti(undefined)
    head.select(id, shot)
  }
  const selectMany = (ids: string[], primary = ids.at(-1), next = cut) => {
    select(primary, next.clips.find((c) => c.id === primary)?.shotId)
    if (primary && ids.length > 1) setMulti({ cut: next.id, primary, ids })
    inspectSelection()
  }
  const toggle = (id: string) => {
    if (!selectedIds.includes(id)) return selectMany([...selectedIds, id])
    const remove = new Set(selectionOf(cut, [id]))
    selectMany(selectedIds.filter((one) => !remove.has(one)))
  }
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
  const seekReview = useCallback(
    (at: number, box?: Box) => {
      seek(at)
      setRegion(box && reviewer ? { cut, frame: at, boxing: false, box, reviewer } : undefined)
    },
    [cut, reviewer, seek],
  )
  // A private annotation is not part of the live selection the agent can read.
  useCutFollow(
    store,
    cut,
    seek,
    readOnly ? undefined : { episodeId: episode.id, frame: displayFrame, selectedIds, range: marked, box: reviewing ? undefined : box },
  )
  useEffect(() => {
    const changed = () => setFullscreen(document.fullscreenElement === program.current)
    document.addEventListener('fullscreenchange', changed)
    return () => document.removeEventListener('fullscreenchange', changed)
  }, [])
  const toggleFullscreen = async () => {
    try {
      if (fullscreen) await document.exitFullscreen()
      else await program.current?.requestFullscreen()
    } catch (error) {
      act.tell(act.wordsOf(error, '无法全屏预览，请检查窗口权限'))
    }
  }
  const askAgent = async () => {
    pause()
    if (fullscreen) {
      await toggleFullscreen()
      if (!program.current || document.fullscreenElement || !holds(store.state, 'edit')) return
    }
    store.set({ openAgent: true })
  }
  const toggleBox = () => {
    pause()
    setRegion(region?.boxing ? undefined : { cut, frame, boxing: true, ...(box && { box }), ...(reviewer && { reviewer }) })
  }
  const markBox = (box: Box | undefined) => {
    if (!box || !boxTarget) return setRegion(undefined)
    setRegion({ cut, frame, boxing: false, box, ...(reviewer && { reviewer }) })
    if (reviewing) {
      if (fullscreen) void toggleFullscreen()
      return
    }
    // A studio tool may be following a different lane, such as a sound attached to a moving subject.
    if (panel === 'tools' && runs('studio', tool)) return
    // Scrubbing doesn't change the timeline selection. Keep a selected visible layer or group, not a shot on another frame.
    if (!selectedIds.includes(boxTarget.id) && !played.overlays?.some((clip) => onFrame(clip) && selectedIds.includes(clip.id)))
      select(boxTarget.id)
    void askAgent()
  }

  const changeClock = (active: StoredCut) => {
    pause()
    if (active.id !== cut.id && store.state.agentVisit) store.set({ agentVisit: null })
    if (active.id !== cut.id || active.fps !== cut.fps) {
      const to = seen(active)
      setFrame(Math.min(filmLength(playedCut(to)), Math.round((frame * to.fps) / cut.fps)))
    }
  }
  /** Opens a version of the episode, or adds one and opens that, in the episode as it is once nothing would be lost by it. */
  const openVersion = (next: string | StoredCut, opened?: (done: Promise<boolean>) => void) =>
    leave(
      store,
      () => {
        const done = editor.changeEpisode((_, open) => {
          const version = typeof next === 'string' ? open.cuts.find((c) => c.id === next) : next
          if (!version) return { episode: open }
          changeClock(version)
          return { episode: { ...open, cuts: typeof next === 'string' ? open.cuts : [...open.cuts, next], activeCut: version.id } }
        })
        opened?.(done)
      },
      '切换版本',
    )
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
  const apply = (change: () => Cut) => {
    try {
      const next = change()
      if (update(next)) return next
    } catch (error) {
      message(error)
    }
  }
  const edit = (action: EditAction) => {
    if (!apply(() => editCut(cut, action))) return false
    if (action.type === 'addSound') {
      select(action.sound.id)
      seek(action.sound.start)
    }
    return true
  }
  const jump = (id: string | undefined, next = cut) => {
    select(id, next.clips.find((c) => c.id === id)?.shotId)
    inspectSelection()
    if (id) head.locate(id, next)
  }
  const group = (join: boolean) => {
    if (join ? !canGroup : !grouped) return
    apply(() => groupItems(cut, selectedIds, join ? randomId() : null))
  }
  const duplicate = () => {
    if (!selectedIds.length) return
    const ids = new Set(selectedIds)
    let at = 0
    let first = Infinity
    for (const lane of [played.clips, played.overlays ?? [], played.sounds, played.captions]) {
      for (const item of lane) {
        if (!ids.has(item.id)) continue
        first = Math.min(first, item.start)
        at = Math.max(at, endOf(item))
      }
    }
    // A sound may begin before the first selected picture. Its lead must not push the picture past the final insert slot.
    const main = played.clips.find((item) => ids.has(item.id))
    if (main) at = Math.min(at, pictureEnd - (main.start - first))
    const copies: string[] = []
    const next = apply(() =>
      copyItems(cut, selectedIds, at, () => {
        const id = randomId()
        copies.push(id)
        return id
      }),
    )
    if (next && copies.length) {
      selectMany(copies, copies[0], next)
      setFrame(at)
    }
  }
  const remove = () => {
    if (selectedIds.length && apply(() => removeItems(cut, selectedIds))) select(undefined)
  }
  const transform = (id: string, to: Transform) => {
    if (current?.kind !== 'clip' || current.raw.id !== id) return
    const { item, raw } = current
    const local = displayFrame - item.start
    if (local < 0 || local >= item.frames) return
    // Playback omits gain keys on frozen pictures. Key only the gesture, not samples of unrelated easing curves.
    const keys = raw.keyframes
    let patch: Pick<FilmClip, 'transform' | 'keyframes'>
    if (keys?.some((key) => pictureChannels.some((name) => key[name] !== undefined))) {
      const from = motionAt(raw, local)
      const values: Partial<Transform> = {}
      for (const name of pictureChannels) if (from[name] !== to[name]) values[name] = to[name]
      patch = { keyframes: setKey(keys, local, values) }
    } else patch = { transform: to }
    const changed = <T extends FilmClip>(clip: T) => (clip.id === id ? { ...clip, ...patch } : clip)
    if ('lane' in item && cut.overlays) update({ ...cut, overlays: cut.overlays.map(changed) })
    else update({ ...cut, clips: cut.clips.map(changed) })
  }
  const show = (section: Panel) => {
    if (store.state.agentVisit) store.set({ agentVisit: null })
    setAsked(section)
    openPanel(store, 'right', true)
  }
  const edited = useStore(store, (s) => (s.agentEdit?.workspace === 'edit' ? s.agentEdit : null))
  const available = !!edited?.piece && items.some((item) => item.id === edited.piece)
  useLayoutEffect(() => {
    if (!available || !edited || store.state.agentVisit) return
    setProofCut(undefined)
    jump(edited.piece)
    show('inspector')
    // eslint-disable-next-line react-hooks/exhaustive-deps -- seek only once per edit, as soon as the item exists in the open cut
  }, [edited, available, store])
  const openTool = (tool: AiTool) => {
    chooseTool(store, tool)
    show('tools')
  }
  const analyze = (operation: CreateOf<'trackMask' | 'matchCut'>) => {
    pause()
    // It is of the same runner as these, which shows one at a time.
    const { create } = works
    if (create && (!create.left || create.left === '待确认')) {
      toast(create.left ? `「${create.tool}」待确认，请先应用或返回` : `请先等「${create.tool}」完成`)
      return openTool(create.tool)
    }
    setAnalysis(operation)
    openTool('节奏')
  }
  const openReview = (review: Review, target: Cut) => {
    const at = reviewFrame(review, target, episode)
    const go = () => {
      if (target.id === cut.id) seek(at)
      else setFrame(Math.min(at, filmLength(playedCut(target))))
      if (!review.finding) return
      const id = review.finding.item ?? review.clip?.id
      const item = id ? selectedTimelineItem(target, id) : undefined
      setMulti(undefined)
      chooseShot(store, item?.kind === 'clip' ? (item.raw.shotId ?? null) : null, item?.item.id)
      setFinding({ cutId: target.id, id: review.id })
      openTool('质检')
    }
    if (target.id !== cut.id) openVersion(target.id, go)
    else if (review.finding) leave(store, go, '打开片段')
    else go()
  }
  const closeSide = useCallback(() => {
    if (store.state.agentVisit) store.set({ agentVisit: null })
    setAsked('inspector')
    openPanel(store, 'right', false)
  }, [store])
  const locateChange = useCallback(
    (mark: CutMark, inspect = false) => {
      if (!desk || !local) return
      const item = mark.track !== 'cut' && selectedTimelineItem(cut, mark.item)
      const request = { turn: desk.turn, visit: local.id }
      store.set({ agentVisit: inspect ? null : request, agentManual: desk.turn, agentSeek: null })
      if (inspect) setAsked('inspector')
      else point({ request, mark })
      openPanel(store, 'right', true)
      setMulti(undefined)
      chooseShot(store, item && item.kind === 'clip' ? (item.raw.shotId ?? null) : null, item ? item.item.id : undefined)
      // Locate by identity first: a later step may have shifted the clip. Never select a neighbour of a removed item.
      if (item) seek(item.item.start)
      else if (local.rev === store.state.rev) seek(mark.before?.start ?? mark.after?.start ?? 0)
      else pause()
    },
    [cut, desk, local, pause, seek, store],
  )
  /** What the button of a section of the panel at the right carries. */
  const opens = (section: Panel) => ({
    side: 'right' as const,
    open: panel === section,
    set: (open: boolean) => (open ? show(section) : closeSide()),
  })
  const saveAs = () => {
    if (readOnly) return
    const copy = storedCut(copyCut(cut, randomId(), '剪辑 ' + (episode.cuts.length + 1)))
    openVersion(copy, () => show('versions'))
  }
  const assemble = (shots: { id: string }[]) => {
    try {
      const ids = shots.map(({ id }) => id)
      update(takeShots(doc, episode, cut, backend, ids))
    } catch (error) {
      message(error)
    }
  }
  const place = (file: FilmSource, at: number, destination: Destination, take?: { inFrame: number; frames: number }) => {
    if (readOnly) return
    try {
      const result = placeSource(cut, file, at, destination, take)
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
      monitor
        ? chosenOverlay && !chosenOverlay.excluded && chosenOverlay.start <= frame && frame < endOf(chosenOverlay)
          ? chosenOverlay.id
          : range?.clip.id
        : (e.target as Element).closest<HTMLElement>('[data-film-clip]')?.dataset.filmClip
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
  const addCaption = (title: boolean) => {
    const start = marked?.start ?? frame
    const end = markers.end !== undefined && marked ? marked.end : start + cut.fps * 2
    if (cut.locked.includes('captions')) {
      toast('字幕轨已锁定')
      return
    }
    // Only subtitles take an unused line of dialogue from the shot.
    const clip = !title && head.at(start)
    const sound = clip && story.shots.find(({ id }) => id === clip.clip.shotId)?.sound
    const text = clip && sound ? (uncaptioned(sound, played.captions, clip.start, clip.end)[0] ?? '') : ''
    const id = randomId()
    const next = apply(() => {
      const layer = title ? { lane: nextLane(cut.captions), style: { size: 8, y: 55 } } : !text ? { review: true } : {}
      return { ...cut, captions: [...cut.captions, { id, text, start, frames: end - start, ...layer }] }
    })
    if (next) {
      jump(id, next)
      show('inspector')
    }
  }
  const inside = target && target.start < frame && frame < endOf(target)
  const split = () => {
    if (!inside || !target) {
      toast('请将播放头移到片段内')
      return
    }
    const nextId = randomId()
    if (edit({ type: 'split', clip: target.id, at: frame - target.start, nextId })) {
      select(nextId, 'shotId' in target ? target.shotId : undefined)
      if (panel === 'changes') store.set({ agentVisit: null })
      setAsked('inspector')
    }
  }
  const trim = (start: boolean) => {
    if (!inside || !target) return
    const ends = start ? { start: frame } : { frames: frame - target.start }
    if ('track' in target) edit({ type: 'trimSound', sound: target.id, ...ends })
    else if ('text' in target) edit({ type: 'trimCaption', caption: target.id, ...ends })
    else if (!start) edit({ type: 'rippleTrim', clip: target.id, frames: frame - target.start })
    else if (edit({ type: 'trimStart', clip: target.id, frames: endOf(target) - frame }) && !chosenOverlay) seek(target.start)
  }
  const toBoard = () => {
    pause()
    goTo(store, { workspace: 'board' })
  }
  const showShot = (clip: string, shot: string | undefined) => {
    pause()
    goTo(store, { workspace: 'board', shot: shot ?? null, clip })
  }
  const showExport = async (packageOnly = false) => {
    pause()
    // What is under way is of the cut as it was saved then.
    if (!exportUnderWay(store.state)) {
      const visit = store.operation()
      if (!(await editor.flush()) || !visit.here()) return
    }
    setHandoff(packageOnly)
    store.set({ exportDialog: {} })
  }

  useEffect(() => {
    if (comparing) return
    const handler = (e: KeyboardEvent) => {
      if (
        store.state.exportDialog ||
        store.state.place.place !== 'canvas' ||
        held() ||
        e.defaultPrevented ||
        e.isComposing ||
        (e.target instanceof Element &&
          (e.target.closest(
            'input,textarea,select,[contenteditable=true],[role=dialog],[role=separator],[role=slider]:not(.film-ruler),.film-source,.film-box-tool,.film-mask-shape,.film-speed-curve,.film-create,.film-studio,.agent-line,.film-agent-open,.film-agent-marks',
          ) ||
            (e.key.startsWith('Arrow') && e.target.closest('.film-monitor-target'))))
      )
        return
      const key = e.key.toLowerCase()
      if (e.ctrlKey || e.metaKey) {
        if (key === 's' && e.shiftKey) saveAs()
        else if (key === 'a') selectMany(items.map((item) => item.id))
        else if (key === 'g' && !readOnly) group(!e.shiftKey)
        else if (key === 'd' && !readOnly) duplicate()
        else return
      } else if (key === 'f') void toggleFullscreen()
      else if ((key === 'delete' || key === 'backspace') && !readOnly && selectedIds.length) remove()
      else if (key === 'c' && !readOnly) split()
      else if (key === 'b') setLibrary(!library)
      else if (key === 'r' && !readOnly) replace()
      else if ((key === '[' || key === ']') && !readOnly && inside) trim(key === '[')
      else if (!head.handleKey(key, e.shiftKey)) return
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
  const openReviews = useMemo(
    () => episode.reviews.filter((r) => r.cutId === cut.id && r.status === 'open' && !r.finding?.ignored),
    [episode.reviews, cut.id],
  )
  const findings = useMemo(
    () =>
      openReviews
        .filter((review) => review.finding)
        .map((review) => ({ id: review.id, text: review.text, frame: Math.min(length, reviewFrame(review, cut, episode)) })),
    [openReviews, length, cut, episode],
  )
  const editView = {
    store,
    editor,
    episode,
    cut,
    selectedIds,
    frame: displayFrame,
    ...(marked && { range: marked }),
    ...(box && { box }),
    readOnly,
    onSeek: seek,
    onClose: closeSide,
  }
  const previewTools = {
    ...previewAudio,
    onInspect(id: string) {
      leave(
        store,
        () => {
          jump(id)
          show('inspector')
        },
        '打开片段',
      )
    },
    onVersion(id: string, compare: boolean) {
      if (compare) {
        pause()
        setComparison({ left: cut.id, right: id, mode: 'split' })
        show('versions')
      } else
        openVersion(id, () => {
          setFrame(0)
          show('versions')
        })
    },
  }
  const compareTake = (id: string) => {
    select(id)
    head.locate(id)
    setProofCut(cut.id)
  }
  const take = (chosen && !chosenOverlay && !chosen.excluded ? chosen : range?.clip) ?? played.clips[0]
  return (
    <>
      {comparing && (
        <TakeDesk
          store={store}
          editor={editor}
          episode={episode}
          cut={cut}
          played={played}
          index={proofIndex}
          readOnly={readOnly}
          onSelect={compareTake}
          onEdit={edit}
          onChange={update}
          onClose={() => {
            left.current = true
            setProofCut(undefined)
          }}
        />
      )}
      {/* Under the desk the panels go on with their work and keep what was typed in them. */}
      <main ref={page} className="film-workspace" aria-label="剪辑" inert={comparing} onDragEnd={() => setDropTarget(undefined)}>
        <div className="film-commandbar">
          <select aria-label="剪辑版本" value={cut.id} onChange={({ target: { value } }) => openVersion(value)}>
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
          {!right && !region?.boxing && range && !range.clip.source && !readOnly && head.direction === 'paused' && !dropTarget && (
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
          {take && (
            <button
              ref={compareButton}
              type="button"
              className="film-tool"
              onClick={() => {
                if (review) store.set({ agentVisit: null })
                setRegion(undefined)
                setAudition(undefined)
                compareTake(take.id)
              }}
            >
              <icon.Compare />
              对比画面
            </button>
          )}
          <span className="film-spacer" />
          <PanelButton className="film-tool" aria-label="剪辑设置" {...opens('settings')}>
            {cut.width} × {cut.height} · {cut.fps} fps <icon.Settings />
          </PanelButton>
          <PanelButton className="film-tool" {...opens('tools')}>
            AI 工具
            {working ? (
              <StatusDot tone="info" label="处理中" />
            ) : (
              waiting?.left && panel !== 'tools' && <StatusDot tone={waiting.left === '未完成' ? 'warn' : 'ok'} label={waiting.left} />
            )}
          </PanelButton>
          <PanelButton className="film-tool" {...opens('versions')}>
            版本
          </PanelButton>
          <PanelButton className="film-tool" aria-label="批注" {...opens('comments')}>
            批注{openReviews.length > 0 && <b>{openReviews.length}</b>}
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
        {leaving && (
          <ConfirmBar
            question={{
              text: ending(leaving.what)
                .map(({ tool, left, stopped }) =>
                  left
                    ? `「${tool}」待确认，${leaving.what}会放弃。`
                    : stopped
                      ? `「${tool}」处理中，${leaving.what}会停止${stopped === PAID_STOP ? '，已发出的请求仍可能计费' : ''}。`
                      : `「${tool}」处理中，${leaving.what}后看不到结果。`,
                )
                .join(''),
              actionLabel: leaving.what,
              danger: true,
              run: () => {
                for (const { left, stopped, stop } of doing) if (!left && stopped) stop()
                leaving.go()
              },
            }}
            onClose={() => setLeaving(undefined)}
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
                onUse={(file) => add(file)}
                onPreview={(file) => {
                  pause()
                  setSourceAsset(file.asset)
                }}
                preview={
                  source && (
                    <SourceMonitor
                      key={sourceKey}
                      source={source}
                      cut={cut}
                      marks={zones[sourceKey] ?? {}}
                      onMark={(marks) => setZones((zones) => ({ ...zones, [sourceKey]: marks }))}
                      {...(replacement && { replaceId: replacement })}
                      pastPicture={frame > pictureEnd}
                      readOnly={readOnly}
                      playing={playing || reverse || comparing || audition === 'preview'}
                      onPlay={() => {
                        pause()
                        setAudition('source')
                      }}
                      onPlace={(file, destination, take) => place(file, frame, destination, take)}
                    />
                  )
                }
                onClose={() => setLibrary(false)}
                {...(chosen?.shotId ? { shotId: chosen.shotId } : {})}
              />
            </SidePart>
          )}
          <section className="film-program" ref={program}>
            <div className="film-monitor-wrap" {...(!right && !region?.boxing && dropEvents(true))}>
              {!right && dropTarget && (
                <span className="film-drop">{dropTarget === 'append' ? '追加到末尾' : ripple ? '波纹替换' : '替换画面 · 保持时长'}</span>
              )}
              {comparison && right ? (
                <CompareMonitor
                  left={played}
                  right={right}
                  mode={comparison.mode}
                  frame={displayFrame}
                  playing={playing}
                  onSeek={setFrame}
                  onPause={pause}
                  resolution={resolution}
                  {...(loop && { loop })}
                />
              ) : length ? (
                <PreviewCache store={store} episode={episode} cut={cut} {...(marked && { range: marked })}>
                  <Monitor
                    cut={played}
                    frame={displayFrame}
                    boxing={!!region?.boxing}
                    {...(box && { box })}
                    {...(!readOnly && boxTarget && { onBox: markBox })}
                    playing={playing}
                    onSeek={setFrame}
                    onPause={pause}
                    resolution={resolution}
                    {...(loop && { loop })}
                    {...(selected && { selected })}
                    onSelect={(id) => {
                      select(id)
                      inspectSelection()
                    }}
                    {...(!reviewing &&
                      !readOnly &&
                      !reverse &&
                      !chosen?.protected &&
                      !cut.locked.includes('picture') && { onTransform: transform })}
                    {...(!reviewing &&
                      !readOnly &&
                      !cut.locked.includes('captions') && {
                        onCaptionHeight: (captionHeight: number) => update({ ...cut, captionHeight }),
                        onCaptionPosition: (id, y, x, delta) =>
                          update({
                            ...cut,
                            captions: cut.captions.map((c) => (c.id === id ? placeCaption(c, { x, y }, delta) : c)),
                          }),
                      })}
                  />
                </PreviewCache>
              ) : (
                <div className="film-start">
                  <icon.Film />
                  <h2>{story.shots.length ? '从分镜开始剪辑' : '添加素材'}</h2>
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
              {fullscreen && (
                <input
                  type="range"
                  aria-label="全屏播放头"
                  min={0}
                  max={length}
                  value={frame}
                  aria-valuetext={timecode(frame, cut.fps)}
                  onChange={(e) => seek(Number(e.target.value))}
                />
              )}
              {head.transport}
              <div className="film-edit-tools">
                {!readOnly && !right && !(reviewing && toAll) && (
                  <button
                    type="button"
                    className="film-tool film-box-toggle"
                    aria-label="框选画面"
                    aria-pressed={!!region?.boxing}
                    data-tip={
                      region?.boxing
                        ? '取消框选'
                        : !boxTarget
                          ? '请先定位到有画面的帧'
                          : panel === 'tools' && runs('studio', tool)
                            ? '框选处理区域'
                            : reviewing
                              ? '框选批注区域'
                              : '框选画面，交给小派或智能重构'
                    }
                    disabled={!boxTarget}
                    onClick={toggleBox}
                  >
                    <icon.Area />
                    <span>框选</span>
                  </button>
                )}
                {head.markTools}
                <select
                  aria-label="预览分辨率"
                  data-tip="预览分辨率"
                  value={resolution}
                  onChange={(e) => setResolution(Number(e.target.value))}
                >
                  <option value={1}>全分辨率</option>
                  <option value={0.5}>1/2</option>
                  <option value={0.25}>1/4</option>
                </select>
                <button
                  type="button"
                  className="film-tool"
                  aria-label={fullscreen ? '退出全屏' : '全屏预览'}
                  data-tip={fullscreen ? '退出全屏 Esc' : '全屏预览 F'}
                  disabled={!length && !fullscreen}
                  onClick={() => void toggleFullscreen()}
                >
                  {fullscreen ? <icon.Close /> : <icon.Viewfinder />}
                </button>
              </div>
            </div>
          </section>
          {review && desk && (
            <SidePart id="panel agent changes" label="小派改动" at={review.id} close={closeSide}>
              <AgentChanges
                key={`${desk.turn}:${review.id}`}
                store={store}
                desk={desk}
                visit={review}
                refreshing={loading}
                cut={review === local ? cut : undefined}
                pointed={pointed?.request === request ? pointed?.mark : undefined}
                readOnly={readOnly}
                {...previewAudio}
                onLocate={locateChange}
                onClose={closeSide}
              />
            </SidePart>
          )}
          {panel === 'inspector' && selected && (
            <SidePart id="panel inspector" label="检视器" at={selected} close={closeSide}>
              <Inspector
                cut={cut}
                selected={selected}
                showWords={edited?.piece === selected}
                selectedIds={selectedIds}
                {...(marked && { range: marked })}
                {...(own &&
                  !readOnly && {
                    onTrackMask: (id: string, index: number) => analyze({ type: 'trackMask', id, index }),
                    onMatchCut: (id: string) => analyze({ type: 'matchCut', id }),
                  })}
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
          {tooled && (
            <SidePart id="panel tools" label="AI 工具" at={cut.id} close={closeSide}>
              <AiTools
                shown={panel === 'tools'}
                onWork={onWork}
                {...editView}
                {...previewTools}
                {...(analysis && { analysis, onStarted: () => setAnalysis(undefined) })}
                {...(finding && { finding })}
                onImportCaptions={() => show('settings')}
                onRange={setMarkers}
                onZoom={(range) => setZoom({ ...range })}
                {...(!readOnly && boxTarget && { onBox: toggleBox })}
                onHandoff={() => void showExport(true)}
              />
            </SidePart>
          )}
          {panel === 'comments' && (
            <SidePart id="panel comments" label="批注" at={cut.id} close={closeSide}>
              <Comments
                key={reviewer}
                {...editView}
                reviewer={reviewer}
                seen={seen}
                author={principal.name}
                onChange={changeVersions}
                onReview={openReview}
                onAudience={setToAll}
                length={length}
                {...previewAudio}
                onSeek={seekReview}
                boxing={!!region?.boxing}
                {...(!readOnly && boxTarget && { onBox: toggleBox })}
              />
            </SidePart>
          )}
          {panel === 'versions' && (
            <SidePart id="panel versions" label="版本" at={episode.id} close={closeSide}>
              <Versions
                store={store}
                episode={episode}
                seen={seen}
                frame={frame}
                readOnly={readOnly}
                onChange={changeVersions}
                onOpen={openVersion}
                onSeek={seek}
                {...(comparison && { compare: comparison })}
                onCompare={setComparison}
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
                    {!readOnly && (
                      <>
                        <button
                          type="button"
                          className="film-tool"
                          data-tip="对白出现时降低背景声和配乐音量"
                          disabled={!played.sounds.length}
                          onClick={() => {
                            const next = apply(() => balanceAudio(cut))
                            if (next && equal(cut, next)) toast('没有需要压低的背景声或配乐')
                          }}
                        >
                          <icon.Headphones />
                          自动混音
                        </button>
                        <ImportCaptions key={cut.id} store={store} cut={cut} onChange={update} />
                      </>
                    )}
                    {pictures
                      .filter((c) => c.excluded)
                      .map((c) => (
                        <button
                          type="button"
                          className="film-tool"
                          key={c.id}
                          disabled={readOnly || c.protected}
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
            agentButton={
              desk && latest ? (
                <PanelButton
                  side="right"
                  className="film-tool film-agent-open"
                  aria-label="小派改动"
                  data-tip={`${latest.name} · ${latest.title}`}
                  open={review === latest}
                  disabled={loading}
                  set={(open) => (open ? openCutVisit(store, desk.turn, latest) : closeSide())}
                >
                  <icon.Spark />
                  {latest.state === 'pending' ? <b>待确认 {latest.groups.length} 组</b> : `小派改动 ${desk.visits.length} 步`}
                </PanelButton>
              ) : error ? (
                <button type="button" className="film-tool" data-tip={error} onClick={() => store.set({ agentDesk: null })}>
                  重试读取小派改动
                </button>
              ) : loading ? (
                <span role="status">正在读取改动…</span>
              ) : null
            }
            {...(local && { changes: { visit: local, open: locateChange } })}
            tools={
              !readOnly && (
                <>
                  <button
                    type="button"
                    className="film-tool"
                    onClick={split}
                    disabled={!inside || ('protected' in target && target.protected)}
                    data-tip="分割 C"
                  >
                    <icon.Scissors />
                    分割
                  </button>
                  <button type="button" className="film-tool" onClick={() => addCaption(false)}>
                    字幕
                  </button>
                  <button type="button" className="film-tool" onClick={() => addCaption(true)} data-tip="添加独立标题轨">
                    标题
                  </button>
                  <button
                    type="button"
                    className="film-tool"
                    data-tip="把当前播放帧、选段和选框交给小派"
                    disabled={!length && !selectedIds.length}
                    onClick={() => void askAgent()}
                  >
                    <icon.Spark />
                    指哪改哪
                  </button>
                  {selectedIds.length > 1 && <span className="film-selection-count">已选 {selectedIds.length}</span>}
                  {canGroup && (
                    <button
                      type="button"
                      className="film-tool"
                      aria-label="编组"
                      disabled={protectedSelection}
                      data-tip={`编组 ${chordText('Mod+G')}`}
                      onClick={() => group(true)}
                    >
                      <icon.Link />
                    </button>
                  )}
                  {grouped && (
                    <button
                      type="button"
                      className="film-tool"
                      aria-label="取消编组"
                      disabled={protectedSelection}
                      data-tip={`取消编组 ${chordText('Mod+Shift+G')}`}
                      onClick={() => group(false)}
                    >
                      <icon.Unlink />
                    </button>
                  )}
                  {selected && (
                    <>
                      <button
                        type="button"
                        className="film-tool"
                        aria-label="复制片段"
                        data-tip={`复制片段 ${chordText('Mod+D')}`}
                        onClick={duplicate}
                      >
                        <icon.Copy />
                      </button>
                      <button
                        type="button"
                        className="film-tool"
                        aria-label="删除所选"
                        data-tip="删除所选 Delete"
                        disabled={protectedSelection}
                        onClick={remove}
                      >
                        <icon.Trash />
                      </button>
                    </>
                  )}
                </>
              )
            }
            cut={cut}
            frame={frame}
            {...(selected ? { selected } : {})}
            selectedIds={selectedIds}
            findings={findings}
            {...(marked && { range: marked })}
            {...(zoom && { zoom })}
            onRange={setMarkers}
            onChapters={() => openTool('章节')}
            onFinding={(id) => {
              const review = openReviews.find((r) => r.id === id)
              if (review) openReview(review, cut)
            }}
            onSelect={jump}
            onToggle={toggle}
            onMoveItems={(ids, delta) => {
              const next = apply(() => moveItems(cut, ids, delta))
              if (!next) return
              const primary = selected && ids.includes(selected) ? selected : ids[0]
              if (primary) {
                const moved = selectedTimelineItem(next, primary)?.item
                if (moved) setFrame(moved.start)
              }
            }}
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
                place(material.source, at, {
                  kind: 'audio',
                  lane: destination.lane,
                  ...(destination.track && { track: destination.track }),
                })
            }}
            onSeek={seek}
            onEdit={edit}
            onChange={update}
            readOnly={readOnly}
            audioUrl={audioUrl}
            silent={silent}
          />
        </div>
        {exporting && (
          <ExportDialog
            store={store}
            episode={episode}
            handoff={handoff}
            readOnly={readOnly}
            {...(marked && { range: marked })}
            onClose={() => store.set({ exportDialog: null })}
            onSelect={jump}
          />
        )}
      </main>
    </>
  )
}
