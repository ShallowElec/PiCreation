import { laidOut, pictureLength, playedCut, type Cut } from '@picreation/kernel/shared/timeline'
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import * as icon from '../icons'
import { chooseShot, useStore, type Store } from '../store'
import { timecode } from './assemble'
import { elapsedFrames, visualSlices } from './playback'

const positions = new WeakMap<Store, Map<string, number>>()

/** The playhead belongs to an episode. The monitor advances it during playback; seeking by hand stops either direction. */
export function usePlayhead(store: Store, episode: string, cut: Cut) {
  const key = store.state.documentId + '-' + episode
  const [frame, setFrame] = useState(() => positions.get(store)?.get(key) ?? 0)
  const [direction, setDirection] = useState<'forward' | 'reverse' | 'paused'>('paused')
  const [markers, setMarkers] = useState<{ start?: number; end?: number }>({})
  const length = useMemo(() => pictureLength(cut), [cut])
  const played = useMemo(() => playedCut(cut), [cut])
  const ranges = useMemo(() => visualSlices(played), [played])
  const at = (value: number) => ranges.find((s) => s.start <= value && value < s.end)
  const range = at(frame)
  const [begun] = useState(range?.clip.id)
  const focusShot = useStore(store, (s) => s.focusShot)
  const focusClip = useStore(store, (s) => s.focusClip)
  const ofShot = focusShot ? ranges.find((s) => s.clip.shotId === focusShot) : undefined
  // An explicit selection wins, even when its clip is left out. Before any selection the clip under the opening frame wins.
  const selected = useMemo(() => {
    if (focusClip !== undefined) {
      const matches = (item: { id: string }) => item.id === focusClip
      if (cut.clips.some(matches) || cut.sounds.some(matches) || cut.captions.some(matches)) return focusClip
    }
    return ofShot?.clip.id ?? cut.clips.find((c) => (focusShot === undefined ? c.id === begun : c.shotId === focusShot))?.id
  }, [cut, focusClip, focusShot, ofShot, begun])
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
  useEffect(() => {
    pause()
    setMarkers({})
  }, [cut.id, cut.fps, key, pause])
  // A cut that gets longer or shorter as a video arrives plays on.
  useEffect(() => setFrame((f) => Math.min(f, length)), [length])
  useEffect(() => {
    if (direction !== 'reverse') return
    let request = 0
    const start = performance.now()
    const initial = positions.get(store)?.get(key) ?? 0
    const tick = (now: number) => {
      const f = initial - elapsedFrames(start, now, cut.fps)
      setFrame(Math.max(0, f))
      if (f > 0) request = requestAnimationFrame(tick)
      else pause()
    }
    request = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(request)
  }, [direction, key, store, cut.fps, pause])

  const locate = (id: string) => {
    const clip = ranges.find((s) => s.clip.id === id)
    if (clip) return seek(clip.start)
    const { sounds, captions } = laidOut(cut)
    const match = (sounds.get(id) ?? captions.get(id))?.drawn
    if (match) seek(match.start)
  }
  const cutPoint = (forward: boolean) => {
    seek(forward ? (ranges.find((s) => s.start > frame)?.start ?? length) : (ranges.findLast((s) => s.start < frame)?.start ?? 0))
  }
  const moving = direction !== 'paused'
  useEffect(() => {
    if (!moving) return
    store.set({ filmPlays: true })
    return () => store.set({ filmPlays: false })
  }, [store, moving])
  const forward = () => {
    if (frame >= length) setFrame(0)
    setDirection('forward')
  }
  const play = () => {
    if (moving) pause()
    else if (length) forward()
  }
  const handleKey = (key: string) => {
    // Space plays on a button too: the focus is often on the one whose panel Escape just closed.
    if (key === ' ') play()
    else if (key === 'j') setDirection('reverse')
    else if (key === 'k') pause()
    else if (key === 'l') forward()
    else if (key === 'arrowleft' || key === 'arrowright') seek(frame + (key === 'arrowleft' ? -1 : 1))
    else if (key === 'arrowup' || key === 'arrowdown') cutPoint(key === 'arrowdown')
    else if (key === 'i') setMarkers((m) => ({ ...m, start: frame }))
    else if (key === 'o') setMarkers((m) => ({ ...m, end: Math.min(frame + 1, length) }))
    else return false
    return true
  }
  const transport = (
    <div className="film-transport">
      <span className="film-clock">
        {timecode(frame, cut.fps)} <small>/ {timecode(length, cut.fps)}</small>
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
      <div className="film-edit-tools">
        {(markers.start !== undefined || markers.end !== undefined) && (
          <button type="button" className="film-tool" onClick={() => setMarkers({})}>
            {timecode(markers.start ?? 0, cut.fps)} – {timecode(markers.end ?? length, cut.fps)} ×
          </button>
        )}
      </div>
    </div>
  )
  return { frame, setFrame, direction, markers, length, played, range, at, selected, select, pause, seek, locate, handleKey, transport }
}
