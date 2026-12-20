import type { CSSProperties } from 'react'
import { useEffect, useRef, useState } from 'react'
import { StarField } from '@picreation/starry'
import type { CanvasBackground } from '../background'

function useImageUrl(image: Blob | null): string | null {
  const [entry, setEntry] = useState<{ image: Blob; url: string } | null>(null)
  useEffect(() => {
    if (!image) {
      setEntry(null)
      return
    }
    const next = URL.createObjectURL(image)
    setEntry({ image, url: next })
    return () => URL.revokeObjectURL(next)
  }, [image])
  // Do not briefly paint the previous file while React exchanges its object URL for the next one.
  return entry?.image === image ? entry.url : null
}

function backgroundStyle(background: CanvasBackground, url: string | null): CSSProperties {
  return {
    filter: `brightness(${background.brightness}%)`,
    ...(background.kind === 'sky' ? {} : { backgroundColor: background.color }),
    ...(background.kind === 'image' && url ? { backgroundImage: `url("${url}")` } : {}),
  }
}

function StaticSky() {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const element = canvas.current
    if (!element) return
    const stars = new StarField(element, { density: 3, band: true, parallax: 0.045, drift: 1.3, grain: 0.12, still: true })
    return () => stars.destroy()
  }, [])
  return <canvas ref={canvas} className="backdrop-preview-stars" aria-hidden="true" />
}

/** A non-interactive canvas backdrop. A sky preview stays still so settings never start another animation. */
export function BackgroundPreview({ background }: { background: CanvasBackground }) {
  const url = useImageUrl(background.kind === 'image' ? background.image : null)
  return (
    <div className={`backdrop-preview backdrop-${background.kind}`} aria-hidden="true" style={backgroundStyle(background, url)}>
      {background.kind === 'sky' && background.brightness > 0 && <StaticSky />}
    </div>
  )
}

/** The full-window counterpart of `BackgroundPreview`, behind the canvas and every place. */
export function Backdrop({ background }: { background: CanvasBackground }) {
  const url = useImageUrl(background.kind === 'image' ? background.image : null)
  return <div className={`backdrop backdrop-${background.kind}`} aria-hidden="true" style={backgroundStyle(background, url)} />
}
