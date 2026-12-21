/** The programme monitor renders project assets at the same cut frame model used by the editor and exporter. */
import { assetUrl } from '@picreation/kernel/shared/api'
import { audible, type Cut } from '@picreation/kernel/shared/timeline'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MutableRefObject } from 'react'
import { activeCaptions, activeSounds, activeVisuals, previewLength, soundSourceTime, visualSourceTime } from './playback'
import { MonitorAudio } from './monitorAudio'
import './monitor.css'

export interface MonitorProps {
  cut: Cut
  frame: number
  playing: boolean
  onSeek(frame: number): void
  onPause(): void
}

type Media = HTMLMediaElement

const seekMedia = (media: Media, seconds: number, tolerance: number) => {
  if (Math.abs(media.currentTime - seconds) > tolerance) {
    try {
      media.currentTime = seconds
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'InvalidStateError')) throw error
    }
  }
}

const stopMedia = (media: Media) => {
  media.pause()
  media.muted = true
}

/** A real-time programme monitor. Parent owns transport UI; this owns HTML media synchronization and cleanup. */
export function Monitor({ cut, frame, playing, onSeek, onPause }: MonitorProps) {
  const visual = useMemo(() => activeVisuals(cut, frame), [cut, frame])
  const sounds = useMemo(() => activeSounds(cut, frame), [cut, frame])
  const captions = useMemo(() => activeCaptions(cut, frame), [cut, frame])
  const length = useMemo(() => previewLength(cut), [cut])
  const visualMedia = useRef(new Map<string, Media>())
  const soundMedia = useRef(new Map<string, Media>())
  const visualRefs = useRef(new Map<string, (element: Media | null) => void>())
  const soundRefs = useRef(new Map<string, (element: Media | null) => void>())
  const audio = useRef(new MonitorAudio())
  const currentFrame = useRef(frame)
  const start = useRef<{ frame: number; at: number } | null>(null)
  const reportedFrame = useRef<number | null>(null)
  const running = useRef(new Set<string>())
  const [mediaErrors, setMediaErrors] = useState<Record<string, string>>({})

  const stableMediaRef = useCallback(
    (
      id: string,
      media: MutableRefObject<Map<string, Media>>,
      callbacks: MutableRefObject<Map<string, (element: Media | null) => void>>,
    ) => {
      const cached = callbacks.current.get(id)
      if (cached) return cached
      const callback = (element: Media | null) => {
        if (element) {
          media.current.set(id, element)
          return
        }
        const mounted = media.current.get(id)
        if (!mounted) return
        stopMedia(mounted)
        audio.current.release(mounted)
        running.current.delete(id)
        media.current.delete(id)
        callbacks.current.delete(id)
      }
      callbacks.current.set(id, callback)
      return callback
    },
    [],
  )

  const stopAll = useCallback(() => {
    for (const [id, media] of visualMedia.current) {
      stopMedia(media)
      running.current.delete(id)
    }
    for (const [id, media] of soundMedia.current) {
      stopMedia(media)
      running.current.delete(id)
    }
  }, [])

  const showMediaError = useCallback((id: string, name: string, message?: string) => {
    setMediaErrors((current) => ({ ...current, [id]: message ? `${name}：${message}` : `${name} 无法播放` }))
  }, [])

  useEffect(() => setMediaErrors({}), [cut])

  const syncMedia = useCallback(
    (at: number, run: boolean) => {
      const layers = activeVisuals(cut, at)
      const activeVisual = new Set(layers.map(({ clip }) => clip.id))
      const dialogue = audible(cut, 'dialogue')
      for (const [id, media] of visualMedia.current) {
        const layer = layers.find((value) => value.clip.id === id)
        if (!layer || layer.clip.source?.kind !== 'video') {
          stopMedia(media)
          audio.current.silence(media)
          running.current.delete(id)
          continue
        }
        media.playbackRate = layer.clip.speed
        audio.current.set(media, layer.frozen ? 0 : layer.clip.volume, run)
        media.muted = !dialogue || layer.frozen
        seekMedia(media, visualSourceTime(layer, at, cut.fps, layer.frozen), 1 / cut.fps)
        if (run && activeVisual.has(id) && !running.current.has(id)) {
          running.current.add(id)
          void media.play().catch(() => {
            running.current.delete(id)
            onPause()
          })
        } else if (!run || !activeVisual.has(id)) {
          media.pause()
          running.current.delete(id)
        }
      }

      const activeSound = new Map(activeSounds(cut, at).map(({ sound, volume }) => [sound.id, { sound, volume }]))
      for (const [id, media] of soundMedia.current) {
        const entry = activeSound.get(id)
        if (!entry) {
          stopMedia(media)
          audio.current.silence(media)
          running.current.delete(id)
          continue
        }
        audio.current.set(media, entry.volume, run)
        media.muted = false
        seekMedia(media, soundSourceTime(entry.sound, at, cut.fps), 1 / cut.fps)
        if (run && !running.current.has(id)) {
          running.current.add(id)
          void media.play().catch(() => {
            running.current.delete(id)
            onPause()
          })
        } else if (!run) {
          media.pause()
          running.current.delete(id)
        }
      }
    },
    [cut, onPause],
  )

  useEffect(() => () => audio.current.close(), [])

  useEffect(() => {
    currentFrame.current = frame
    if (playing && reportedFrame.current !== frame) start.current = { frame, at: performance.now() }
    reportedFrame.current = null
    syncMedia(frame, playing)
  }, [frame, playing, syncMedia])

  useEffect(() => {
    if (!playing) {
      start.current = null
      stopAll()
      return
    }
    start.current = { frame: currentFrame.current, at: performance.now() }
    let animation = 0
    const tick = (now: number) => {
      const anchor = start.current
      if (!anchor) return
      const next = Math.min(length, anchor.frame + Math.floor(((now - anchor.at) * cut.fps) / 1_000))
      currentFrame.current = next
      syncMedia(next, true)
      reportedFrame.current = next
      onSeek(next)
      if (next >= length) {
        start.current = null
        stopAll()
        onPause()
        return
      }
      animation = requestAnimationFrame(tick)
    }
    animation = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(animation)
      start.current = null
      stopAll()
    }
  }, [cut.fps, length, onPause, onSeek, playing, stopAll, syncMedia])

  const aspect = `${cut.width} / ${cut.height}`
  const screenStyle = { '--film-aspect': aspect } as CSSProperties
  return (
    <section className="film-monitor" aria-label="节目监视器">
      <div className="film-monitor-screen" style={screenStyle}>
        {visual.length ? (
          visual.map((layer) => {
            const source = layer.clip.source
            const style = {
              opacity: layer.opacity,
              objectFit: layer.clip.fit,
              objectPosition: `${50 + (layer.clip.panX ?? 0) * 50}% ${50 + (layer.clip.panY ?? 0) * 50}%`,
            } as CSSProperties
            const shotIndex = cut.clips.findIndex((clip) => clip.id === layer.clip.id) + 1
            if (!source)
              return (
                <div key={layer.clip.id} className="film-monitor-animatic" style={{ opacity: layer.opacity }}>
                  <span>镜头 {String(shotIndex).padStart(2, '0')}</span>
                  <p>{layer.clip.name}</p>
                  <small>待补画面</small>
                </div>
              )
            if (source.kind === 'image')
              return (
                <img
                  key={layer.clip.id}
                  className="film-monitor-picture"
                  src={assetUrl(source.asset)}
                  alt=""
                  draggable={false}
                  style={style}
                />
              )
            if (source.kind === 'video') {
              return (
                <video
                  key={layer.clip.id}
                  ref={stableMediaRef(layer.clip.id, visualMedia, visualRefs)}
                  className="film-monitor-picture"
                  src={assetUrl(source.asset)}
                  muted={!audible(cut, 'dialogue') || layer.frozen}
                  playsInline
                  preload="auto"
                  onError={(event) => showMediaError(layer.clip.id, source.name, event.currentTarget.error?.message)}
                  style={style}
                />
              )
            }
            return (
              <div key={layer.clip.id} className="film-monitor-animatic" style={{ opacity: layer.opacity }}>
                <span>镜头 {String(shotIndex).padStart(2, '0')}</span>
                <p>{layer.clip.name}</p>
                <small>待补画面</small>
              </div>
            )
          })
        ) : (
          <div className="film-monitor-empty">没有画面</div>
        )}
        {sounds.map(({ sound }) => (
          <audio
            key={sound.id}
            ref={stableMediaRef(sound.id, soundMedia, soundRefs)}
            src={assetUrl(sound.source.asset)}
            preload="auto"
            onError={(event) => showMediaError(sound.id, sound.source.name, event.currentTarget.error?.message)}
          />
        ))}
        {Object.entries(mediaErrors).map(([id, message]) => (
          <p key={id} className="film-monitor-error" role="alert">
            {message}
          </p>
        ))}
        {captions.length > 0 && (
          <div className="film-monitor-captions" style={{ '--caption-size': `${cut.captionSize ?? 4.4}cqh` } as CSSProperties}>
            {captions.map((text, index) => (
              <p key={`${index}:${text}`}>{text}</p>
            ))}
          </div>
        )}
      </div>
    </section>
  )
}
