import { assetUrl } from '@picreation/kernel/shared/api'
import type { Recipe } from '@picreation/kernel/shared/image'
import { useLayoutEffect, useRef, useState, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import type { RecipeEdit } from '../actions'
import { Close, Eye } from '../icons'
import { holdModal } from '../modal'
import './transparent.css'

const NCNN = 'picreation.backend-ncnn'

export function Transparent({ recipe, edit, asset }: { recipe: Recipe; edit: RecipeEdit; asset?: string | undefined }) {
  const enabled = recipe.plugins?.[NCNN]?.['transparent'] === true
  const toggle = () => {
    const plugins = { ...recipe.plugins }
    const settings = { ...plugins[NCNN] }
    if (enabled) delete settings['transparent']
    else settings['transparent'] = true
    if (Object.keys(settings).length) plugins[NCNN] = settings
    else delete plugins[NCNN]
    edit.set({ plugins }, { plugins: recipe.plugins })
  }
  return (
    <span className="alpha-tools">
      <button type="button" aria-label="透明" aria-pressed={enabled} data-tip="下次生成时请求透明背景，不改变当前图片" onClick={toggle}>
        透明
      </button>
      {asset && <CheckButton asset={asset} />}
    </span>
  )
}

function CheckButton({ asset }: { asset: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" aria-haspopup="dialog" aria-label="检查透明度" data-tip="检查当前原图的透明度" onClick={() => setOpen(true)}>
        <Eye />
      </button>
      {open && createPortal(<Inspection key={asset} asset={asset} close={() => setOpen(false)} />, document.body)}
    </>
  )
}

const backgrounds = ['棋盘', '深色', '浅色'] as const
const stop = (e: SyntheticEvent) => e.stopPropagation()

function Inspection({ asset, close }: { asset: string; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const frame = useRef(0)
  const [background, choose] = useState<(typeof backgrounds)[number]>('棋盘')
  const [result, report] = useState<{ status: string } | { error: string }>()
  useLayoutEffect(() => {
    const el = dialog.current!
    const release = holdModal('transparency')
    el.showModal()
    return () => {
      cancelAnimationFrame(frame.current)
      release()
      el.close()
    }
  }, [])

  // Read the preview's original pixels, not a scaled copy: even a single transparent pixel counts.
  // One strip per frame bounds both scratch space and the work left when the picture changes.
  const inspect = (image: HTMLImageElement) => {
    const { naturalWidth: width, naturalHeight: height } = image
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = Math.min(height, Math.max(1, Math.floor((1024 * 1024) / width)))
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx || !width || !height) return report({ error: '无法读取原图像素，请关闭后重试' })
    let y = 0
    let clear = 0
    let partial = 0
    const scan = () => {
      const rows = Math.min(canvas.height, height - y)
      try {
        ctx.clearRect(0, 0, width, rows)
        ctx.drawImage(image, 0, y, width, rows, 0, 0, width, rows)
        const { data } = ctx.getImageData(0, 0, width, rows)
        if (ctx.isContextLost?.()) return report({ error: '图像读取中断，请关闭后重试' })
        for (let i = 3; i < data.length; i += 4) {
          if (data[i] === 0) clear++
          else if (data[i] !== 255) partial++
        }
      } catch {
        return report({ error: '无法读取原图像素，请关闭后重试' })
      }
      y += rows
      if (y < height) frame.current = requestAnimationFrame(scan)
      else if (clear === width * height) report({ status: '全透明，没有可见像素' })
      else if (!clear && !partial) report({ status: '全不透明' })
      else {
        const transparent = clear ? `透明 ${clear.toLocaleString()} 像素` : ''
        const translucent = partial ? `半透明 ${partial.toLocaleString()} 像素` : ''
        report({ status: [transparent, translucent].filter(Boolean).join(' · ') })
      }
    }
    scan()
  }

  return (
    <dialog
      className="alpha-inspection"
      aria-label="原图透明度"
      aria-modal="true"
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
      onKeyDown={stop}
      onPointerDown={stop}
      onPointerUp={stop}
      onPointerMove={stop}
      onMouseUp={stop}
      onClick={stop}
      onDoubleClick={stop}
    >
      <header>
        <strong>原图透明度</strong>
        <button type="button" className="card2d-icon" aria-label="关闭透明度检查" onClick={close}>
          <Close />
        </button>
      </header>
      {result && 'error' in result ? (
        <p role="alert">{result.error}</p>
      ) : (
        <>
          <div className="alpha-preview" data-background={background}>
            <img
              className="alpha-original"
              src={assetUrl(asset)}
              draggable={false}
              alt="当前原图"
              onLoad={(e) => inspect(e.currentTarget)}
              onError={() => report({ error: '原图加载失败，请检查连接后重试' })}
            />
          </div>
          <footer>
            <span role="status" className="ui-digits">
              {result?.status ?? '正在检查原图…'}
            </span>
            <div role="group" aria-label="预览背景">
              {backgrounds.map((value) => (
                <button key={value} type="button" className="btn small" aria-pressed={value === background} onClick={() => choose(value)}>
                  {value}
                </button>
              ))}
            </div>
          </footer>
        </>
      )}
    </dialog>
  )
}
