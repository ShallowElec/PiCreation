/** The programme monitor renders project assets at the same cut frame model used by the editor and exporter. */
import { assetUrl } from '@picreation/kernel/shared/api'
import type { Box } from '@picreation/kernel/shared/finish'
import type { Transform } from '@picreation/kernel/shared/motion'
import type { Worded } from '@picreation/kernel/shared/reason'
import { rateAt } from '@picreation/kernel/shared/retime'
import { audible, type FilmSource, type PlayedClip, type PlayedCut } from '@picreation/kernel/shared/timeline'
import type { CacheStatus } from '@picreation/kernel/shared/workprint'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { Said } from '../said'
import { activeSounds, activeVisuals, elapsedFrames, previewLength, soundSourceTime, visualSource } from './playback'
import { MonitorAudio } from './monitorAudio'
import { MonitorBox } from './MonitorBox'
import { MonitorCaptions } from './MonitorCaptions'
import { MonitorPicture, MonitorPictures } from './MonitorPicture'
import './monitor.css'

export interface MonitorProps {
  cut: PlayedCut
  frame: number
  playing: boolean
  onSeek(frame: number): void
  onPause(): void
  loop?: { start: number; end: number }
  resolution?: number
  /** Frame, loop and seek follow this cut even when the other version supplies the soundtrack. */
  timebase?: PlayedCut
  /** The other monitor advances the timeline and plays sound. */
  passive?: boolean
  /** The take desk seeks both pictures itself, but still needs the programme clock and one uninterrupted mix. */
  audioOnly?: boolean
  boxing?: boolean
  box?: Box
  onBox?(box: Box | undefined): void
  selected?: string
  onSelect?(id: string): void
  onTransform?(id: string, transform: Transform): void
  onCaptionHeight?(height: number): void
  onCaptionPosition?(id: string, y: number, x: number, delta?: { x: number; y: number }): void
}

/** Only the editor's programme monitor has a cache. Exports, auditions and comparisons use the project assets. */
export const MonitorCache = createContext<{
  cutId: string
  proxies: ReadonlyMap<string, string> | undefined
  renders: CacheStatus['renders'] | undefined
  failed: ReadonlySet<string>
  fail(url: string): void
  controls(cut: PlayedCut, length: number, showing: '原片' | '代理' | '预渲染'): ReactNode
} | null>(null)

/** A still preview has no transport for the monitor to drive. */
type PreviewProps = Omit<MonitorProps, 'onSeek' | 'onPause'> & {
  passive: true
  label: string
  onSeek?: never
  onPause?: never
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

/** HTML decoders cannot run backwards, and some reject very slow positive rates. Seek those pictures on the cut clock. */
function followRate(media: Media, item: Pick<PlayedClip, 'speed' | 'start' | 'retime'>, frame: number) {
  const rate = rateAt(item, frame - item.start)
  if (rate <= 0) return false
  const pitch = item.retime?.preservePitch !== false
  if (media.preservesPitch !== pitch) media.preservesPitch = pitch
  if (media.playbackRate !== rate) {
    try {
      media.playbackRate = rate
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotSupportedError') return false
      throw error
    }
  }
  return true
}

/** A real-time programme monitor. Parent owns transport UI; this owns HTML media synchronization and cleanup. */
export function Monitor(props: MonitorProps | PreviewProps) {
  const { cut, frame, playing, passive, onSeek, onPause, loop } = props
  const { onCaptionHeight, onCaptionPosition, onSelect, boxing, box, onBox } = props
  const clock = props.timebase ?? cut
  const length = useMemo(() => previewLength(clock), [clock])
  const start = Math.max(0, loop?.start ?? 0)
  const end = Math.min(length, loop?.end ?? length)
  const looping = !!loop && end > start
  const position = !passive && playing && looping && (frame < start || frame >= end) ? start : frame
  const at = clock === cut ? position : Math.floor((position * cut.fps) / clock.fps)
  const context = useContext(MonitorCache)
  const cache = !passive && !props.audioOnly && context?.cutId === cut.id ? context : null
  const fail = cache?.fail
  // A render already contains the whole mix and titles. Pausing restores the individual, editable layers.
  const hit = playing ? cache?.renders?.find(({ range }) => at >= range.start && at < range.end) : undefined
  const broken = hit && cache?.failed.has(hit.url)
  const render = broken ? undefined : hit
  const proxies = broken ? undefined : cache?.proxies
  const visual = useMemo(() => (render ? [] : activeVisuals(cut, at)), [cut, at, render])
  const sounds = useMemo(() => (passive || render ? [] : activeSounds(cut, at)), [cut, at, passive, render])
  const [audioWarning, setAudioWarning] = useState<string>()
  const [{ audio, media, callbacks, running }] = useState(() => ({
    audio: new MonitorAudio(),
    media: new Map<string, Media>(),
    callbacks: new Map<string, (element: Media | null) => void>(),
    running: new Map<Media, Promise<void>>(),
  }))
  const currentFrame = useRef(position)
  const currentCut = useRef(cut)
  // Even a one-frame loop must rewind the decoder, although the parent sees no change to its frame.
  const [cycle, setCycle] = useState(0)
  const previousCycle = useRef(cycle)
  const [mediaErrors, setMediaErrors] = useState<Record<string, Worded>>({})

  const stableMediaRef = (id: string) => {
    const cached = callbacks.get(id)
    if (cached) return cached
    const callback = (element: Media | null) => {
      if (element) {
        callbacks.set(id, callback)
        media.set(id, element)
        return
      }
      const mounted = media.get(id)
      if (!mounted) return
      stopMedia(mounted)
      // React may immediately reattach the same element. Web Audio can bind that element only once.
      queueMicrotask(() => {
        if (media.get(id) !== mounted) audio.release(mounted)
      })
      running.delete(mounted)
      media.delete(id)
      callbacks.delete(id)
    }
    return callback
  }

  const stopAll = useCallback(() => {
    for (const element of media.values()) stopMedia(element)
    running.clear()
  }, [media, running])

  const showMediaError = useCallback(
    (id: string, name: string, message?: string, proxy?: string) => {
      if (proxy && fail) return fail(proxy)
      setMediaErrors((current) => ({ ...current, [id]: { message: `「${name}」无法播放`, ...(message && { detail: message }) } }))
    },
    [fail],
  )

  useEffect(() => setMediaErrors({}), [cut, proxies])

  useEffect(
    () => () => {
      queueMicrotask(() => {
        if (!media.size) audio.close()
      })
    },
    [audio, media],
  )

  // Stop the old mix before the other monitor's layout effect can start the new one.
  useLayoutEffect(() => (passive ? undefined : stopAll), [passive, stopAll])

  useLayoutEffect(() => {
    if (passive) return
    // A/B can change a trim by only one frame without moving the playhead. Do not swallow it as decoder drift.
    const rewind =
      cycle !== previousCycle.current ||
      position < currentFrame.current ||
      (position === currentFrame.current && cut !== currentCut.current)
    currentCut.current = cut
    previousCycle.current = cycle
    currentFrame.current = position
    const sync = (element: Media, time: number, run: boolean, cached?: string) => {
      if (element.ended) running.delete(element)
      // A seek interrupts decoding. Let a playing source coast through small paint/decoder offsets, but never past a loop.
      const advancing = run && !rewind && running.has(element)
      const decoding = element.seeking && (advancing || (playing && !run && !rewind))
      if (!decoding) seekMedia(element, time, advancing ? Math.max(2 / cut.fps, 0.08) * element.playbackRate : 0.001)
      if (!run) {
        element.pause()
        running.delete(element)
        return
      }
      if (running.has(element)) return
      const play = element.play()
      running.set(element, play)
      void play.catch(() => {
        // Removing a clip can reject its pending play after the next clip started.
        if (running.get(element) !== play) return
        running.delete(element)
        if (cached && fail) fail(cached)
        else onPause()
      })
    }
    if (render) {
      const element = media.get(render.url)
      if (element) {
        element.muted = false
        sync(element, (at - render.range.start) / cut.fps, true, render.url)
      }
      return
    }
    const dialogue = audible(cut, 'dialogue')
    let silent = false
    let flat = false
    for (const layer of visual) {
      const element = media.get(layer.clip.id)
      if (!element) continue
      const { time, held } = visualSource(layer, at, cut.fps, element.duration)
      const forward = followRate(element, layer.clip, at)
      if (!forward && !held && dialogue && layer.volume > 0) silent = true
      const { master, spatial, start } = layer.clip
      const routed = audio.set(element, held || !forward ? 0 : layer.volume, playing && forward, master, spatial, at - start)
      element.muted = !dialogue || held || !forward || at >= layer.end
      if (!routed && spatial && playing && !element.muted && layer.volume > 0) flat = true
      sync(element, time, playing && forward && !held, layer.clip.source && proxies?.get(layer.clip.source.asset))
    }
    for (const { sound, volume } of sounds) {
      const element = media.get(sound.id)
      if (!element) continue
      const forward = followRate(element, sound, at)
      if (!forward && !sound.retime?.freeze && volume > 0) silent = true
      const routed = audio.set(element, forward ? volume : 0, playing && forward, sound.master, sound.spatial, at - sound.start)
      if (!routed && sound.spatial && playing && forward && volume > 0) flat = true
      element.muted = !forward
      sync(element, soundSourceTime(sound, at, cut.fps), playing && forward, proxies?.get(sound.source.asset))
    }
    const warning = silent ? '倒放或极慢速片段需预渲染才能试听' : flat ? '当前设备需预渲染才能试听声像' : undefined
    if (warning !== audioWarning) setAudioWarning(warning)
  }, [at, audio, audioWarning, cut, cycle, fail, media, onPause, passive, playing, position, proxies, render, running, sounds, visual])

  useEffect(() => {
    if (passive) return
    if (!playing) {
      stopAll()
      return
    }
    const anchor = { frame: currentFrame.current, at: performance.now() }
    let animation = 0
    let turn = 0
    const tick = (now: number) => {
      const elapsed = anchor.frame + elapsedFrames(anchor.at, now, clock.fps)
      if (looping) {
        // Keep any overshoot and the original clock, including when a slow paint spans several loops.
        const nextTurn = Math.floor((elapsed - start) / (end - start))
        if (nextTurn !== turn) {
          turn = nextTurn
          setCycle((value) => value + 1)
        }
        onSeek(start + ((elapsed - start) % (end - start)))
      } else {
        onSeek(Math.min(length, elapsed))
        if (elapsed >= length) {
          stopAll()
          onPause()
          return
        }
      }
      animation = requestAnimationFrame(tick)
    }
    animation = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(animation)
  }, [clock.fps, end, length, looping, onPause, onSeek, passive, playing, start, stopAll])

  const soundPlayer = (id: string, source: FilmSource) => {
    const proxy = proxies?.get(source.asset)
    return (
      <audio
        key={`${id}:${proxy ?? source.asset}`}
        ref={stableMediaRef(id)}
        src={proxy ?? assetUrl(source.asset)}
        preload="auto"
        onError={(event) => showMediaError(id, source.name, event.currentTarget.error?.message, proxy)}
      />
    )
  }
  const tracks = sounds.map(({ sound }) => soundPlayer(sound.id, sound.source))
  const errors = Object.entries(mediaErrors).map(([id, { message, detail }]) => (
    <div key={id} className="film-monitor-error" role="alert">
      {message}
      <Said text={detail} />
    </div>
  ))
  const warning = !passive && playing && !render && audioWarning && (
    <span className="film-monitor-mute" role="status">
      {audioWarning}
    </span>
  )
  if (props.audioOnly) {
    return (
      <>
        {audible(cut, 'dialogue') &&
          visual.map(({ clip, end }) => {
            if (at >= end || clip.source?.kind !== 'video' || clip.retime?.freeze) return null
            if (!clip.volume && !clip.keyframes?.some((key) => key.volume)) return null
            return soundPlayer(clip.id, clip.source)
          })}
        {tracks}
        {errors}
        {warning}
      </>
    )
  }

  const usingProxy =
    proxies?.size &&
    (visual.some(({ clip }) => clip.source && proxies.has(clip.source.asset)) ||
      sounds.some(({ sound }) => proxies.has(sound.source.asset)))
  const screenStyle = { '--film-aspect': `${cut.width} / ${cut.height}` } as CSSProperties
  return (
    <section className="film-monitor" aria-label={'label' in props ? props.label : passive ? '对比监视器' : '节目监视器'}>
      <div className="film-monitor-screen" style={screenStyle}>
        {render ? (
          <video
            className="film-monitor-picture film-monitor-render"
            key={render.url}
            ref={stableMediaRef(render.url)}
            src={render.url}
            playsInline
            preload="auto"
            onError={() => fail?.(render.url)}
          />
        ) : (
          <>
            <MonitorPictures cut={cut} frame={at} resolution={props.resolution ?? 1} visual={visual}>
              {visual.map((layer) => {
                const proxy = layer.clip.source && proxies?.get(layer.clip.source.asset)
                return (
                  <MonitorPicture
                    key={layer.clip.id}
                    {...props}
                    {...(proxy && { proxy })}
                    frame={at}
                    layer={layer}
                    // Keep a comparison's Web Audio binding across switches. An element can be bound only once.
                    mediaRef={onSeek ? stableMediaRef(layer.clip.id) : undefined}
                    report={showMediaError}
                  />
                )
              })}
            </MonitorPictures>
            {tracks}
            {errors}
            <MonitorCaptions cut={cut} frame={at} {...(!passive && !boxing && { onCaptionHeight, onCaptionPosition, onSelect })} />
          </>
        )}
        {!passive &&
          !playing &&
          (box || (boxing && onBox)) &&
          visual.some(({ clip }) => !mediaErrors[clip.id] && (clip.source?.kind === 'image' || clip.source?.kind === 'video')) && (
            <MonitorBox key={`${cut.id}:${at}`} active={!!boxing} box={box} onBox={onBox} />
          )}
      </div>
      {warning}
      {!boxing && cache?.controls(cut, length, render ? '预渲染' : usingProxy ? '代理' : '原片')}
    </section>
  )
}
