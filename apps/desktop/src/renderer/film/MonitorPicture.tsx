import { assetUrl } from '@picreation/kernel/shared/api'
import { gradeMatrix } from '@picreation/kernel/shared/grade'
import { audible } from '@picreation/kernel/shared/timeline'
import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import type { MonitorProps } from './Monitor'
import { usePictureControls } from './PictureControls'
import { visualSource, type ActiveVisual } from './playback'
import { activeAdjustments, drawFitted, needsCanvas, pictureFit, PreviewCanvas } from './previewCanvas'

const Surface = createContext<PreviewCanvas | null>(null)

type PicturesProps = Pick<MonitorProps, 'cut' | 'frame' | 'resolution'> & {
  visual: ActiveVisual[]
  children: ReactNode
}

/** Only the picture stack is rasterized. Selection, captions and the media clock stay live outside it. */
export function MonitorPictures({ cut, frame, resolution = 1, visual, children }: PicturesProps) {
  const adjustments = useMemo(() => activeAdjustments(cut.adjustments, frame), [cut.adjustments, frame])
  const composite = !!adjustments?.length || visual.some(needsCanvas)
  const width = Math.round(cut.width * resolution)
  const height = Math.round(cut.height * resolution)
  const canvas = useRef<HTMLCanvasElement>(null)
  const surface = useMemo(() => (composite ? new PreviewCanvas(width, height) : null), [composite, width, height])
  const [failed, setFailed] = useState(false)
  useLayoutEffect(() => {
    if (!surface) return
    const output = canvas.current!
    // Children register their current decoder and pose before this layout effect. Only paint the whole stack once.
    surface.paint = () => {
      try {
        surface.render(output, visual, adjustments, frame)
        if (failed) setFailed(false)
      } catch (error) {
        if (!(error instanceof DOMException)) throw error
        setFailed(true)
      }
    }
    surface.paint()
    return () => {
      surface.paint = undefined
    }
  }, [surface, visual, adjustments, frame, failed])
  return (
    <Surface.Provider value={surface}>
      {children}
      {surface && <canvas ref={canvas} className="film-monitor-raster" width={width} height={height} aria-hidden="true" />}
      {surface && failed && (
        <div role="alert" className="film-monitor-error">
          无法绘制画面效果，请降低预览分辨率后重试
        </div>
      )}
    </Surface.Provider>
  )
}

interface PictureProps extends Pick<
  MonitorProps,
  'cut' | 'frame' | 'playing' | 'selected' | 'onSelect' | 'onTransform' | 'resolution' | 'passive' | 'boxing'
> {
  layer: ActiveVisual
  mediaRef: ((element: HTMLVideoElement | null) => void) | undefined
  proxy?: string
  report(id: string, name: string, message?: string, proxy?: string): void
}

/** Keep the decoder, clock and audio route when switching preview resolution. Only the pixels go through a smaller buffer. */
export function MonitorPicture(props: PictureProps) {
  const { cut, frame, layer, mediaRef, report, resolution = 1, passive, boxing, playing, proxy } = props
  const surface = useContext(Surface)
  const { clip, opacity, slide } = layer
  const overlay = 'lane' in clip
  const { source, fit, grade } = clip
  const filter = useId()
  const matrix = useMemo(
    () => !surface && grade && source && source.kind !== 'audio' && gradeMatrix(grade).join(' '),
    [surface, grade, source],
  )
  const url = source && ((source.kind === 'video' ? proxy : undefined) ?? assetUrl(source.asset))
  const { value, handles } = usePictureControls(
    layer,
    passive || boxing ? { cut, frame, playing } : clip.protected ? { ...props, onTransform: undefined } : props,
  )
  const image = useRef<HTMLImageElement>(null)
  const video = useRef<HTMLVideoElement | null>(null)
  const raster = useRef<HTMLCanvasElement>(null)
  const attach = useCallback(
    (element: HTMLVideoElement | null) => {
      video.current = element
      mediaRef?.(element)
    },
    [mediaRef],
  )
  // Comparison and reverse playback both use a paused decoder. Let a busy seek finish before requesting the latest frame.
  const queued = useRef(false)
  const follow = useCallback(() => {
    const element = video.current
    if (!element || element.readyState < 1) return
    queued.current = element.seeking
    if (element.seeking) return
    const { time } = visualSource(layer, frame, cut.fps, element.duration)
    if (Math.abs(element.currentTime - time) > 0.00001) element.currentTime = time
  }, [cut.fps, frame, layer])
  useLayoutEffect(() => {
    if (passive) follow()
  }, [follow, passive])
  const framing = useMemo(() => pictureFit(clip), [clip])
  const { x, y, zoom } = framing
  useLayoutEffect(() => {
    const input = video.current ?? image.current
    if (!surface || !input) return
    surface.sources.set(clip.id, { input, framing, value })
    surface.paint?.()
    return () => {
      surface.sources.delete(clip.id)
    }
  }, [surface, clip.id, url, framing, value])
  const width = Math.round(cut.width * resolution)
  const height = Math.round(cut.height * resolution)
  const paint = useCallback(() => {
    if (surface) return surface.paint?.()
    const canvas = raster.current
    const input = video.current ?? image.current
    if (!canvas || !input || (video.current && video.current.readyState < 2)) return
    const context = canvas.getContext('2d')
    if (!context) return report(clip.id, clip.name, '无法绘制预览，请切换到完整分辨率')
    drawFitted(context, input, width, height, framing)
  }, [surface, width, height, framing, clip.id, clip.name, report])
  const reduced = !surface && resolution < 1
  const videoFrame = source?.kind === 'video' && reduced ? frame : 0
  useLayoutEffect(() => {
    if (reduced) paint()
  }, [paint, reduced, videoFrame, url])

  const anchor = `${x * 100}% ${y * 100}%`
  const style: CSSProperties = {
    objectFit: fit,
    objectPosition: anchor,
    transformOrigin: anchor,
    transform: zoom === 1 ? undefined : `scale(${zoom})`,
    visibility: surface || reduced ? 'hidden' : undefined,
  }
  const picture = () => {
    if (!source || (source.kind !== 'image' && source.kind !== 'video')) {
      const shotIndex = cut.clips.indexOf(clip) + 1
      return (
        <div className="film-monitor-animatic">
          <span>镜头 {String(shotIndex).padStart(2, '0')}</span>
          <p>{clip.name}</p>
          <small>待补画面</small>
        </div>
      )
    }
    return (
      <>
        {source.kind === 'image' ? (
          <img
            key={url}
            ref={image}
            className="film-monitor-picture"
            src={url}
            alt=""
            draggable={false}
            style={style}
            onLoad={paint}
            onError={() => report(clip.id, source.name)}
          />
        ) : (
          <video
            key={url}
            ref={attach}
            className="film-monitor-picture"
            src={url}
            muted={passive || !audible(cut, 'dialogue') || frame >= layer.end}
            playsInline
            preload="auto"
            style={style}
            onLoadedMetadata={passive ? follow : undefined}
            onLoadedData={paint}
            onSeeked={(event) => {
              paint()
              if (passive ? queued.current : playing && event.currentTarget.paused) follow()
            }}
            onError={(event) => report(clip.id, source.name, event.currentTarget.error?.message, proxy)}
          />
        )}
        {reduced && <canvas key={`raster:${url}`} ref={raster} className="film-monitor-raster" width={width} height={height} />}
      </>
    )
  }
  return (
    <>
      {matrix && (
        <svg aria-hidden="true" width="0" height="0" style={{ position: 'absolute' }}>
          <filter id={filter} x="0" y="0" width="1" height="1" colorInterpolationFilters="sRGB">
            <feColorMatrix type="matrix" values={matrix} />
          </filter>
        </svg>
      )}
      <div
        className="film-monitor-slide"
        style={{
          transform: slide && !overlay ? `translateX(${slide * 100}%)` : undefined,
          // Add the weighted main pictures over black. Source-over would multiply the outgoing weight twice.
          mixBlendMode: layer.dissolving ? 'plus-lighter' : clip.blend,
          opacity,
        }}
      >
        <div
          className="film-monitor-layer"
          style={{
            transform: `translate(${100 * (value.x + (overlay ? slide : 0))}%, ${100 * value.y}%) rotate(${value.rotation}deg) scale(${value.scale})`,
            opacity: value.opacity,
            filter: matrix ? `url(#${filter})` : undefined,
          }}
        >
          {picture()}
        </div>
      </div>
      {handles}
    </>
  )
}
