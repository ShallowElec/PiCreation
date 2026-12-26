import { useEffect, useState, type ButtonHTMLAttributes } from 'react'
import { createPortal } from 'react-dom'
import { thumbUrl } from '@picreation/kernel/shared/api'
import type { ImageParams, Result } from '@picreation/kernel/shared/image'
import { steppedWidth } from '@picreation/kernel/shared/thumbs'
import { useDecodedSrc } from './ImageNode'

type Still = Pick<Result, 'asset' | 'width' | 'height'>

/** Keep the strip's cached thumbnail visible while the larger version decodes, and if it fails. */
function PreviewImage({ asset, ratio }: { asset: string; ratio: number }) {
  const small = thumbUrl(asset)
  const size = steppedWidth(Math.min(415, innerWidth / 2), window.devicePixelRatio) ?? 1024
  const decoded = useDecodedSrc(asset, thumbUrl(asset, size), small)
  const [fallback, setFallback] = useState(false)
  const [missing, setMissing] = useState(false)
  const src = fallback ? small : decoded
  return (
    <img
      src={src}
      alt={missing ? '图片未加载' : ''}
      style={{ aspectRatio: ratio }}
      onLoad={() => setMissing(false)}
      onError={() => (src === small ? setMissing(true) : setFallback(true))}
    />
  )
}

interface Peek {
  panel: Element
  current: number
  results: ImageParams['results']
  index: number
  pending: boolean
}

/** The inspector owns the preview, outside its scrollport. It never changes which result the card is using. */
export function useResultPeek(p: ImageParams, current: Still | undefined) {
  const [peek, setPeek] = useState<Peek | null>(null)
  const other = peek && p.results[peek.index]
  if (peek && (!current || !other || peek.current !== p.current || peek.results !== p.results)) setPeek(null)
  const dismiss = () => setPeek(null)
  useEffect(() => {
    if (!peek) return
    const timer = peek.pending ? setTimeout(() => setPeek((over) => (over === peek ? { ...peek, pending: false } : over)), 160) : undefined
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented) return
      if (!peek.pending) {
        e.preventDefault()
        e.stopPropagation()
      }
      dismiss()
    }
    window.addEventListener('blur', dismiss)
    window.addEventListener('keydown', escape, true)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('blur', dismiss)
      window.removeEventListener('keydown', escape, true)
    }
  }, [peek])
  const button = (index: number): ButtonHTMLAttributes<HTMLButtonElement> | undefined => {
    if (!current || index === p.current) return
    const show = (el: HTMLButtonElement, pending: boolean) => {
      const panel = el.closest('.inspector')
      if (panel && !el.matches(':active')) setPeek({ panel, index, pending, current: p.current, results: p.results })
    }
    return {
      onPointerEnter: (e) => {
        if (!e.buttons && e.pointerType !== 'touch' && peek?.index !== index) show(e.currentTarget, true)
      },
      onPointerLeave: dismiss,
      onPointerCancel: dismiss,
      onPointerDown: dismiss,
      onFocus: (e) => show(e.currentTarget, false),
      onBlur: dismiss,
    }
  }
  if (!peek || peek.pending || !current || !other) return { button, dismiss }
  const ratio = Math.min(current.width / current.height, other.width / other.height)
  const image = (label: string, asset: string, index: number) => (
    <figure key={`${label}:${asset}`}>
      <figcaption>
        {label}
        <span>第 {index + 1} 张</span>
      </figcaption>
      <PreviewImage asset={asset} ratio={ratio} />
    </figure>
  )
  const pane = createPortal(
    <div className="pia-result-peek" role="group" aria-label="结果对比">
      {image('当前', current.asset, p.current)}
      {image('预览', other.asset, peek.index)}
    </div>,
    peek.panel,
  )
  return { button, dismiss, pane, index: peek.index }
}
