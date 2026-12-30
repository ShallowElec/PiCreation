import { assetUrl } from '@picreation/kernel/shared/api'
import type { CutMark, CutVisit } from '@picreation/kernel/shared/cutDesk'
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { Eye, Headphones, Link, Lock, Sound } from '../icons'
import { changedLock, lockText, type EditAction } from '@picreation/kernel/shared/editCut'
import { moveItems, selectionOf } from '@picreation/kernel/shared/montage'
import type { Chapter, FilmRange } from '@picreation/kernel/shared/productionFields'
import {
  audioTracks,
  endOf,
  filmLength,
  laidOut,
  pictureLength,
  playedCut,
  settled,
  sourceSchema,
  unplayed,
  type Cut,
  type DrawnSound,
  type FilmClip,
  type FilmSource,
  type PlayedCaption,
  type PlayedClip,
  type SoundClip,
  type Track,
} from '@picreation/kernel/shared/timeline'
import { lengthText } from '@picreation/kernel/shared/shotLength'
import { wordsOf } from '../../shared/failure'
import { toast } from '../toast'
import { GainLine } from './GainLine'
import { AgentMarks, agentRanges, ChapterStrip, FindingMarks, LABEL, time, type Finding } from './TimelineMarks'
import { sourceStart, travel } from '@picreation/kernel/shared/retime'
import type { Retime } from '@picreation/kernel/shared/effects'
import { soundName, withTrack } from '@picreation/kernel/shared/clipProperties'
import './timeline.css'

export interface TimelineProps {
  cut: Cut
  frame: number
  selected?: string
  selectedIds?: string[]
  onToggle?(id: string): void
  onMoveItems?(ids: string[], delta: number): void
  onDropSource?(
    source: FilmSource,
    at: number,
    target: { kind: 'picture' | 'overlay' | 'audio'; lane: number; track?: SoundClip['track'] },
  ): void
  /** Chooses an item, or none, as a press on an empty part of a track does. */
  onSelect(id: string | undefined): void
  onSeek(frame: number): void
  range?: FilmRange
  onRange?(range: FilmRange): void
  /** A new request from the chapter list, not a constraint on subsequent scrolling. */
  zoom?: FilmRange
  onChapters?(): void
  onEdit(action: EditAction): void
  /** Commits track controls, lane changes and gain edits as single undoable changes. */
  onChange(cut: Cut): void
  readOnly: boolean
  /** Editing actions supplied by the workspace, kept beside the timeline name. */
  tools?: ReactNode
  agentButton?: ReactNode
  changes?: { visit: CutVisit; open(mark: CutMark): void }
  /** A local-only URL resolver. It is deliberately optional so project data never stores a path. */
  audioUrl?(source: FilmSource): string | undefined
  /** What a clip, sound or caption wears while an agent is at work on it. */
  mark?(id: string): ReactNode
  /** The clips' own sounds of which nothing is heard. */
  silent?: readonly string[]
  findings?: Finding[]
  /** Opens the corresponding review and seeks to it. */
  onFinding?(id: string): void
}

type Item = (PlayedClip & { lane?: number }) | DrawnSound | PlayedCaption
type Row = { track: Track; lane: number; key: string; name: string; items: Item[]; spare?: number; opened?: boolean }
type Edge = 'start' | 'end'
interface Drag {
  row: Row
  item: Item
  edge?: Edge
  ids: string[]
  pointer: number
  x: number
  y: number
}
const MEDIA = 'application/x-picreation-media'
const labels: Record<Track, string> = {
  picture: 'V1 画面',
  captions: 'T1 字幕',
  dialogue: 'A1 对白',
  ambience: 'A2 环境',
  effects: 'A3 音效',
  music: 'A4 配乐',
}

/** Empty extra rows are drop targets in this view only. A populated lane exists by virtue of its items. */
function timelineRows(cut: Cut, laid: ReturnType<typeof laidOut>, showEmpty: boolean, open: Partial<Record<Track, number>>) {
  const rows: Row[] = []
  const byTrack = Map.groupBy(laid.sounds.values(), ({ item }) => item.track)
  const extra = new Map<Track, Row[]>()
  const add = (track: Track, items: Item[]) => {
    const lanes = Map.groupBy(items, (item) => item.lane ?? 0)
    const asked = open[track]
    const opened = !!asked && !lanes.has(asked)
    let spare = Math.max(0, ...lanes.keys()) + 1
    if (spare > 999) {
      spare = 1
      while (lanes.has(spare)) spare++
    }
    if (opened) lanes.set(asked, [])
    const layer = (lane: number, name: string): Row => ({
      track,
      lane,
      name,
      key: `${track}-${lane}`,
      items: lanes.get(lane) ?? [],
    })
    rows.push({ ...layer(0, labels[track]), spare: spare <= 999 ? spare : undefined, opened })
    const numbered = [...lanes.keys()]
      .filter(Boolean)
      .sort((a, b) => a - b)
      .map((lane) => {
        if (track === 'picture') return layer(lane, `V${lane + 1} 叠加`)
        if (track === 'captions') return layer(lane, `T${lane + 1} 标题`)
        return layer(lane, labels[track].replace(' ', `.${lane} `))
      })
    if (track === 'picture' || track === 'captions') extra.set(track, numbered.reverse())
    else rows.push(...numbered)
  }
  add('picture', [...laid.clips.values(), ...(cut.overlays ?? [])])
  add(
    'captions',
    [...laid.captions.values()].map(({ drawn }) => drawn),
  )
  for (const track of audioTracks) {
    if (track === 'dialogue' || showEmpty || byTrack.has(track)) add(track, byTrack.get(track)?.map(({ drawn }) => drawn) ?? [])
  }
  return [...extra.get('captions')!, ...extra.get('picture')!, ...rows]
}

function compatible(from: Row, to: Row) {
  if (from.track === 'picture') return to.track === 'picture' && !!from.lane === !!to.lane
  if (from.track === 'captions') return to.track === 'captions'
  return to.track !== 'picture' && to.track !== 'captions'
}

/** Only items on the dragged row switch lanes. Other members of the group keep their rows and travel in time with it. */
function switchLane(cut: Cut, from: Row, to: Row, ids: string[]): Cut {
  const moving = new Set(from.items.filter(({ id }) => ids.includes(id)).map(({ id }) => id))
  const { lane, track } = to
  if (track === 'picture') {
    const overlays = cut.overlays!.map((item) => (moving.has(item.id) ? { ...item, lane } : item))
    return { ...cut, overlays: overlays.sort((a, b) => a.lane - b.lane) }
  }
  const place = <T extends { lane?: number }>({ lane: _, ...item }: T) => (lane ? { ...item, lane } : item)
  if (track === 'captions') return settled({ ...cut, captions: cut.captions.map((c) => (moving.has(c.id) ? place(c) : c)) })
  return settled({ ...cut, sounds: cut.sounds.map((s) => (moving.has(s.id) ? { ...place(s), track } : s)) })
}

const multiple = (event: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => event.ctrlKey || event.metaKey || event.shiftKey
const fitScale = (frames: number, width: number) => Math.min(24, Math.max(1, width - LABEL - 36) / Math.max(1, frames))
/** Keep clips legible on opening. Explicitly fitting a long chapter or film may zoom out further. */
export const timelineFitScale = (frames: number, width: number) => Math.max(0.6, fitScale(frames, width))
export const timelineRulerTime = (frame: number, fps: number) => {
  const seconds = Math.floor(frame / fps)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}
/**
 * How many frames apart the ruler's times stand, an even count of `unit`: as far as the widest of them, the one at
 * `end`, needs at 13 px, with its line and padding and a gap before the next.
 */
export const rulerInterval = (end: number, fps: number, scale: number, unit: number) => {
  const digits = timelineRulerTime(end, fps).length - 1
  const room = digits * 8.5 + 4 + 6 + 8
  return 2 * unit * Math.max(1, Math.ceil(room / 2 / (unit * scale)))
}
/** A nearby playhead or edit point wins only inside the eight-screen-pixel magnetic threshold. */
export const snapToTimeline = (frame: number, candidates: readonly number[], pixelsPerFrame: number, bypass = false) => {
  const rounded = Math.max(0, Math.round(frame))
  if (bypass) return rounded
  const nearest = candidates.reduce<number | undefined>(
    (best, candidate) => (best === undefined || Math.abs(candidate - frame) < Math.abs(best - frame) ? candidate : best),
    undefined,
  )
  return nearest !== undefined && Math.abs(nearest - frame) * pixelsPerFrame <= 8 ? nearest : rounded
}
/** Finds the insertion slot while retaining the shown timeline coordinates, so a long drag can cross any number of visible clips. */
export const timelineMoveIndex = (cut: Cut, clipId: string, desiredStart: number) => {
  const moving = cut.clips.findIndex((clip) => clip.id === clipId)
  if (moving === -1) return undefined
  const target = Math.max(0, Math.round(desiredStart))
  let start = 0
  let insertion = 0
  for (let index = 0; index < cut.clips.length; index++) {
    const clip = cut.clips[index]!
    const frames = clip.excluded ? 0 : clip.frames
    if (index !== moving && target < start + frames / 2) return insertion
    if (index !== moving) insertion++
    start += frames
  }
  return insertion
}

/** Every tick lands on a frame and every second starts a fresh group. */
function tickFrames(fps: number, scale: number, minPixels: number, unit = 1) {
  let step = unit
  while (step < fps && (step * scale < minPixels || fps % step !== 0)) step += unit
  return step
}

/** Only the clock needs to render as the pointer crosses frames. The line follows the pointer, not the magnetic seek target. */
function FrameReadout({
  scroll,
  guide,
  scale,
  end,
  frame,
  fps,
}: {
  scroll: RefObject<HTMLDivElement | null>
  guide: RefObject<HTMLSpanElement | null>
  scale: number
  end: number
  frame: number
  fps: number
}) {
  const space = useRef<HTMLSpanElement>(null)
  const pointer = useRef<globalThis.PointerEvent | null>(null)
  const [at, setAt] = useState<number>()
  useEffect(() => {
    const viewport = scroll.current!
    const line = guide.current!
    const slot = space.current!
    let pending: number | undefined
    const hide = () => {
      line.hidden = true
      setAt(undefined)
    }
    const leave = () => {
      pointer.current = null
      hide()
    }
    const draw = () => {
      pending = undefined
      if (!pointer.current) return
      const { clientX, clientY } = pointer.current
      const box = viewport.getBoundingClientRect()
      const x = clientX - box.left
      const y = clientY - box.top
      const position = x + viewport.scrollLeft
      const offset = position - LABEL
      if (x < LABEL || x >= viewport.clientWidth || y < 0 || y >= viewport.clientHeight || offset > Math.round(end * scale)) {
        hide()
        return
      }
      const anchor = clientX - slot.getBoundingClientRect().left
      line.style.transform = `translateX(${position}px)`
      line.hidden = false
      slot.style.setProperty('--pointer', `${anchor}px`)
      setAt(Math.min(end, Math.round(offset / scale)))
    }
    const schedule = () => {
      if (pointer.current && pending === undefined) pending = requestAnimationFrame(draw)
    }
    const move = (event: globalThis.PointerEvent) => {
      if (event.buttons || event.pointerType === 'touch') return leave()
      pointer.current = event
      schedule()
    }
    const resize = new ResizeObserver(schedule)
    resize.observe(viewport)
    resize.observe(slot)
    viewport.addEventListener('pointermove', move)
    viewport.addEventListener('pointerdown', leave, true)
    viewport.addEventListener('pointerleave', leave)
    viewport.addEventListener('pointercancel', leave)
    viewport.addEventListener('scroll', schedule)
    window.addEventListener('blur', leave)
    schedule()
    return () => {
      if (pending !== undefined) cancelAnimationFrame(pending)
      resize.disconnect()
      viewport.removeEventListener('pointermove', move)
      viewport.removeEventListener('pointerdown', leave, true)
      viewport.removeEventListener('pointerleave', leave)
      viewport.removeEventListener('pointercancel', leave)
      viewport.removeEventListener('scroll', schedule)
      window.removeEventListener('blur', leave)
    }
  }, [scroll, guide, scale, end])
  const delta = at === undefined ? 0 : at - frame
  return (
    <span className="film-spacer" ref={space}>
      {at !== undefined && (
        <span className="pia-readout">
          指针<span className="pia-timecode">{time(at, fps)}</span>
          <span className="pia-delta">
            {delta > 0 ? '+' : ''}
            {delta} 帧
          </span>
        </span>
      )}
    </span>
  )
}

type DecodedWave = { sampleRate: number; values: Float32Array }
/** The largest file read for a waveform, as the page holds all of it: a video's sound comes with its pictures. */
const WAVE_BYTES = 256 * 2 ** 20
const decodedWaves = new Map<string, Promise<DecodedWave>>()

function decodedWave(url: string) {
  const cached = decodedWaves.get(url)
  if (cached) return cached
  const next = (async () => {
    const context = new AudioContext()
    try {
      const response = await fetch(url)
      if (Number(response.headers.get('content-length')) > WAVE_BYTES) {
        await response.body?.cancel()
        throw new Error('the file is too large')
      }
      const data = await response.arrayBuffer()
      const decoded = await context.decodeAudioData(data)
      return { sampleRate: decoded.sampleRate, values: decoded.getChannelData(0).slice() }
    } finally {
      await context.close()
    }
  })()
  decodedWaves.set(url, next)
  void next.catch(() => decodedWaves.delete(url))
  return next
}

const wavePeaks = (
  wave: DecodedWave,
  item: { inFrame: number; frames: number; speed: number; retime?: Retime },
  fps: number,
  bars: number,
  sourceDuration?: number,
) => {
  const limit =
    sourceDuration === undefined ? wave.values.length : Math.min(wave.values.length, Math.floor(sourceDuration * wave.sampleRate))
  const start = sourceStart(item)
  const reverse = item.retime?.reverse
  const length = reverse ? travel(item, item.frames) : 0
  const at = (bar: number) => {
    const elapsed = travel(item, (item.frames * bar) / bars)
    return Math.max(0, Math.min(limit, Math.floor(((start + (reverse ? length - elapsed : elapsed)) * wave.sampleRate) / fps)))
  }
  let prior = at(0)
  return Array.from({ length: bars }, (_, index) => {
    const next = at(index + 1)
    const end = Math.max(prior, next)
    let peak = 0
    for (let sample = Math.min(prior, next); sample < end; sample++) peak = Math.max(peak, Math.abs(wave.values[sample]!))
    prior = next
    return peak
  })
}

const AudioWave = memo(function AudioWave({
  url,
  pixels,
  inFrame,
  frames,
  speed,
  retime,
  fps,
  sourceDuration,
}: {
  url?: string
  pixels: number
  inFrame: number
  frames: number
  speed: number
  retime?: Retime
  fps: number
  sourceDuration?: number
}) {
  const [peaks, setPeaks] = useState<number[] | null>(null)
  useEffect(() => {
    if (!url || typeof AudioContext === 'undefined') {
      setPeaks(null)
      return
    }
    let live = true
    void decodedWave(url)
      .then((decoded) => {
        if (live)
          setPeaks(
            wavePeaks(
              decoded,
              { inFrame, frames, speed, retime },
              fps,
              Math.max(1, Math.min(1024, Math.floor(pixels / 3))),
              sourceDuration,
            ),
          )
      })
      .catch(() => {
        if (live) setPeaks(null)
      })
    return () => {
      live = false
    }
  }, [fps, frames, inFrame, speed, retime, sourceDuration, url, pixels])
  const read = Boolean(peaks)
  return (
    <span className={`film-wave${read ? '' : ' empty'}`} aria-label={read ? '声音波形' : '未读取波形'}>
      {(peaks ?? []).map((value, i) => (
        <i key={i} style={{ '--peak': value } as CSSProperties} />
      ))}
    </span>
  )
})

function ClipThumb({ source }: { source: FilmClip['source'] }) {
  const [videoFailed, setVideoFailed] = useState(false)
  useEffect(() => setVideoFailed(false), [source?.asset])
  if (!source) return <span className="film-thumb film-thumb-empty">未生成</span>
  if (source.kind === 'image' || source.poster)
    return <img className="film-thumb" src={assetUrl(source.poster ?? source.asset)} alt="" draggable={false} />
  if (source.kind === 'video' && !videoFailed)
    return (
      <video
        className="film-thumb"
        src={assetUrl(source.asset)}
        muted
        playsInline
        preload="metadata"
        aria-label="视频首帧"
        onLoadedData={(event) => {
          event.currentTarget.currentTime = 0.001
        }}
        onError={() => setVideoFailed(true)}
      />
    )
  return <span className="film-thumb film-thumb-empty">{source.kind === 'video' ? '视频' : '素材'}</span>
}

function TrackControls({ cut, track, onChange, readOnly }: Pick<TimelineProps, 'cut' | 'onChange' | 'readOnly'> & { track: Track }) {
  const toggle = (field: 'locked' | 'muted' | 'solo' | 'sync') => {
    if (readOnly) return
    onChange(withTrack(cut, track, field, !cut[field].includes(track)))
  }
  return (
    <span className="film-track-controls">
      <button
        type="button"
        aria-label={`${labels[track]} 锁定`}
        data-tip="锁定"
        aria-pressed={cut.locked.includes(track)}
        disabled={readOnly}
        onClick={() => toggle('locked')}
      >
        <Lock />
      </button>
      {track === 'captions' ? (
        <button
          type="button"
          disabled={readOnly}
          aria-label={cut.muted.includes(track) ? '显示预览字幕' : '隐藏预览字幕'}
          data-tip="预览字幕"
          aria-pressed={!cut.muted.includes(track)}
          onClick={() => toggle('muted')}
        >
          <Eye />
        </button>
      ) : (
        track !== 'picture' && (
          <button
            type="button"
            aria-label={`${labels[track]} 静音`}
            data-tip="静音"
            aria-pressed={cut.muted.includes(track)}
            disabled={readOnly}
            onClick={() => toggle('muted')}
          >
            <Sound on={cut.muted.includes(track)} />
          </button>
        )
      )}
      {track !== 'picture' && track !== 'captions' && (
        <button
          type="button"
          aria-label={`${labels[track]} 独奏`}
          data-tip="独奏"
          aria-pressed={cut.solo.includes(track)}
          disabled={readOnly}
          onClick={() => toggle('solo')}
        >
          <Headphones />
        </button>
      )}
      {track !== 'picture' && (
        <button
          type="button"
          aria-label={`${labels[track]} 同步`}
          data-tip="同步"
          aria-pressed={cut.sync.includes(track)}
          disabled={readOnly}
          onClick={() => toggle('sync')}
        >
          <Link />
        </button>
      )}
    </span>
  )
}

export function Timeline({
  cut,
  frame,
  selected,
  selectedIds,
  onSelect,
  onToggle,
  onMoveItems,
  onDropSource,
  onSeek,
  range,
  onRange,
  zoom,
  onChapters,
  onEdit,
  onChange,
  readOnly,
  audioUrl,
  mark: agentMark,
  silent,
  tools,
  agentButton,
  changes,
  findings,
  onFinding,
}: TimelineProps) {
  const [magnification, setMagnification] = useState<number | FilmRange>()
  const lastZoom = useRef(zoom)
  const [width, setWidth] = useState(960)
  const [hidden, setHidden] = useState<string[]>([])
  const [showEmpty, setShowEmpty] = useState(false)
  const [open, setOpen] = useState<Partial<Record<Track, number>>>({})
  const drag = useRef<Drag | null>(null)
  const target = useRef<HTMLElement | null>(null)
  const opening = useRef<string | undefined>(undefined)
  const trackRef = useRef<HTMLDivElement>(null)
  const guideRef = useRef<HTMLSpanElement>(null)
  const selectedRef = useRef<HTMLButtonElement>(null)
  const pressed = useRef<string | undefined>(undefined)
  const suppressClick = useRef<string | undefined>(undefined)
  const laid = useMemo(() => laidOut(cut), [cut])
  const rows = useMemo(() => timelineRows(cut, laid, showEmpty, open), [cut, laid, open, showEmpty])
  const active = useMemo(() => new Set(selectedIds ?? (selected ? selectionOf(cut, [selected]) : [])), [cut, selected, selectedIds])
  const chosen = useMemo(() => rows.find((row) => row.items.some((item) => item.id === selected))?.key, [rows, selected])
  const folded = !!chosen && hidden.includes(chosen)
  const cutOff = useMemo(() => unplayed(cut), [cut])
  const { picture, length, over } = useMemo(() => {
    const played = playedCut(cut)
    const picture = pictureLength(played)
    return { picture, length: filmLength(played), over: played.sounds.filter((sound) => endOf(sound) > picture) }
  }, [cut])
  const repair = picture > 0 && (over.length === 1 ? over[0] : over.find((sound) => sound.id === selected))
  const chapters = useMemo(() => cut.chapters?.filter((item) => endOf(item) <= length), [cut.chapters, length])
  const { points, end } = useMemo(() => {
    const points: number[] = []
    let end = Math.max(length, cut.fps * 8)
    for (const { items } of rows)
      for (const item of items) {
        points.push(item.start, endOf(item))
        end = Math.max(end, endOf(item))
      }
    if (chapters)
      for (const item of chapters) {
        points.push(item.start)
        if (item.frames > 1) points.push(endOf(item))
      }
    if (range) points.push(range.start, range.end)
    return { points, end }
  }, [rows, length, cut.fps, chapters, range])
  const scale =
    typeof magnification === 'number'
      ? magnification
      : magnification
        ? fitScale(magnification.end - magnification.start, width)
        : timelineFitScale(end, width)
  const visit = changes?.visit
  const ranges = useMemo(() => visit && agentRanges(visit), [visit])
  const rulerEnd = Math.max(end, ranges?.end ?? 0)
  const pixels = LABEL + Math.max(width - LABEL, rulerEnd * scale + 36)
  const x = (at: number) => at * scale
  const coarse = x(cut.fps) < 6
  const minor = coarse ? cut.fps * Math.ceil(6 / x(cut.fps)) : tickFrames(cut.fps, scale, 6)
  const major = coarse ? minor * Math.ceil(20 / x(minor)) : tickFrames(cut.fps, scale, 20, minor)
  const unit = coarse ? major : cut.fps
  const interval = rulerInterval(rulerEnd, cut.fps, scale, unit)
  const rulerLabels = useMemo(
    () =>
      Array.from({ length: Math.floor(rulerEnd / interval) + 1 }, (_, i) => (
        <span key={i} style={{ left: i * interval * scale }}>
          {timelineRulerTime(i * interval, cut.fps)}
        </span>
      )),
    [rulerEnd, interval, scale, cut.fps],
  )
  const minimum = Math.min(0.6, fitScale(end, width))
  const smaller = scale > 1 ? Math.max(1, scale - 1) : scale > 0.6 ? 0.6 : Math.max(minimum, scale / 2)
  const snap = (at: number, bypass: boolean) => snapToTimeline(at, [0, frame, ...points], scale, bypass)
  const fromPointer = (event: Pick<PointerEvent, 'clientX' | 'altKey'>) => {
    const viewport = trackRef.current!
    return snap((event.clientX - viewport.getBoundingClientRect().left + (viewport.scrollLeft ?? 0) - LABEL) / scale, event.altKey)
  }
  const openChapter = useCallback(
    (item: Chapter) => {
      const scope = { start: item.start, end: endOf(item) }
      onSeek(item.start)
      onRange?.(scope)
      if (item.kind === 'chapter') setMagnification((current) => (typeof current === 'object' ? scope : current))
    },
    [onSeek, onRange],
  )
  useLayoutEffect(() => setMagnification(undefined), [cut.id, cut.fps, end])
  useLayoutEffect(() => {
    if (zoom !== lastZoom.current) {
      lastZoom.current = zoom
      if (zoom) setMagnification(zoom)
    }
  }, [zoom])
  useLayoutEffect(() => {
    const element = trackRef.current
    if (!element) return
    const update = () => setWidth(element.clientWidth || 960)
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    if (!opening.current) return
    trackRef.current?.querySelector(`[data-lane="${opening.current}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    opening.current = undefined
  }, [open])
  useLayoutEffect(() => {
    if (chosen && pressed.current !== selected)
      setHidden((current) => (current.includes(chosen) ? current.filter((key) => key !== chosen) : current))
  }, [selected, chosen])
  // What was pressed here is in sight, and moved from under the pointer it would have the click land on another. The scale
  // counts too, as the first one holds only until the timeline has its width.
  useEffect(() => {
    const own = pressed.current === selected
    pressed.current = undefined
    if (!own && !folded) selectedRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [selected, chosen, folded, scale])
  useEffect(() => {
    const viewport = trackRef.current!
    if (!viewport.clientWidth || drag.current) return
    const position = frame * scale
    const visible = viewport.clientWidth - LABEL
    if (position < viewport.scrollLeft || position > viewport.scrollLeft + visible - 2)
      viewport.scrollLeft = Math.max(0, position - visible / 3)
  }, [frame, scale])
  // A deliberate section zoom takes precedence over revealing an earlier clip selection.
  useEffect(() => {
    if (typeof magnification === 'object' && trackRef.current) trackRef.current.scrollLeft = Math.max(0, magnification.start * scale - 18)
  }, [magnification, scale])

  const press = (id: string, toggle = false) => {
    pressed.current = id
    if (toggle && onToggle) onToggle(id)
    else onSelect(id)
  }
  const canEdit = (track: Track) => !readOnly && !cut.locked.includes(track)
  const idsFor = (id: string) => (active.has(id) ? [...active] : selectionOf(cut, [id]))
  const trim = (row: Row, item: Item, edge: Edge, by: number, ripple: boolean) => {
    if (!by || !canEdit(row.track)) return
    const frames = Math.max(1, item.frames + (edge === 'start' ? -by : by))
    if (row.track === 'picture') {
      if (edge === 'start') return onEdit({ type: 'trimStart', clip: item.id, frames })
      if (!row.lane && !ripple) {
        const index = cut.clips.findIndex((clip) => clip.id === item.id)
        const next = cut.clips[index + 1]
        if (!cut.clips[index]!.excluded && next && !next.excluded)
          return onEdit({ type: 'roll', left: item.id, frames: frames - item.frames })
      }
      return onEdit({ type: 'rippleTrim', clip: item.id, frames })
    }
    const change = edge === 'start' ? { start: endOf(item) - frames } : { frames }
    if (row.track === 'captions') onEdit({ type: 'trimCaption', caption: item.id, ...change })
    else onEdit({ type: 'trimSound', sound: item.id, ...change })
  }
  const move = (from: Row, to: Row, item: Item, ids: string[], delta: number) => {
    const across = from.key !== to.key
    if (readOnly || (!across && !delta)) return
    if (!compatible(from, to)) {
      toast('请选择同类型的叠加轨、文字轨或音轨')
      return
    }
    const locked = cut.locked.find(
      (track) => track === to.track || rows.some((row) => row.track === track && row.items.some((v) => ids.includes(v.id))),
    )
    if (locked) {
      toast(lockText(locked))
      return
    }
    if (!across && onMoveItems) return onMoveItems(ids, delta)
    if (!across && ids.length === 1 && !(from.track === 'picture' && from.lane)) {
      const start = item.start + delta
      if (from.track === 'picture') {
        const index = cut.clips.findIndex((clip) => clip.id === item.id)
        const to = timelineMoveIndex(cut, item.id, start)
        if (to !== undefined && to !== index) onEdit({ type: 'moveClip', clip: item.id, to })
      } else if (from.track === 'captions') onEdit({ type: 'moveCaption', caption: item.id, start })
      else onEdit({ type: 'moveSound', sound: item.id, start })
      return
    }
    try {
      const moved = delta ? moveItems(cut, ids, delta) : cut
      const next = across ? switchLane(moved, from, to, ids) : moved
      const blocked = changedLock(cut, next)
      if (blocked) toast(lockText(blocked))
      else onChange(next)
    } catch (error) {
      toast(wordsOf(error, '无法移动片段').message)
    }
  }

  // A drag updates only its guide, leaving the cut (and undo history) untouched until release.
  const mark = (lane: HTMLElement | null, at = 0) => {
    if (target.current !== lane) target.current?.removeAttribute('data-target')
    target.current = lane
    if (!lane) return
    lane.style.setProperty('--film-target', `${x(at)}px`)
    lane.setAttribute('data-target', time(at, cut.fps))
  }
  const cancel = () => {
    drag.current = null
    mark(null)
  }
  const begin = (event: PointerEvent<HTMLElement>, row: Row, item: Item, edge?: Edge) => {
    if (event.button > 0) return
    suppressClick.current = undefined
    if (!edge && multiple(event) && onToggle) {
      press(item.id, true)
      suppressClick.current = item.id
      return
    }
    if (!canEdit(row.track)) return
    const ids = idsFor(item.id)
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = {
      row,
      item,
      edge,
      ids,
      pointer: event.pointerId,
      x: event.clientX + (trackRef.current?.scrollLeft ?? 0),
      y: event.clientY,
    }
    // On a multiselection, wait for a click: a drag must leave the selection intact.
    if (edge || !active.has(item.id) || ids.length < 2) {
      press(item.id)
      suppressClick.current = item.id
    }
  }
  const trackDrag = (event: PointerEvent<HTMLElement>, commit: boolean) => {
    const current = drag.current
    if (!current || current.pointer !== event.pointerId) return
    if (!rows.includes(current.row)) return cancel()
    const { row, item, edge, ids } = current
    const viewport = trackRef.current!
    const dx = event.clientX + (viewport.scrollLeft ?? 0) - current.x
    const vertical = !edge && Math.abs(event.clientY - current.y) > 4
    const under = vertical ? document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-lane]') : null
    const lane = under && viewport.contains(under) ? under : event.currentTarget.parentElement!
    const to = lane === under ? rows.find((r) => r.key === lane.dataset.lane)! : row
    const anchor = edge === 'end' ? endOf(item) : item.start
    const raw = anchor + dx / scale
    let at = snap(raw, event.altKey)
    if (edge === 'start') {
      if (row.track === 'picture' && !row.lane && raw < 0 && (event.altKey || -x(raw) > 8)) at = Math.round(raw)
      at = Math.min(at, endOf(item) - 1)
    }
    if (edge === 'end') at = Math.max(at, item.start + 1)
    if (!commit) return mark(compatible(row, to) && canEdit(to.track) ? lane : null, Math.max(0, at))
    cancel()
    if (vertical || Math.abs(dx) > 4 || at !== anchor) suppressClick.current = item.id
    if (edge) trim(row, item, edge, at - anchor, event.shiftKey)
    else move(row, to, item, ids, at - anchor)
  }
  const dropAt = (event: DragEvent<HTMLElement>, row: Row, commit: boolean) => {
    if (!onDropSource || !event.dataTransfer.types.includes(MEDIA)) return
    if (commit) mark(null)
    // The workspace replaces the picture under the pointer, with its original Shift/ripple behaviour.
    if (row.track === 'picture' && event.target !== event.currentTarget && canEdit(row.track)) return mark(null)
    event.preventDefault()
    if (!canEdit(row.track) || row.track === 'captions') {
      event.dataTransfer.dropEffect = 'none'
      return mark(null)
    }
    const at = row.track === 'picture' && !row.lane ? Math.min(picture, fromPointer(event)) : fromPointer(event)
    if (!commit) return mark(event.currentTarget, at)
    let source: unknown
    try {
      source = JSON.parse(event.dataTransfer.getData(MEDIA))
    } catch {
      toast('无法读取拖入的素材')
      return
    }
    const parsed = sourceSchema.safeParse(source)
    if (!parsed.success) {
      toast('素材信息无效')
      return
    }
    const { track, lane } = row
    if (track === 'picture') onDropSource(parsed.data, at, { kind: lane ? 'overlay' : 'picture', lane })
    else onDropSource(parsed.data, at, { kind: 'audio', lane, track })
  }
  const renderItem = (row: Row, item: Item) => {
    const isClip = 'fit' in item
    const isSound = 'track' in item
    const name = isClip ? item.name : isSound ? soundName(item) : item.text
    const sound = isSound ? laid.sounds.get(item.id) : undefined
    const out = isClip ? item.excluded : isSound ? !sound?.played : !laid.captions.get(item.id)?.played
    const lost = cutOff.get(item.id) ?? 0
    const editable = canEdit(row.track)
    const chosen = active.has(item.id)
    const kind = isClip ? 'video' : isSound ? 'sound' : 'caption'
    return (
      <div
        key={item.id}
        className="film-slot"
        style={{ left: x(item.start), width: Math.max(2, x(item.frames)) }}
        onPointerMove={(event) => trackDrag(event, false)}
        onPointerUp={(event) => trackDrag(event, true)}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
        onKeyDown={(event) => {
          if (event.key === 'Escape') cancel()
        }}
      >
        <button
          ref={selected === item.id ? selectedRef : undefined}
          type="button"
          className={`film-item film-${kind}${chosen ? ' selected' : ''}${out ? ' excluded' : ''}`}
          data-film-clip={isClip ? item.id : undefined}
          data-tip={item.group ? '已编组 · 拖动整组' : undefined}
          aria-label={isClip ? `${name}，${item.frames} 帧` : name}
          aria-pressed={chosen}
          onClick={(event) => {
            if (suppressClick.current !== item.id) press(item.id, multiple(event))
            suppressClick.current = undefined
          }}
          onPointerDown={(event) => begin(event, row, item)}
          onKeyDown={(event) => {
            suppressClick.current = undefined
            if (event.key === 'Enter' && multiple(event) && onToggle) {
              event.preventDefault()
              press(item.id, true)
              return
            }
            if (!editable || !(event.ctrlKey || event.metaKey)) return
            const ids = idsFor(item.id)
            if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
              const options = rows.filter((candidate) => compatible(row, candidate))
              const to = options[options.indexOf(row) + (event.key === 'ArrowUp' ? -1 : 1)]
              if (to) move(row, to, item, ids, 0)
            } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              move(row, row, item, ids, event.key === 'ArrowLeft' ? -Math.min(item.start, 1) : 1)
            } else return
            event.preventDefault()
          }}
        >
          {agentMark?.(item.id)}
          {isClip ? (
            <>
              <ClipThumb source={item.source} />
              <b>{name}</b>
              {lost > 0 && (
                <span className="film-clip-lost" data-tip="素材比镜头长，结尾没有播放">
                  少 {lengthText(lost / cut.fps)}
                </span>
              )}
              <small>{time(item.frames, cut.fps)}</small>
            </>
          ) : isSound ? (
            <span className="film-sound-content">
              <span className="film-sound-title">
                <b>{name}</b>
                {silent?.includes(item.id) && <span className="film-sound-review">待复核</span>}
              </span>
              <AudioWave
                url={item.source && audioUrl?.(item.source)}
                pixels={x(item.frames)}
                inFrame={item.inFrame}
                frames={item.frames}
                speed={item.speed}
                retime={item.retime}
                fps={cut.fps}
                sourceDuration={item.source?.duration}
              />
            </span>
          ) : (
            name
          )}
          {item.group && (
            <span className="film-group">
              <Link />
            </span>
          )}
        </button>
        {editable &&
          (['end', 'start'] as const).map((edge) => {
            const label = edge === 'start' ? `调整 ${name} 入点` : `调整 ${name} 时长`
            return (
              <span
                key={edge}
                className={`film-handle ${edge}`}
                role="slider"
                aria-label={label}
                aria-valuemin={0}
                aria-valuemax={end}
                aria-valuenow={edge === 'start' ? item.start : endOf(item)}
                tabIndex={chosen ? 0 : -1}
                data-tip={edge === 'end' && isClip && !row.lane ? '调整切点 · 按住 Shift 波纹修剪' : label}
                onPointerDown={(event) => begin(event, row, item, edge)}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
                  event.preventDefault()
                  event.stopPropagation()
                  const delta = event.key === 'ArrowLeft' ? -1 : 1
                  if (edge === 'start' && !item.start && delta < 0 && !(isClip && !row.lane)) return
                  trim(row, item, edge, delta, event.shiftKey)
                }}
              />
            )
          })}
        {sound && (
          <GainLine
            sound={sound.item}
            name={name}
            first={item.start - sound.start}
            frames={item.frames}
            playhead={frame - sound.start}
            selected={chosen}
            disabled={!editable}
            onSelect={() => press(item.id)}
            onSeek={(local) => onSeek(sound.start + local)}
            onChange={(next) => onChange({ ...cut, sounds: cut.sounds.map((s) => (s.id === item.id ? next : s)) })}
          />
        )}
      </div>
    )
  }
  return (
    <section className="film-timeline" aria-label="时间线" style={{ '--film-gutter': `${LABEL}px` } as CSSProperties}>
      <header className="film-timeline-bar">
        <strong>时间线</strong>
        {agentButton}
        {tools && <span className="film-timeline-tools">{tools}</span>}
        <FrameReadout scroll={trackRef} guide={guideRef} scale={scale} end={rulerEnd} frame={frame} fps={cut.fps} />
        {onChapters && (
          <button type="button" className="film-show-empty" aria-label="管理章节和标记" onClick={onChapters}>
            章节
          </button>
        )}
        {(['ambience', 'effects', 'music'] as const).some((track) => !cut.sounds.some((s) => s.track === track)) && (
          <button type="button" className="film-show-empty" aria-pressed={showEmpty} onClick={() => setShowEmpty(!showEmpty)}>
            {showEmpty ? '隐藏空音轨' : '显示其他音轨'}
          </button>
        )}
      </header>
      <div className="film-timeline-scroll" ref={trackRef}>
        <div
          className={`film-ruler${x(cut.fps) < 22 ? ' pia-tight' : ''}`}
          style={{ width: pixels - LABEL }}
          onPointerDown={(event) => onSeek(Math.min(length, fromPointer(event)))}
          role="slider"
          aria-label="播放头"
          aria-valuemin={0}
          aria-valuemax={length}
          aria-valuenow={frame}
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft') onSeek(Math.max(0, frame - 1))
            else if (event.key === 'ArrowRight') onSeek(Math.min(length, frame + 1))
            else if (event.key === 'Home') onSeek(0)
            else if (event.key === 'End') onSeek(length)
            else return
            event.preventDefault()
          }}
        >
          {range && (
            <i
              className="film-in-out"
              aria-hidden="true"
              style={{ left: x(range.start), width: Math.max(2, x(range.end - range.start)) }}
            />
          )}
          {rulerLabels}
        </div>
        <div className="film-tracks" style={{ width: pixels }}>
          <span
            className="pia-graduations"
            aria-hidden="true"
            style={
              {
                width: x(rulerEnd),
                '--tick-second': `${x(unit)}px`,
                '--tick-major': `${x(major)}px`,
                '--tick-minor': `${x(minor)}px`,
              } as CSSProperties
            }
          />
          <i className="film-playhead" style={{ left: LABEL + x(frame) }} />
          {changes && !!ranges?.marks.length && <AgentMarks marks={ranges.marks} fps={cut.fps} scale={scale} open={changes.open} />}
          {!!chapters?.length &&
            (['chapter', 'marker'] as const).map((kind) => (
              <ChapterStrip
                key={kind}
                entries={chapters}
                kind={kind}
                scale={scale}
                fps={cut.fps}
                frame={frame}
                range={range}
                open={openChapter}
              />
            ))}
          {!!findings?.length && (
            <FindingMarks
              findings={findings}
              fps={cut.fps}
              scale={scale}
              open={(id, at) => (onFinding ? onFinding(id) : onSeek(Math.min(length, at)))}
            />
          )}
          {rows.map((row) => {
            const { track, lane, key, name, items } = row
            const collapsed = hidden.includes(key)
            const kind = track === 'picture' ? 'picture' : track === 'captions' ? 'captions' : 'audio'
            const add = track === 'picture' ? '画面叠加轨' : track === 'captions' ? '标题轨' : `${labels[track]} 音轨`
            return (
              <div className={`film-track film-${kind} ${items.length ? 'active' : 'empty'}${lane ? ' extra' : ''}`} key={key}>
                <div className="film-track-head">
                  <button
                    type="button"
                    aria-label={`${collapsed ? '展开' : '折叠'} ${name}`}
                    aria-expanded={!collapsed}
                    onClick={() => setHidden((current) => (collapsed ? current.filter((k) => k !== key) : [...current, key]))}
                  >
                    {collapsed ? '›' : '⌄'}
                  </button>
                  <b>{name}</b>
                  {lane ? (
                    <span className="film-lane-owner" data-tip={`与 ${labels[track]} 共用轨道设置`}>
                      {cut.locked.includes(track) && <Lock />}随 {labels[track].slice(0, 2)}
                    </span>
                  ) : (
                    <>
                      {row.spare && !readOnly && (
                        <button
                          type="button"
                          className="film-add-row"
                          disabled={cut.locked.includes(track)}
                          aria-label={`${row.opened ? '收起空白' : '添加'}${add}`}
                          data-tip={`${row.opened ? '收起空白' : '添加'}${add}`}
                          aria-pressed={row.opened}
                          onClick={() => {
                            const next = row.opened ? undefined : row.spare
                            opening.current = next ? `${track}-${next}` : undefined
                            setOpen({ ...open, [track]: next })
                            setHidden((current) => current.filter((k) => k !== `${track}-${next}`))
                          }}
                        >
                          {row.opened ? '−' : '＋'}
                        </button>
                      )}
                      <TrackControls cut={cut} track={track} onChange={onChange} readOnly={readOnly} />
                    </>
                  )}
                </div>
                {!collapsed && (
                  <div
                    className="film-lane"
                    aria-label={`${name} 轨道`}
                    data-lane={key}
                    onDragOver={(event) => dropAt(event, row, false)}
                    onDragLeave={() => mark(null)}
                    onDrop={(event) => dropAt(event, row, true)}
                    onPointerDown={(event) => {
                      if (event.target === event.currentTarget) onSelect(undefined)
                    }}
                  >
                    {track === 'picture' && !lane && length > picture && (
                      <span className="film-tail" style={{ left: x(picture), width: x(length - picture) }} aria-hidden="true" />
                    )}
                    {!!lane && !items.length && (
                      <span className="film-empty-lane">
                        {track === 'picture' ? '拖入画面素材' : track === 'captions' ? '拖入文字片段' : '拖入声音素材'}
                      </span>
                    )}
                    {items.map((item) => renderItem(row, item))}
                  </div>
                )}
              </div>
            )
          })}
          <span className="pia-guide" ref={guideRef} aria-hidden="true" hidden />
        </div>
      </div>
      <footer className="film-timeline-foot">
        {length > picture && (
          <span className="film-tail-info" data-tip="主轨结束后以黑色打底，叠加画面、文字和声音继续播放">
            主轨补黑 {((length - picture) / cut.fps).toFixed(2)} 秒
            {repair && !readOnly && (
              <>
                <button
                  type="button"
                  disabled={!repair.start || cut.locked.includes(repair.track)}
                  data-tip={`移动「${soundName(repair)}」`}
                  onClick={() => {
                    const previous = [...laid.clips.values()].findLast((clip) => !clip.excluded && clip.start < repair.start)
                    onEdit({ type: 'moveSound', sound: repair.id, start: previous?.start ?? 0 })
                  }}
                >
                  移到前一切点
                </button>
                <button
                  type="button"
                  disabled={cut.locked.includes('picture')}
                  data-tip={`延长至「${soundName(repair)}」结束`}
                  onClick={() => onEdit({ type: 'fixOverflow', sound: repair.id, fix: 'extendPicture' })}
                >
                  延长末镜
                </button>
              </>
            )}
          </span>
        )}
        <span className="pia-step">每格 {minor} 帧</span>
        {range && (
          <button
            type="button"
            onClick={() => {
              onSeek(range.start)
              setMagnification({ ...range })
            }}
          >
            适配选段
          </button>
        )}
        <button type="button" disabled={scale <= minimum} onClick={() => setMagnification(smaller)} aria-label="缩小时间线">
          −
        </button>
        <button type="button" onClick={() => setMagnification(fitScale(end, width))} aria-label="适配时间线">
          适配
        </button>
        <button
          type="button"
          disabled={scale >= 24}
          onClick={() => setMagnification(scale < 0.6 ? Math.min(0.6, scale * 2) : Math.min(24, scale + 1))}
          aria-label="放大时间线"
        >
          ＋
        </button>
      </footer>
    </section>
  )
}
