import { assetUrl } from '@picreation/kernel/shared/api'
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { Eye, Headphones, Link, Lock, Sound } from '../icons'
import { cutProblems, type EditAction } from '@picreation/kernel/shared/editCut'
import {
  laidOut,
  pictureLength,
  playedCut,
  unplayed,
  type Cut,
  type FilmClip,
  type FilmSource,
  type PlayedClip,
  type Track,
} from '@picreation/kernel/shared/timeline'
import { lengthText } from '@picreation/kernel/shared/shotLength'
import { soundName, withTrack } from '@picreation/kernel/shared/clipProperties'
import './timeline.css'

export interface TimelineProps {
  cut: Cut
  frame: number
  selected?: string
  /** Chooses an item, or none, as a press on an empty part of a track does. */
  onSelect(id: string | undefined): void
  onSeek(frame: number): void
  onEdit(action: EditAction): void
  /** Used for track visibility, lock, mute and sync controls. */
  onChange(cut: Cut): void
  readOnly: boolean
  /** Editing actions supplied by the workspace, kept beside the timeline name. */
  tools?: ReactNode
  /** A local-only URL resolver. It is deliberately optional so project data never stores a path. */
  audioUrl?(source: FilmSource): string | undefined
  /** What a clip, sound or caption wears while an agent is at work on it. */
  mark?(id: string): ReactNode
  /** The clips' own sounds of which nothing is heard. */
  silent?: readonly string[]
}

type Drag = {
  kind: 'clip' | 'sound' | 'caption' | 'trim'
  id: string
  startX: number
  start: number
  frames: number
  inFrame?: number
} | null
const labels: Record<Track, string> = {
  picture: 'V1 画面',
  captions: 'T1 字幕',
  dialogue: 'A1 对白',
  ambience: 'A2 环境',
  effects: 'A3 音效',
  music: 'A4 配乐',
}
const LABEL = 188
export const timelineFitScale = (frames: number, width: number) =>
  Math.max(0.6, Math.min(24, (Math.max(260, width - LABEL) - 36) / Math.max(1, frames)))
export const timelineRulerTime = (frame: number, fps: number) => {
  const seconds = Math.floor(frame / fps)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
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
const time = (frame: number, fps: number) =>
  `${String(Math.floor(frame / fps / 60)).padStart(2, '0')}:${String(Math.floor(frame / fps) % 60).padStart(2, '0')}:${String(frame % fps).padStart(2, '0')}`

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
      slot.style.setProperty('--pia-pointer', `${anchor}px`)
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

const wavePeaks = (wave: DecodedWave, inFrame: number, frames: number, fps: number, bars: number, sourceDuration?: number) => {
  const start = Math.min(wave.values.length, Math.max(0, Math.floor((inFrame / fps) * wave.sampleRate)))
  const sourceEnd =
    sourceDuration === undefined ? wave.values.length : Math.min(wave.values.length, Math.floor(sourceDuration * wave.sampleRate))
  const end = Math.min(sourceEnd, start + Math.ceil((frames / fps) * wave.sampleRate))
  const step = Math.max(1, Math.ceil((end - start) / bars))
  return Array.from({ length: bars }, (_, index) => {
    let peak = 0
    for (let point = start + index * step; point < Math.min(end, start + (index + 1) * step); point++)
      peak = Math.max(peak, Math.abs(wave.values[point]!))
    return peak
  })
}

function AudioWave({
  url,
  pixels,
  inFrame,
  frames,
  fps,
  sourceDuration,
}: {
  url?: string
  pixels: number
  inFrame: number
  frames: number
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
        if (live) setPeaks(wavePeaks(decoded, inFrame, frames, fps, Math.max(1, Math.min(1024, Math.floor(pixels / 3))), sourceDuration))
      })
      .catch(() => {
        if (live) setPeaks(null)
      })
    return () => {
      live = false
    }
  }, [fps, frames, inFrame, sourceDuration, url, pixels])
  const read = Boolean(peaks)
  return (
    <span className={`film-wave${read ? '' : ' empty'}`} aria-label={read ? '声音波形' : '未读取波形'}>
      {(peaks ?? []).map((value, i) => (
        <i key={i} style={{ '--peak': value } as CSSProperties} />
      ))}
    </span>
  )
}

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
  onSelect,
  onSeek,
  onEdit,
  onChange,
  readOnly,
  audioUrl,
  mark,
  silent,
  tools,
}: TimelineProps) {
  const [scale, setScale] = useState(3)
  const [width, setWidth] = useState(960)
  const [hidden, setHidden] = useState<Track[]>([])
  const [showEmpty, setShowEmpty] = useState(false)
  const [drag, setDrag] = useState<Drag>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const guideRef = useRef<HTMLSpanElement>(null)
  const selectedRef = useRef<HTMLButtonElement>(null)
  const pressed = useRef<string | undefined>(undefined)
  const suppressClick = useRef<string | undefined>(undefined)
  const { clips, sounds, captions } = useMemo(() => laidOut(cut), [cut])
  const cutOff = useMemo(() => unplayed(cut), [cut])
  const problems = useMemo(() => cutProblems(playedCut(cut)), [cut])
  const shown = [...sounds.values(), ...captions.values()].map(({ drawn }) => drawn)
  const end = Math.max(pictureLength(cut), ...shown.map((item) => item.start + item.frames), cut.fps * 8)
  const pixels = LABEL + Math.max(width - LABEL, end * scale + 36)
  const editPoints = () => [0, frame, ...[...clips.values(), ...shown].flatMap((item) => [item.start, item.start + item.frames])]
  const x = (at: number) => at * scale
  const minor = tickFrames(cut.fps, scale, 6)
  const major = tickFrames(cut.fps, scale, 20, minor)
  const fromPointer = (event: PointerEvent<HTMLElement>) => {
    const box = trackRef.current?.getBoundingClientRect()
    return snapToTimeline(
      (event.clientX - (box?.left ?? 0) + (trackRef.current?.scrollLeft ?? 0) - LABEL) / scale,
      editPoints(),
      scale,
      event.altKey,
    )
  }
  const fit = () => setScale(timelineFitScale(end, width))
  useLayoutEffect(() => {
    const element = trackRef.current
    if (!element) return
    const update = () => {
      const next = element.clientWidth || 960
      setWidth(next)
      setScale(timelineFitScale(end, next))
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [end])
  // What was pressed here is in sight, and moved from under the pointer it would have the click land on another. The scale
  // counts too, as the first one holds only until the timeline has its width.
  useEffect(() => {
    const own = pressed.current === selected
    pressed.current = undefined
    if (!own) selectedRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [selected, scale])
  const press = (id: string) => {
    pressed.current = id
    onSelect(id)
  }
  const editable = !readOnly
  const begin = (event: PointerEvent<HTMLElement>, next: NonNullable<Drag>, track: Track) => {
    if (!editable || cut.locked.includes(track)) return
    event.currentTarget.setPointerCapture(event.pointerId)
    setDrag({ ...next, startX: event.clientX })
    press(next.id)
  }
  const endDrag = (event: PointerEvent<HTMLElement>) => {
    if (!drag) return
    const raw = (event.clientX - drag.startX) / scale
    if (Math.abs(event.clientX - drag.startX) > 4) suppressClick.current = drag.id
    const target = snapToTimeline(drag.start + raw, editPoints(), scale, event.altKey)
    const delta = target - drag.start
    if (drag.kind === 'clip' && delta) {
      const index = cut.clips.findIndex((clip) => clip.id === drag.id)
      const to = timelineMoveIndex(cut, drag.id, target)
      if (index !== -1 && to !== undefined && to !== index) onEdit({ type: 'moveClip', clip: drag.id, to })
    }
    if (drag.kind === 'sound' && delta) onEdit({ type: 'moveSound', sound: drag.id, start: Math.max(0, drag.start + delta) })
    if (drag.kind === 'caption' && delta) onEdit({ type: 'moveCaption', caption: drag.id, start: Math.max(0, drag.start + delta) })
    if (drag.kind === 'trim' && delta) {
      const clipIndex = cut.clips.findIndex((clip) => clip.id === drag.id)
      const frames = Math.max(1, drag.frames + delta)
      if (clipIndex !== -1) {
        const clip = cut.clips[clipIndex]!
        const next = cut.clips[clipIndex + 1]
        if (!clip.excluded && next && !next.excluded) onEdit({ type: 'roll', left: clip.id, frames: frames - clip.frames })
        else onEdit({ type: 'rippleTrim', clip: clip.id, frames })
      } else onEdit({ type: 'trimSound', sound: drag.id, frames })
    }
    setDrag(null)
  }
  const hide = (track: Track) =>
    setHidden((current) => (current.includes(track) ? current.filter((item) => item !== track) : [...current, track]))
  const problemFor = (id: string) => problems.find((item) => item.id === id)
  const laneProps = {
    className: 'film-lane',
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (event.target === event.currentTarget) onSelect(undefined)
    },
  }
  const clip = (item: PlayedClip) => {
    const lost = cutOff.get(item.id) ?? 0
    return (
      <button
        key={item.id}
        ref={selected === item.id ? selectedRef : undefined}
        type="button"
        className={`film-item film-video${selected === item.id ? ' selected' : ''}${item.excluded ? ' excluded' : ''}`}
        data-film-clip={item.id}
        style={{ left: x(item.start), width: Math.max(54, item.frames * scale) }}
        aria-label={`${item.name}，${item.frames} 帧`}
        onClick={() => {
          if (suppressClick.current === item.id) {
            suppressClick.current = undefined
            return
          }
          press(item.id)
        }}
        onPointerDown={(event) => begin(event, { kind: 'clip', id: item.id, start: item.start, frames: item.frames, startX: 0 }, 'picture')}
        onPointerUp={endDrag}
      >
        {mark?.(item.id)}
        <ClipThumb source={item.source} />
        <b>{item.name}</b>
        {lost > 0 && (
          <span className="film-clip-lost" data-tip="素材比镜头长，结尾没有播放">
            少 {lengthText(lost / cut.fps)}
          </span>
        )}
        <small>{time(item.frames, cut.fps)}</small>
        {editable && (
          <span
            className="film-handle end"
            aria-label={`调整 ${item.name} 时长`}
            onPointerDown={(event) => {
              event.stopPropagation()
              begin(event, { kind: 'trim', id: item.id, start: item.start + item.frames, frames: item.frames, startX: 0 }, 'picture')
            }}
          />
        )}
      </button>
    )
  }
  return (
    <section className="film-timeline" aria-label="时间线" style={{ '--film-gutter': `${LABEL}px` } as CSSProperties}>
      <header className="film-timeline-bar">
        <strong>时间线</strong>
        {tools && <span className="film-timeline-tools">{tools}</span>}
        <FrameReadout scroll={trackRef} guide={guideRef} scale={scale} end={end} frame={frame} fps={cut.fps} />
        {(['ambience', 'effects', 'music'] as const).some((track) => !cut.sounds.some((s) => s.track === track)) && (
          <button type="button" className="film-show-empty" aria-pressed={showEmpty} onClick={() => setShowEmpty(!showEmpty)}>
            {showEmpty ? '隐藏空音轨' : '显示其他音轨'}
          </button>
        )}
        {problems.length > 0 && (
          <span className="film-problem-count">
            {problems.map((problem) => {
              const sound = sounds.get(problem.id)?.drawn
              const previous = [...clips.values()].findLast(({ start }) => start < (sound?.start ?? 0))?.start ?? 0
              return problem.kind === 'audio-overflow' && sound ? (
                <span key={problem.id} className="film-repair">
                  <button
                    type="button"
                    disabled={readOnly}
                    aria-label="移到前一切点"
                    onClick={() => onEdit({ type: 'moveSound', sound: sound.id, start: previous })}
                  >
                    移到前一切点
                  </button>
                  <button
                    type="button"
                    disabled={readOnly}
                    aria-label="延长末镜"
                    onClick={() => onEdit({ type: 'fixOverflow', sound: sound.id, fix: 'extendPicture' })}
                  >
                    延长末镜
                  </button>
                </span>
              ) : (
                <span key={problem.id}>字幕越界</span>
              )
            })}
          </span>
        )}
      </header>
      <div className="film-timeline-scroll" ref={trackRef}>
        <div
          className={`film-ruler${x(cut.fps) < 22 ? ' pia-tight' : ''}`}
          style={{ width: pixels - LABEL }}
          onPointerDown={(event) => onSeek(fromPointer(event))}
          role="slider"
          aria-label="播放头"
          aria-valuemin={0}
          aria-valuemax={end}
          aria-valuenow={frame}
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft') onSeek(Math.max(0, frame - 1))
            if (event.key === 'ArrowRight') onSeek(Math.min(end, frame + 1))
          }}
        >
          {Array.from({ length: Math.ceil(end / (cut.fps * 2)) + 1 }, (_, i) => (
            <span key={i} style={{ left: x(i * cut.fps * 2) }}>
              {timelineRulerTime(i * cut.fps * 2, cut.fps)}
            </span>
          ))}
        </div>
        <div className="film-tracks" style={{ width: pixels }}>
          <span
            className="pia-graduations"
            aria-hidden="true"
            style={
              {
                width: x(end),
                '--pia-second': `${x(cut.fps)}px`,
                '--pia-major': `${x(major)}px`,
                '--pia-minor': `${x(minor)}px`,
              } as CSSProperties
            }
          />
          <i className="film-playhead" style={{ left: LABEL + x(frame) }} />
          <div className="film-track film-picture">
            <div className="film-track-head">
              <button type="button" aria-label="折叠 V1 画面" onClick={() => hide('picture')}>
                {hidden.includes('picture') ? '›' : '⌄'}
              </button>
              <b>{labels.picture}</b>
              <TrackControls cut={cut} track="picture" onChange={onChange} readOnly={readOnly} />
            </div>
            {!hidden.includes('picture') && <div {...laneProps}>{[...clips.values()].map(clip)}</div>}
          </div>
          <div className="film-track film-captions">
            <div className="film-track-head">
              <button type="button" aria-label="折叠 T1 字幕" onClick={() => hide('captions')}>
                {hidden.includes('captions') ? '›' : '⌄'}
              </button>
              <b>{labels.captions}</b>
              <TrackControls cut={cut} track="captions" onChange={onChange} readOnly={readOnly} />
            </div>
            {!hidden.includes('captions') && (
              <div {...laneProps}>
                {[...captions.values()].map(({ drawn: item, played }) => (
                  <button
                    key={item.id}
                    ref={selected === item.id ? selectedRef : undefined}
                    type="button"
                    className={`film-item film-caption${selected === item.id ? ' selected' : ''}${played ? '' : ' excluded'}`}
                    style={{ left: x(item.start), width: Math.max(34, item.frames * scale) }}
                    onClick={() => press(item.id)}
                    onPointerDown={(event) =>
                      begin(event, { kind: 'caption', id: item.id, start: item.start, frames: item.frames, startX: 0 }, 'captions')
                    }
                    onPointerUp={endDrag}
                  >
                    {mark?.(item.id)}
                    {item.text}
                  </button>
                ))}
              </div>
            )}
          </div>
          {(['dialogue', 'ambience', 'effects', 'music'] as const)
            .filter((track) => track === 'dialogue' || showEmpty || cut.sounds.some((sound) => sound.track === track))
            .map((track) => {
              const lane = [...sounds.values()].filter(({ item }) => item.track === track)
              const collapsed = hidden.includes(track)
              return (
                <div className={`film-track film-audio${lane.length === 0 ? ' empty' : ' active'}`} key={track}>
                  <div className="film-track-head">
                    <button type="button" aria-label={`折叠 ${labels[track]}`} onClick={() => hide(track)}>
                      {collapsed ? '›' : '⌄'}
                    </button>
                    <b>{labels[track]}</b>
                    <TrackControls cut={cut} track={track} onChange={onChange} readOnly={readOnly} />
                  </div>
                  {!collapsed && (
                    <div {...laneProps}>
                      {lane.length === 0
                        ? null
                        : lane.map(({ drawn: item, played }) => {
                            const issue = problemFor(item.id)
                            return (
                              <button
                                key={item.id}
                                ref={selected === item.id ? selectedRef : undefined}
                                type="button"
                                className={`film-item film-sound${selected === item.id ? ' selected' : ''}${played ? '' : ' excluded'}${issue ? ' overflow' : ''}`}
                                style={{ left: x(item.start), width: Math.max(34, item.frames * scale) }}
                                onClick={() => {
                                  if (suppressClick.current === item.id) {
                                    suppressClick.current = undefined
                                    return
                                  }
                                  press(item.id)
                                }}
                                onPointerDown={(event) =>
                                  begin(event, { kind: 'sound', id: item.id, start: item.start, frames: item.frames, startX: 0 }, track)
                                }
                                onPointerUp={endDrag}
                              >
                                {mark?.(item.id)}
                                <span className="film-sound-content">
                                  <span className="film-sound-title">
                                    <b>{soundName(item)}</b>
                                    {silent?.includes(item.id) && <span className="film-sound-review">待复核</span>}
                                  </span>
                                  <AudioWave
                                    url={item.source && audioUrl?.(item.source)}
                                    pixels={x(item.frames)}
                                    inFrame={item.inFrame}
                                    frames={item.frames * item.speed}
                                    fps={cut.fps}
                                    sourceDuration={item.source?.duration}
                                  />
                                </span>
                                {issue && (
                                  <span className="film-sound-overflow" style={{ width: x(issue.end - issue.pictureEnd) }}>
                                    声音超出 {((issue.end - issue.pictureEnd) / cut.fps).toFixed(2)} 秒
                                  </span>
                                )}
                                <span
                                  className="film-handle end"
                                  aria-label={`调整 ${soundName(item)} 时长`}
                                  onPointerDown={(event) => {
                                    event.stopPropagation()
                                    begin(
                                      event,
                                      { kind: 'trim', id: item.id, start: item.start + item.frames, frames: item.frames, startX: 0 },
                                      track,
                                    )
                                  }}
                                />
                              </button>
                            )
                          })}
                    </div>
                  )}
                </div>
              )
            })}
          <span className="pia-guide" ref={guideRef} aria-hidden="true" hidden />
        </div>
      </div>
      <footer className="film-timeline-foot">
        <span className="pia-step">每格 {minor} 帧</span>
        <button type="button" onClick={() => setScale((value) => Math.max(1, value - 1))} aria-label="缩小时间线">
          −
        </button>
        <button type="button" onClick={fit} aria-label="适配时间线">
          适配
        </button>
        <button type="button" onClick={() => setScale((value) => Math.min(16, value + 1))} aria-label="放大时间线">
          ＋
        </button>
      </footer>
    </section>
  )
}
