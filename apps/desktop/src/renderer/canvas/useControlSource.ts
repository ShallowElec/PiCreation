import { assetUrl } from '@picreation/kernel/shared/api'
import type { Recipe } from '@picreation/kernel/shared/image'
import type { Worded } from '@picreation/kernel/shared/reason'
import { useEffect, useMemo, useState } from 'react'
import { failureOf } from '../../shared/failure'
import { api } from '../bridge'
import { holds, type Store } from '../store'
import type { Conversion } from './controlMap'

export type Picture = File | { asset: string; name: string }
type Mode = Conversion['kind'] | 'trace' | 'extract' | 'base' | 'inverted'
interface Prepared {
  trace?: string
  image?: HTMLImageElement
  pixels?: ImageData
  problem?: Worded
  waiting?: string
}

/** Crop the processing area to the fitted picture. Padding it first would add two false edges to Canny. */
function fitted(image: HTMLImageElement, width: number, height: number, base?: 'base' | 'inverted') {
  const canvas = document.createElement('canvas')
  if (base) {
    // The base already includes the paper margins. Stretch both axes exactly like its normalized strokes.
    canvas.width = width
    canvas.height = height
  } else {
    const scale = Math.min(width / image.naturalWidth, height / image.naturalHeight)
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法读取图片，请减小输出尺寸')
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
  if (base === 'inverted') {
    ctx.globalCompositeOperation = 'difference'
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
  }
  return ctx.getImageData(0, 0, canvas.width, canvas.height)
}

/** A file stays local except on an explicit request for depth, which needs a project asset. */
async function depthAsset(store: Store, picture: Picture, live: () => boolean) {
  const may = () => {
    if (!store.state.online || !holds(store.state, 'edit')) throw new Error('项目已断开或没有编辑权限')
    return live()
  }
  let asset: string
  if ('asset' in picture) asset = picture.asset
  else {
    const bytes = new Uint8Array(await picture.arrayBuffer())
    if (!may()) return
    asset = await api.importImage(bytes)
  }
  if (may()) return api.depthMap(asset)
}

/** Neither a late depth result nor a previous worker's pixels may become the map for a new source or tool. */
export function useControlSource(
  store: Store,
  picture: Picture | undefined,
  mode: Mode,
  { width, height }: Recipe,
  threshold: number,
  whiteInk: boolean,
  retry: number,
): Prepared {
  const request = useMemo(
    () => ({ picture, mode, width, height, threshold, whiteInk, retry }),
    [picture, mode, width, height, threshold, whiteInk, retry],
  )
  const [prepared, show] = useState<{ request: typeof request; result: Prepared }>()
  useEffect(() => {
    show(undefined)
    const { picture, mode, width, height, threshold, whiteInk } = request
    if (!picture) return
    const visit = store.operation()
    let cancelled = false
    const live = () => !cancelled && visit.here()
    let worker: Worker | undefined
    let local: string | undefined
    const finish = (result: Prepared) => {
      worker?.terminate()
      if (live()) show({ request, result })
    }
    const read = async (source: Picture) => {
      const asset = mode === 'extract' ? await depthAsset(store, source, live) : 'asset' in source ? source.asset : undefined
      if (!live()) return
      const image = new Image()
      if (asset) image.src = assetUrl(asset)
      else if (mode !== 'extract' && source instanceof File) image.src = local = URL.createObjectURL(source)
      else throw new Error('图片已断开，请重新选择')
      await image.decode()
      if (!live()) return
      if (mode === 'trace') return finish({ trace: image.src })
      // A saved base already has its paper and antialiased edges. Only resize or invert it when necessary.
      if (mode === 'base' && image.naturalWidth === width && image.naturalHeight === height) return finish({ image })
      if (mode === 'base' || mode === 'inverted') return finish({ pixels: fitted(image, width, height, mode) })
      const pixels = fitted(image, width, height)
      const options: Conversion = { kind: mode === 'extract' ? 'depth' : mode, threshold, whiteInk }
      worker = new Worker(new URL('./controlMap.worker.ts', import.meta.url), { type: 'module' })
      worker.onmessage = ({ data }: MessageEvent<ImageData | null>) =>
        finish(
          data
            ? { pixels: data }
            : { problem: { message: mode === 'canny' ? '未找到轮廓，请调低阈值或换一张图片' : '未找到笔迹，请检查原稿底色或调高阈值' } },
        )
      worker.onerror = (e) => finish({ problem: failureOf('处理控制图失败', e.message) })
      worker.onmessageerror = () => finish({ problem: { message: '无法读取处理结果，请重试' } })
      worker.postMessage({ pixels, options }, [pixels.data.buffer])
    }
    void read(picture).catch((err: unknown) => {
      const message =
        mode === 'base' || mode === 'inverted'
          ? '无法读取已保存的线稿，请重试、替换或移除线稿'
          : mode === 'extract'
            ? '提取深度失败'
            : '无法读取图片'
      finish({ problem: failureOf(message, err) })
    })
    return () => {
      cancelled = true
      worker?.terminate()
      if (local) URL.revokeObjectURL(local)
    }
  }, [request, store])
  if (!picture) return {}
  if (prepared?.request === request) return prepared.result
  return { waiting: mode === 'extract' ? '正在提取深度…' : mode === 'trace' ? '正在载入图片…' : '正在处理控制图…' }
}
