/**
 * The trim tool: the part of a video to keep, between two handles on its scrubber, in seconds of the video the step
 * reads. The kept part is lit. While a handle is dragged the video shows the frame under it and the handle its time, and
 * 播放所选 plays the kept part once, silent unless 声音 is on; both show in a video of the tool's own over the picture, so
 * the picture's own keeps playing beneath. A handle with the focus moves a frame with ←/→, a second with ⇧.
 */
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { assetUrl } from '@picreation/kernel/shared/api'
import { IconButton, Play, Sound } from '../icons'
import { underWay } from './gesture'

/** The part of a video kept, in seconds from its start. */
export interface Trim {
  start: number
  end: number
}

/**
 * The range with `handle` dragged to `share` of the track (outside 0–1 when the pointer has left it), for a video
 * `length` seconds long: within the length, and at least `gap` seconds long, so the handles never cross. Times are kept
 * to the millisecond. A range of null is all of the video.
 */
export function dragTrim(range: Trim | null, handle: 'start' | 'end', share: number, length: number, gap: number): Trim {
  const { start, end } = range ?? { start: 0, end: length }
  const at = Math.round(Math.min(1, Math.max(0, share)) * length * 1000) / 1000
  const room = Math.min(gap, length)
  return handle === 'start'
    ? { start: Math.max(0, Math.min(at, end - room)), end }
    : { start, end: Math.min(length, Math.max(at, start + room)) }
}

/** Seconds as mm:ss.s, e.g. 01:04.5. */
export function trimClock(seconds: number): string {
  const tenths = Math.round(Math.max(0, seconds) * 10)
  const s = (tenths % 600) / 10
  return `${String(Math.floor(tenths / 600)).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`
}

/** What the tool's own video shows, if anything: the frame under a handle being dragged, or the kept part playing. */
type Showing = 'drag' | 'play' | null

export function TrimBar({
  style,
  asset,
  length,
  fps,
  value,
  onTrim,
}: {
  style: CSSProperties
  asset: string
  /** The video's length, in seconds. */
  length: number
  fps: number | undefined
  value: Trim | null
  onTrim(range: Trim): void
}) {
  const [range, setRange] = useState(value)
  useEffect(() => setRange(value), [value])
  const [showing, setShowing] = useState<Showing>(null)
  /** The handle being dragged, whose time reads out above it meanwhile. */
  const [dragged, setDragged] = useState<'start' | 'end' | null>(null)
  const [sound, setSound] = useState(false)
  const video = useRef<HTMLVideoElement>(null)
  const track = useRef<HTMLDivElement>(null)
  const kept = range ?? { start: 0, end: length }
  // One frame: a shorter part would keep no picture. 30 a second when the video does not say.
  const gap = 1 / (fps ?? 30)

  // Plays the kept part once and stops at its end, checked every animation frame: `timeupdate` comes only every quarter
  // second or so, which would play past the end.
  useEffect(() => {
    const v = video.current
    if (showing !== 'play' || !v) return
    let tick = 0
    const check = () => {
      if (v.currentTime < kept.end && !v.ended) tick = requestAnimationFrame(check)
      else setShowing(null)
    }
    v.currentTime = kept.start
    v.play().then(
      () => (tick = requestAnimationFrame(check)),
      (error: unknown) => {
        // Stopped before playback started: the pause wanted, not a failure.
        if (!(error instanceof DOMException && error.name === 'AbortError')) throw error
      },
    )
    return () => {
      cancelAnimationFrame(tick)
      v.pause()
    }
  }, [showing, kept.start, kept.end])

  const drag = (handle: 'start' | 'end') => (e: React.PointerEvent<HTMLElement>) => {
    const box = track.current?.getBoundingClientRect()
    if (e.button !== 0 || !box) return
    e.stopPropagation()
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    let now = kept
    setShowing('drag')
    setDragged(handle)
    if (video.current) video.current.currentTime = now[handle]
    const move = (m: PointerEvent) => {
      now = dragTrim(now, handle, (m.clientX - box.left) / box.width, length, gap)
      setRange(now)
      if (video.current) video.current.currentTime = now[handle]
    }
    const end = (keep: boolean) => () => {
      done()
      if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId)
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', cancel)
      setShowing(null)
      setDragged(null)
      // One change for the whole drag, so one undo puts the handle back.
      if (keep && (now.start !== kept.start || now.end !== kept.end)) onTrim(now)
      else setRange(value)
    }
    const up = end(true)
    const cancel = end(false)
    const done = underWay(cancel)
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', cancel)
  }

  /** ←/→ move the handle one frame, with ⇧ one second; each press is one change. The edit view's ←/→ wait meanwhile. */
  const nudge = (which: 'start' | 'end') => (e: React.KeyboardEvent) => {
    const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key]
    if (!by || e.altKey || e.ctrlKey || e.metaKey) return
    e.preventDefault()
    e.stopPropagation()
    const moved = dragTrim(kept, which, (kept[which] + by * (e.shiftKey ? 1 : gap)) / length, length, gap)
    if (moved.start === kept.start && moved.end === kept.end) return
    setRange(moved)
    onTrim(moved)
  }

  const share = (t: number) => (Math.min(length, Math.max(0, t)) / length) * 100
  const handle = (which: 'start' | 'end', name: string) => (
    <span
      className={`trim-handle ${which}`}
      style={{ left: `${share(kept[which])}%` }}
      role="slider"
      tabIndex={0}
      aria-label={name}
      aria-valuemin={0}
      aria-valuemax={length}
      aria-valuenow={kept[which]}
      aria-valuetext={trimClock(kept[which])}
      onPointerDown={drag(which)}
      onKeyDown={nudge(which)}
    />
  )
  return (
    <div className="edit-tool trim-bar" style={style}>
      <video
        ref={video}
        className={`trim-preview${showing ? ' on' : ''}`}
        src={assetUrl(asset)}
        muted={!sound}
        playsInline
        preload="auto"
      />
      <span className="trim-play">
        <IconButton
          small
          label={showing === 'play' ? '停止' : '播放所选'}
          onClick={() => setShowing((s) => (s === 'play' ? null : 'play'))}
        >
          <Play playing={showing === 'play'} />
        </IconButton>
        <IconButton small label="声音" pressed={sound} onClick={() => setSound((on) => !on)}>
          <Sound on={sound} />
        </IconButton>
      </span>
      <div ref={track} className="trim-track">
        <span className="trim-kept" style={{ left: `${share(kept.start)}%`, width: `${share(kept.end) - share(kept.start)}%` }} />
        {handle('start', '保留起点')}
        {handle('end', '保留终点')}
        {dragged && (
          <span className="edit-value trim" style={{ left: `${share(kept[dragged])}%` }}>
            {trimClock(kept[dragged])}
          </span>
        )}
      </div>
    </div>
  )
}
