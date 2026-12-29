import { selectedTimelineItem } from '@picreation/kernel/shared/clipProperties'
import type { FilmRange } from '@picreation/kernel/shared/productionFields'
import { endOf, filmLength, playedCut, type Cut, type FilmClip } from '@picreation/kernel/shared/timeline'
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import * as icon from '../icons'
import { chooseShot, useStore, type Store } from '../store'
import { timecode } from './assemble'
import { elapsedFrames, visualSlices } from './playback'
import { markAt, markedRange, type Marks } from './source'

const positions = new WeakMap<Store, Map<string, number>>()

/** The playhead belongs to an episode. The monitor advances it during playback; seeking by hand stops either direction. */
export function usePlayhead(store: Store, episode: string, cut: Cut) {
  const key = store.state.documentId + '-' + episode
  const [frame, setFrame] = useState(() => positions.get(store)?.get(key) ?? 0)
  const [direction, setDirection] = useState<'forward' | 'reverse' | 'paused'>('paused')
  const [zoom, setZoom] = useState<FilmRange>()
  const [looping, setLooping] = useState(false)
  const [markers, setMarkers] = useState<Marks>({})
  // Clear the old timebase before a report of the new cut can pick up its marks.
  const [timebase, setTimebase] = useState({ id: cut.id, fps: cut.fps })
  if (timebase.id !== cut.id || timebase.fps !== cut.fps) {
    setTimebase({ id: cut.id, fps: cut.fps })
    setMarkers({})
    setZoom(undefined)
    setLooping(false)
    setDirection('paused')
  }
  const played = useMemo(() => playedCut(cut), [cut])
  const length = useMemo(() => filmLength(played), [played])
  const marked = useMemo(
    () => (length && (markers.start !== undefined || markers.end !== undefined) ? markedRange(markers, length) : undefined),
    [markers, length],
  )
  const loop = useMemo(() => (looping && length ? (marked ?? { start: 0, end: length }) : undefined), [looping, marked, length])
  const ranges = useMemo(() => visualSlices(played), [played])
  const at = (value: number) => ranges.find((s) => s.start <= value && value < s.end)
  const range = at(frame)
  const [begun] = useState(() => range?.clip.id ?? played.overlays?.findLast((c) => c.start <= frame && frame < endOf(c))?.id)
  const focusShot = useStore(store, (s) => s.focusShot)
  const focusClip = useStore(store, (s) => s.focusClip)
  const ofShot = focusShot ? ranges.find((s) => s.clip.shotId === focusShot) : undefined
  // An explicit selection wins, even when its clip is left out. Before any selection the clip under the opening frame wins.
  const pictures = useMemo<FilmClip[]>(() => (cut.overlays ? [...cut.clips, ...cut.overlays] : cut.clips), [cut])
  const items = useMemo(() => [...pictures, ...cut.sounds, ...cut.captions], [cut, pictures])
  const selected = useMemo(() => {
    if (focusClip !== undefined && items.some((item) => item.id === focusClip)) return focusClip
    return ofShot?.clip.id ?? pictures.find((c) => (focusShot === undefined ? c.id === begun : c.shotId === focusShot))?.id
  }, [items, pictures, focusClip, focusShot, ofShot, begun])
  const select = (id: string | undefined, shot = cut.clips.find((c) => c.id === id)?.shotId) => chooseShot(store, shot ?? null, id)
  const pause = useCallback(() => setDirection('paused'), [])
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
  // A cut that gets longer or shorter as a video arrives plays on.
  useEffect(() => {
    setFrame((f) => Math.min(f, length))
    if (!length) {
      pause()
      setMarkers({})
    }
  }, [length, pause])
  useEffect(() => {
    if (direction !== 'reverse') return
    let request = 0
    const start = performance.now()
    const from = positions.get(store)?.get(key) ?? 0
    const initial = loop && (from < loop.start || from >= loop.end) ? loop.end - 1 : from
    const tick = (now: number) => {
      const f = initial - elapsedFrames(start, now, cut.fps)
      setFrame(loop && f < loop.start ? loop.end - 1 - ((loop.start - f - 1) % (loop.end - loop.start)) : Math.max(0, f))
      if (loop || f > 0) request = requestAnimationFrame(tick)
      else pause()
    }
    request = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(request)
  }, [direction, key, store, cut.fps, loop, pause])

  const locate = (id: string, next = cut) => {
    if (next === cut) {
      const clip = ranges.find((s) => s.clip.id === id)
      if (clip) return seek(clip.start)
    }
    const match = selectedTimelineItem(next, id)?.item
    if (match && !('excluded' in match && match.excluded)) {
      pause()
      setFrame(next === cut ? Math.min(match.start, length) : match.start)
    }
  }
  const cutPoint = (forward: boolean) => {
    let to = forward ? length : 0
    for (const lane of [played.clips, played.overlays ?? [], played.sounds, played.captions]) {
      for (const item of lane) {
        for (const point of [item.start, endOf(item)]) {
          if (forward ? point > frame && point < to : point < frame && point > to) to = point
        }
      }
    }
    seek(to)
  }
  const moving = direction !== 'paused'
  useEffect(() => {
    if (!moving) return
    store.set({ filmPlays: true })
    return () => store.set({ filmPlays: false })
  }, [store, moving])
  const forward = () => {
    if (!length) return
    if (frame >= (loop?.end ?? length) || frame < (loop?.start ?? 0)) setFrame(loop?.start ?? 0)
    setDirection('forward')
  }
  const play = () => (moving ? pause() : forward())
  const mark = (edge: 'start' | 'end') => setMarkers((m) => markAt(m, edge, frame, length))
  const handleKey = (key: string, shift: boolean) => {
    // Space plays on a button too: the focus is often on the one whose panel Escape just closed.
    if (key === ' ') play()
    else if (key === 'j' && length) setDirection('reverse')
    else if (key === 'k') pause()
    else if (key === 'l' && shift) setLooping((value) => !value)
    else if (key === 'l') forward()
    else if (key === 'arrowleft' || key === 'arrowright') seek(frame + (key === 'arrowleft' ? -1 : 1))
    else if (key === 'arrowup' || key === 'arrowdown') cutPoint(key === 'arrowdown')
    else if (key === 'i' || key === 'o') mark(key === 'i' ? 'start' : 'end')
    else return false
    return true
  }
  const transport = (
    <>
      <span className="film-readout">
        <span className="film-clock">
          {timecode(frame, cut.fps)} <small>/ {timecode(length, cut.fps)}</small>
        </span>
        {marked && (
          <button type="button" aria-label="清除出入点" data-tip="清除出入点" onClick={() => setMarkers({})}>
            {timecode(marked.start, cut.fps)} – {timecode(marked.end, cut.fps)} ×
          </button>
        )}
      </span>
      <div>
        <button type="button" className="film-tool" aria-label="上一个切点" onClick={() => cutPoint(false)}>
          <icon.ArrowBack />
        </button>
        <button type="button" className="film-tool play" aria-label={moving ? '暂停' : '播放'} disabled={!length} onClick={play}>
          <icon.Play playing={moving} />
        </button>
        <button type="button" className="film-tool" aria-label="下一个切点" onClick={() => cutPoint(true)}>
          <icon.ArrowForward />
        </button>
      </div>
    </>
  )
  const markTools = (
    <>
      <button
        type="button"
        className="film-tool"
        aria-label="设置入点"
        data-tip="设置入点 I"
        aria-pressed={markers.start !== undefined}
        disabled={!length}
        onClick={() => mark('start')}
      >
        I
      </button>
      <button
        type="button"
        className="film-tool"
        aria-label="设置出点"
        data-tip="设置出点 O"
        aria-pressed={markers.end !== undefined}
        disabled={!length}
        onClick={() => mark('end')}
      >
        O
      </button>
      <button
        type="button"
        className="film-tool"
        aria-label="循环播放"
        aria-pressed={looping}
        data-tip={marked ? '循环选段 Shift+L' : '循环播放 Shift+L'}
        disabled={!length}
        onClick={() => setLooping(!looping)}
      >
        <icon.Again />
      </button>
    </>
  )
  return {
    frame,
    setFrame,
    direction,
    markers,
    setMarkers,
    marked,
    loop,
    zoom,
    setZoom,
    length,
    played,
    pictures,
    items,
    range,
    at,
    selected,
    select,
    pause,
    seek,
    locate,
    handleKey,
    transport,
    markTools,
  }
}
