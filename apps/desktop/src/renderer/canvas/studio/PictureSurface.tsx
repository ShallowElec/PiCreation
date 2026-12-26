import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode, type Ref } from 'react'
import type { Point } from '../camera'
import { mediaUrl } from './fields'
import './pictureSurface.css'

export type SurfaceStart = Point & { rect: DOMRect; target: HTMLElement | SVGElement; altKey: boolean; shiftKey: boolean }
export type SurfaceDrag = { move?(point: Point): void; end(point: Point): void; cancel?(): void }

interface SurfaceProps {
  source: StudioMedia
  background?: StudioMedia
  width?: number
  height?: number
  label: string
  description: string
  className?: string
  ref?: Ref<HTMLDivElement>
  /** Video editors own the player, its loading state and when a frame is ready for a gesture. */
  customMedia?: ReactNode
  ready?: boolean
  /** A gesture started before an undo must not overwrite it on release. */
  revision?: unknown
  onStart(point: SurfaceStart): SurfaceDrag | undefined | void
  onKeyDown?(event: KeyboardEvent<HTMLDivElement>): void
  children: ReactNode
}

const unit = (n: number) => Math.max(0, Math.min(1, n))
function position(event: PointerEvent, rect: DOMRect): Point {
  return { x: unit((event.clientX - rect.left) / rect.width), y: unit((event.clientY - rect.top) / rect.height) }
}

type Loaded = { asset: string; ok: boolean }

/** Only the image takes gestures. Its surrounding letterbox is never part of the normalized coordinates. */
export function PictureSurface({
  source,
  background,
  width = source.width,
  height = source.height,
  label,
  description,
  className,
  ref,
  customMedia,
  ready = true,
  revision,
  onStart,
  onKeyDown,
  children,
}: SurfaceProps) {
  const [image, setImage] = useState<Loaded>()
  const [back, setBack] = useState<Loaded>()
  const foreground = image?.asset === source.asset ? image.ok : undefined
  const behind = !background ? true : back?.asset === background.asset ? back.ok : undefined
  const custom = customMedia !== undefined
  const failed = !custom && (foreground === false || behind === false)
  const loaded = custom || (foreground && behind)
  const enabled = ready && loaded
  const drag = useRef<{ id: number; rect: DOMRect; surface: HTMLDivElement; action: SurfaceDrag } | null>(null)
  const cancel = useCallback((id?: number) => {
    const g = drag.current
    if (!g || (id !== undefined && id !== g.id)) return
    drag.current = null
    if (g.surface.hasPointerCapture(g.id)) g.surface.releasePointerCapture(g.id)
    g.action.cancel?.()
  }, [])
  useLayoutEffect(() => () => cancel(), [cancel, revision, enabled, source.asset, background?.asset, width, height])
  const press = (event: PointerEvent<HTMLDivElement>) => {
    if (!enabled || drag.current || event.button || !event.isPrimary) return
    const surface = event.currentTarget
    const rect = surface.getBoundingClientRect()
    surface.focus({ preventScroll: true })
    const action = onStart({
      ...position(event, rect),
      rect,
      target: event.target as HTMLElement | SVGElement,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
    })
    if (!action) return
    surface.setPointerCapture(event.pointerId)
    drag.current = { id: event.pointerId, rect, surface, action }
  }
  const update = (event: PointerEvent<HTMLDivElement>) => {
    const g = drag.current
    if (!g || g.id !== event.pointerId) return
    if (event.type === 'pointermove') return g.action.move?.(position(event, g.rect))
    drag.current = null
    g.action.end(position(event, g.rect))
  }
  return (
    <div className="studio-surface">
      <div
        ref={ref}
        className={`studio-surface-board ${className ?? ''}`}
        role="group"
        aria-label={label}
        aria-description={description}
        aria-busy={!failed && !enabled}
        tabIndex={enabled ? 0 : -1}
        style={{ width: `min(100cqw, ${(100 * width) / height}cqh)`, aspectRatio: `${width} / ${height}` }}
        onPointerDown={press}
        onPointerMove={update}
        onPointerUp={update}
        onPointerCancel={(e) => cancel(e.pointerId)}
        onLostPointerCapture={(e) => cancel(e.pointerId)}
        onKeyDown={(e) => {
          if (!enabled || e.nativeEvent.isComposing) return
          if (!drag.current) return onKeyDown?.(e)
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            cancel()
          }
        }}
      >
        {custom ? (
          customMedia
        ) : (
          <>
            {background && (
              <img
                key={`background:${background.asset}`}
                src={mediaUrl(background.asset)}
                alt="背景图"
                draggable={false}
                onLoad={() => setBack({ asset: background.asset, ok: true })}
                onError={() => setBack({ asset: background.asset, ok: false })}
              />
            )}
            <img
              key={source.asset}
              src={mediaUrl(source.asset)}
              alt={background ? '前景图' : '原图'}
              className="studio-surface-source"
              draggable={false}
              onLoad={() => setImage({ asset: source.asset, ok: true })}
              onError={() => setImage({ asset: source.asset, ok: false })}
            />
          </>
        )}
        {loaded && children}
      </div>
      {!loaded &&
        (failed ? (
          <span role="alert">{foreground === false ? '原图无法读取，请检查项目素材。' : '背景图无法读取，请更换或移除。'}</span>
        ) : (
          <span role="status">正在载入图片…</span>
        ))}
    </div>
  )
}

export function StudioColor({ label, value, change }: { label: string; value: string; change(color: string): void }) {
  return (
    <label className="studio-picture-row studio-color">
      {label}
      <input type="color" aria-label={label} value={value} onChange={(e) => change(e.target.value.toUpperCase())} />
      <span className="ui-mono">{value.toUpperCase()}</span>
    </label>
  )
}
