/** The programme monitor renders project assets at the same cut frame model used by the editor and exporter. */
import { assetUrl } from '@picreation/kernel/shared/api'
import type { Worded } from '@picreation/kernel/shared/reason'
import { rateAt } from '@picreation/kernel/shared/retime'
import { audible, CAPTION_HEIGHT, captionFoot, type PlayedClip, type PlayedCut, type PlayedSound } from '@picreation/kernel/shared/timeline'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MutableRefObject } from 'react'
import { Said } from '../said'
import { activeCaptions, activeSounds, activeVisuals, elapsedFrames, previewLength, soundSourceTime, visualSource } from './playback'
import { MonitorAudio } from './monitorAudio'
import './monitor.css'

export interface MonitorProps {
  cut: PlayedCut
  frame: number
  playing: boolean
  onSeek(frame: number): void
  onPause(): void
  /** Takes how high the captions were dragged, for who may change it. */
  onCaptionHeight?(height: number): void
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
export function Monitor({ cut, frame, playing, onSeek, onPause, onCaptionHeight }: MonitorProps) {
  const [dragged, setDragged] = useState<{ y: number; from: number; to: number } | null>(null)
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
  const running = useRef(new Map<Media, Promise<void>>())
  const [mediaErrors, setMediaErrors] = useState<Record<string, Worded>>({})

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
          callbacks.current.set(id, callback)
          media.current.set(id, element)
          return
        }
        const mounted = media.current.get(id)
        if (!mounted) return
        stopMedia(mounted)
        // React may immediately reattach the same element. Web Audio can bind that element only once.
        queueMicrotask(() => {
          if (media.current.get(id) !== mounted) audio.current.release(mounted)
        })
        running.current.delete(mounted)
        media.current.delete(id)
        callbacks.current.delete(id)
      }
      return callback
    },
    [],
  )

  const stopAll = useCallback(() => {
    for (const media of visualMedia.current.values()) stopMedia(media)
    for (const media of soundMedia.current.values()) stopMedia(media)
    running.current.clear()
  }, [])

  const showMediaError = useCallback((id: string, name: string, message?: string) => {
    setMediaErrors((current) => ({ ...current, [id]: { message: `「${name}」无法播放`, ...(message && { detail: message }) } }))
  }, [])

  useEffect(() => setMediaErrors({}), [cut])

  const syncMedia = useCallback(
    (at: number, run: boolean) => {
      const layers = activeVisuals(cut, at)
      const sync = (media: Media, item: PlayedClip | PlayedSound, time: number, volume: number, held = false) => {
        const rate = held ? 0 : rateAt(item, at - item.start)
        let forward = rate > 0
        if (forward && media.playbackRate !== rate) {
          try {
            media.playbackRate = rate
          } catch (error) {
            if (!(error instanceof DOMException && error.name === 'NotSupportedError')) throw error
            forward = false
          }
        }
        const runs = run && forward
        const pitch = item.retime?.preservePitch !== false
        if (media.preservesPitch !== pitch) media.preservesPitch = pitch
        media.muted = !forward || !volume
        audio.current.set(media, forward ? volume : 0, runs)
        // A seek interrupts decoding. Let a playing source coast through small paint/decoder offsets.
        const advancing = runs && running.current.has(media)
        const decoding = media.seeking && (advancing || (run && !forward))
        if (!decoding) seekMedia(media, time, advancing ? Math.max(2 / cut.fps, 0.08) * media.playbackRate : 0.001)
        if (!runs) {
          media.pause()
          running.current.delete(media)
          return
        }
        if (running.current.has(media)) return
        const play = media.play()
        running.current.set(media, play)
        void play.catch(() => {
          // Removing a clip can reject its pending play after the next clip started.
          if (running.current.get(media) !== play) return
          running.current.delete(media)
          onPause()
        })
      }
      const dialogue = audible(cut, 'dialogue')
      for (const [id, media] of visualMedia.current) {
        const layer = layers.find((value) => value.clip.id === id)
        if (!layer || layer.clip.source?.kind !== 'video') {
          stopMedia(media)
          audio.current.silence(media)
          running.current.delete(media)
          continue
        }
        const { time, held } = visualSource(layer, at, cut.fps)
        sync(media, layer.clip, time, dialogue ? layer.clip.volume : 0, held)
      }

      const activeSound = new Map(activeSounds(cut, at).map(({ sound, volume }) => [sound.id, { sound, volume }]))
      for (const [id, media] of soundMedia.current) {
        const entry = activeSound.get(id)
        if (!entry) {
          stopMedia(media)
          audio.current.silence(media)
          running.current.delete(media)
          continue
        }
        sync(media, entry.sound, soundSourceTime(entry.sound, at, cut.fps), entry.volume)
      }
    },
    [cut, onPause],
  )

  useEffect(
    () => () => {
      queueMicrotask(() => {
        if (!visualMedia.current.size && !soundMedia.current.size) audio.current.close()
      })
    },
    [],
  )

  useEffect(() => {
    currentFrame.current = frame
    syncMedia(frame, playing)
  }, [frame, playing, syncMedia])

  useEffect(() => {
    if (!playing) {
      stopAll()
      return
    }
    const anchor = { frame: currentFrame.current, at: performance.now() }
    let animation = 0
    const tick = (now: number) => {
      const next = Math.min(length, anchor.frame + elapsedFrames(anchor.at, now, cut.fps))
      onSeek(next)
      if (next >= length) {
        stopAll()
        onPause()
        return
      }
      animation = requestAnimationFrame(tick)
    }
    animation = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(animation)
      stopAll()
    }
  }, [cut.fps, length, onPause, onSeek, playing, stopAll])

  const aspect = `${cut.width} / ${cut.height}`
  // Their box, and with it the pointer, is gone where no caption is shown.
  if (dragged && !captions.length) setDragged(null)
  const captionBox = useRef<HTMLDivElement>(null)
  const [block, setBlock] = useState(0)
  // Only the page knows into how many lines they break.
  useLayoutEffect(() => {
    const box = captionBox.current
    if (box) setBlock((100 * box.offsetHeight) / (box.offsetParent?.clientHeight || Infinity))
  }, [captions, cut.captionSize, cut.width, cut.height])
  const height = captionFoot(cut.captionHeight ?? CAPTION_HEIGHT, block)
  const screenStyle = { '--film-aspect': aspect } as CSSProperties
  return (
    <section className="film-monitor" aria-label="节目监视器">
      <div className="film-monitor-screen" style={screenStyle}>
        {visual.length ? (
          visual.map((layer) => {
            const source = layer.clip.source
            const cover = layer.clip.fit === 'cover'
            const anchor = cover ? `${50 + (layer.clip.panX ?? 0) * 50}% ${50 + (layer.clip.panY ?? 0) * 50}%` : '50% 50%'
            const style = {
              opacity: layer.opacity,
              objectFit: layer.clip.fit,
              objectPosition: anchor,
              transformOrigin: anchor,
              transform: cover && layer.clip.zoom ? `scale(${layer.clip.zoom})` : undefined,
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
        {Object.entries(mediaErrors).map(([id, { message, detail }]) => (
          <div key={id} className="film-monitor-error" role="alert">
            {message}
            <Said text={detail} />
          </div>
        ))}
        {captions.length > 0 && (
          <div
            ref={captionBox}
            className={`film-monitor-captions${onCaptionHeight ? ' movable' : ''}`}
            style={{ '--caption-size': `${cut.captionSize ?? 4.4}cqh`, bottom: `${dragged?.to ?? height}%` } as CSSProperties}
            onPointerDown={(event) => {
              if (!onCaptionHeight || event.button) return
              event.preventDefault()
              event.currentTarget.setPointerCapture(event.pointerId)
              setDragged({ y: event.clientY, from: height, to: height })
            }}
            onPointerMove={(event) => {
              if (!dragged) return
              if (!event.buttons) return setDragged(null)
              const { offsetParent, offsetHeight } = event.currentTarget
              const share = 100 / (offsetParent?.clientHeight || 1)
              const to = Math.round(dragged.from + (dragged.y - event.clientY) * share)
              setDragged({ ...dragged, to: Math.max(0, Math.min(90, Math.floor(100 - offsetHeight * share), to)) })
            }}
            onPointerUp={() => {
              if (dragged && dragged.to !== dragged.from) onCaptionHeight?.(dragged.to)
              setDragged(null)
            }}
            onPointerCancel={() => setDragged(null)}
          >
            {captions.map((text, index) => (
              <p key={`${index}:${text}`}>{text}</p>
            ))}
          </div>
        )}
      </div>
    </section>
  )
}
