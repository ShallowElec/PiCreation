import { shotShows } from '@picreation/kernel/shared/shots'
import { studioMedia, type StudioMedia } from '@picreation/kernel/shared/studio'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowBack, ArrowForward, IconButton, Trash } from '../../icons'
import type { Point } from '../camera'
import { DirectorAsset, DirectorBoard } from './DirectorEditor'
import { MediaPicker, mediaUrl, type EditorProps } from './fields'
import { PictureSurface, StudioColor } from './PictureSurface'
import './colorizeEditor.css'

type Props = EditorProps<'colorize'>
const maxPoints = 128
const middle = { x: 0.5, y: 0.5 }
const position = ({ x, y }: Point) => ({ left: `${x * 100}%`, top: `${y * 100}%` })

/** Use actual sRGB samples, never colours mixed by thumbnail compression or interpolation. */
function colours(image: HTMLImageElement, at?: Point) {
  const { naturalWidth: w, naturalHeight: h } = image
  if (!w || !h) return
  const canvas = document.createElement('canvas')
  const scale = Math.min(1, 128 / Math.max(w, h))
  canvas.width = at ? 1 : Math.max(1, Math.round(w * scale))
  canvas.height = at ? 1 : Math.max(1, Math.round(h * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  try {
    ctx.imageSmoothingEnabled = false
    if (at) ctx.drawImage(image, Math.min(w - 1, Math.floor(at.x * w)), Math.min(h - 1, Math.floor(at.y * h)), 1, 1, 0, 0, 1, 1)
    else ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
    const counts = new Map<number, number>()
    for (let i = 0; i < data.length; i += 4) {
      if (!data[i + 3]) continue
      const rgb = (data[i]! << 16) | (data[i + 1]! << 8) | data[i + 2]!
      counts.set(rgb, (counts.get(rgb) ?? 0) + 1)
    }
    const palette: string[] = []
    const seen = new Set<number>()
    for (const [rgb] of [...counts].sort((a, b) => b[1] - a[1])) {
      const bucket = rgb & 0xf8f8f8
      if (seen.has(bucket)) continue
      seen.add(bucket)
      palette.push('#' + rgb.toString(16).padStart(6, '0').toUpperCase())
      if (palette.length === 12) break
    }
    return palette
  } catch (error) {
    if (!(error instanceof DOMException)) throw error
  }
}

function PointBoard({
  source,
  label,
  revision,
  apply,
  children,
}: {
  source: StudioMedia
  label: string
  revision: Props['spec']
  apply(point: Point): void
  children: ReactNode
}) {
  const [cursor, move] = useState<Point>()
  return (
    <PictureSurface
      source={source}
      label={label}
      description="点击图片，或用方向键定位、回车确认。按住 Shift 加快移动。"
      revision={revision}
      onStart={() => {
        move(undefined)
        return { end: apply }
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || e.ctrlKey || e.altKey || e.metaKey) return
        const { x, y } = cursor ?? middle
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          apply({ x, y })
          return
        }
        const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
        const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')
        if (!dx && !dy) return
        e.preventDefault()
        const nudge = (n: number, d: number, side: number) => Math.max(0, Math.min(1, n + (d * (e.shiftKey ? 10 : 1)) / side))
        move({ x: nudge(x, dx, source.width), y: nudge(y, dy, source.height) })
      }}
    >
      {children}
      {cursor && <i className="colorize-cursor" style={position(cursor)} aria-hidden="true" />}
    </PictureSurface>
  )
}

export function ColorizeEditor({ spec, media, store, tool, set, result }: Props) {
  const original = media[0]!
  const line = media[1]
  const targets = media.slice(2)
  const limit = Math.min(12, (tool.maxInputs ?? 14) - 2)
  const [active, choose] = useState(0)
  const index = Math.min(active, targets.length - 1)
  const target = targets[index]
  const number = index + 1
  const current = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    current.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [index])
  const [sampling, sample] = useState(false)
  const [comparing, compare] = useState(false)
  const previous = result?.made?.recipe.creation?.studio
  const output =
    result &&
    previous?.spec.kind === 'colorize' &&
    previous.media.length === media.length &&
    previous.media.every((m, i) => m.asset === media[i]!.asset)
      ? index === 0
        ? studioMedia(result)
        : result.extras?.[index - 1]
      : undefined
  const picking = !target || sampling
  const source = picking ? original : comparing && output ? output : target
  const image = useRef<HTMLImageElement>(null)
  const [sampled, remember] = useState<{ asset: string; palette: string[] | undefined }>()
  const palette = sampled?.asset === original.asset ? sampled : undefined
  const [swatch, pick] = useState<string>()
  const [warning, warn] = useState('')
  const color = swatch ?? palette?.palette?.[0] ?? '#FF7044'
  const select = (i: number) => {
    choose(i)
    sample(false)
    warn('')
  }
  const chooseColor = (value: string) => {
    pick(value)
    sample(false)
    warn('')
  }
  const { corrections } = spec
  const append = (items: StudioMedia[]) => {
    set(spec, [...media, ...items])
    select(targets.length)
  }
  // Points belong to a frame, not an asset: the same drawing can occur twice in the sequence.
  const swap = (to: number) => {
    const next = media.slice()
    next[index + 2] = targets[to]!
    next[to + 2] = target!
    const moved = corrections.map((p) => (p.index === index ? { ...p, index: to } : p.index === to ? { ...p, index } : p))
    set({ ...spec, corrections: moved }, next)
    select(to)
  }
  const replace = (item?: StudioMedia) => {
    if (item && item.asset === target?.asset) return
    const kept = corrections.filter((p) => p.index !== index)
    if (item) set({ ...spec, corrections: kept }, media.with(index + 2, item))
    else {
      set({ ...spec, corrections: kept.map((p) => (p.index > index ? { ...p, index: p.index - 1 } : p)) }, media.toSpliced(index + 2, 1))
      select(Math.max(0, Math.min(index, targets.length - 2)))
    }
  }
  const apply = (point: Point) => {
    if (picking) {
      const pixels = image.current && colours(image.current, point)
      if (!pixels) return warn('参考图无法取色，请手动选择修正颜色')
      if (!pixels[0]) return warn('此处透明，请选择有颜色的位置')
      chooseColor(pixels[0])
    } else if (corrections.length < maxPoints) {
      set({ ...spec, corrections: [...corrections, { index, ...point, color }] })
    }
  }
  const mismatch = line && (original.width !== line.width || original.height !== line.height)
  const counts = targets.map(() => 0)
  for (const point of corrections) counts[point.index] = counts[point.index]! + 1
  return (
    <div className="studio-picture colorize-editor">
      <div>
        <div className="studio-picture-row">
          <strong>{picking ? '彩色参考图取色' : `目标线稿 ${number} / ${targets.length}`}</strong>
          {target && (
            <button
              type="button"
              className="btn small"
              aria-pressed={sampling}
              onClick={() => {
                sample(!sampling)
                warn('')
              }}
            >
              {sampling ? '返回线稿' : '从参考图取色'}
            </button>
          )}
          {!picking && output && (
            <button type="button" className="btn small" aria-pressed={comparing} onClick={() => compare(!comparing)}>
              {comparing ? '查看原线稿' : '对照上次上色'}
            </button>
          )}
          {line && targets.length < limit && (
            <MediaPicker store={store} kinds={['image']} label="添加目标线稿" onPick={(item) => append([item])} />
          )}
        </div>
        <PointBoard
          key={`${picking ? 'ref' : index}:${source.asset}`}
          source={source}
          label={picking ? '彩色参考图取色区' : `第 ${number} 张线稿修正区`}
          revision={spec}
          apply={apply}
        >
          {!picking &&
            corrections.map(
              (point, i) =>
                point.index === index && (
                  <button
                    type="button"
                    key={i}
                    className="colorize-point"
                    style={{ ...position(point), backgroundColor: point.color }}
                    aria-label={`移除修正点 ${i + 1}，${point.color}`}
                    data-tip={`移除 ${point.color}`}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => set({ ...spec, corrections: corrections.toSpliced(i, 1) })}
                  />
                ),
            )}
        </PointBoard>
        {picking ? (
          <small>
            点选参考图中的颜色，作为修正颜色。{!line ? '请添加与参考图对应的同尺寸线稿。' : !target && '请添加需要上色的目标线稿。'}
          </small>
        ) : (
          <div className="studio-picture-row">
            <small>{comparing && output && '正在对照上次结果。'}点击色块或背景，避开墨线。点色标移除，同一区域以最后一次为准。</small>
            <small aria-live="polite">
              修正点 {corrections.length} / {maxPoints}
            </small>
            {!!counts[index] && (
              <button
                type="button"
                className="btn small"
                onClick={() => set({ ...spec, corrections: corrections.filter((p) => p.index !== index) })}
              >
                清除本张修正
              </button>
            )}
            {corrections.length >= maxPoints && <small role="alert">修正点已满，请先移除部分色标</small>}
          </div>
        )}
        {warning && <small role="alert">{warning}</small>}
        {target && (
          <>
            <div className="direction-reel" role="group" aria-label="目标线稿顺序">
              {targets.map((item, i) => (
                <button
                  type="button"
                  key={`${i}:${item.asset}`}
                  ref={i === index ? current : null}
                  aria-label={`目标线稿 ${i + 1}`}
                  aria-pressed={i === index}
                  onClick={() => select(i)}
                >
                  <DirectorAsset item={item} label={`目标线稿 ${i + 1}`} />
                  <span>
                    <b>{i + 1}</b>
                    {counts[i] ? `${counts[i]} 处修正` : ''}
                  </span>
                </button>
              ))}
            </div>
            <div className="studio-picture-row">
              <IconButton small label={`前移目标线稿 ${number}`} disabled={!index} onClick={() => swap(index - 1)}>
                <ArrowBack />
              </IconButton>
              <IconButton small label={`后移目标线稿 ${number}`} disabled={index === targets.length - 1} onClick={() => swap(index + 1)}>
                <ArrowForward />
              </IconButton>
              <MediaPicker store={store} label={`更换目标线稿 ${number}`} kinds={['image']} onPick={replace} />
              <IconButton small label={`移除目标线稿 ${number}`} onClick={() => replace()}>
                <Trash />
              </IconButton>
              <small>
                {target.width} × {target.height}
                {counts[index] ? ' · 换图或移除会清除本张修正' : ''}
              </small>
            </div>
          </>
        )}
        {line && targets.length < limit && (
          <DirectorBoard store={store}>
            {(cues, doc) => {
              const images = cues.flatMap(({ shot }) => {
                const m = shotShows(doc, shot.id)?.source
                return m?.kind === 'image' && m.width && m.height ? [studioMedia({ ...m, width: m.width, height: m.height })] : []
              })
              return (
                <>
                  <small>
                    仅取分镜当前显示的静态图，{cues.length} 镜中有 {images.length} 张。
                    {targets.length + images.length > limit && `最多再添加 ${limit - targets.length} 张，请缩短范围。`}
                  </small>
                  <button
                    type="button"
                    className="btn small"
                    disabled={!images.length || targets.length + images.length > limit}
                    onClick={() => append(images)}
                  >
                    按分镜顺序追加线稿
                  </button>
                </>
              )
            }}
          </DirectorBoard>
        )}
      </div>
      <aside>
        <section>
          <strong>上色参考</strong>
          <div className="colorize-pair">
            <div>
              <img
                key={original.asset}
                className="colorize-original"
                ref={image}
                alt="彩色参考图"
                draggable={false}
                src={mediaUrl(original.asset)}
                onLoad={(e) => remember({ asset: original.asset, palette: colours(e.currentTarget) })}
                onError={() => remember({ asset: original.asset, palette: undefined })}
              />
              <small>
                {original.width} × {original.height}
              </small>
              <MediaPicker
                store={store}
                kinds={['image']}
                label="更换彩色参考"
                onPick={(item) => {
                  pick(undefined)
                  warn('')
                  set(spec, media.with(0, item))
                }}
              />
            </div>
            <div>
              {line ? (
                <>
                  <DirectorAsset key={line.asset} item={line} label="对应线稿" />
                  <small>
                    {line.width} × {line.height}
                  </small>
                </>
              ) : (
                <small>同一画面，未上色的线稿</small>
              )}
              <MediaPicker
                store={store}
                label={line ? '更换对应线稿' : '添加对应线稿'}
                kinds={['image']}
                onPick={(item) => set(spec, line ? media.with(1, item) : [original, item])}
              />
            </div>
          </div>
          {mismatch && <small role="alert">彩色参考图与对应线稿的尺寸不同，请更换其中一张。</small>}
          <small>使用白底或透明底线稿，每张最多 512 个可填色区域。</small>
        </section>
        <section>
          <strong>参考图常用色</strong>
          {!palette ? (
            <small role="status">正在取色…</small>
          ) : !palette.palette?.length ? (
            <small role="alert">未能提取可见颜色，请检查彩色参考图或手动选色。</small>
          ) : (
            <div className="studio-picture-row colorize-palette" role="group" aria-label="参考图常用色">
              {palette.palette.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  aria-label={`选用 ${hex}`}
                  data-tip={hex}
                  aria-pressed={color === hex}
                  style={{ backgroundColor: hex }}
                  onClick={() => chooseColor(hex)}
                />
              ))}
            </div>
          )}
          <StudioColor label="修正颜色" value={color} change={chooseColor} />
        </section>
        <section>
          <label>
            <input
              type="checkbox"
              aria-label="自动闭合缺口"
              checked={spec.closeGaps}
              onChange={(e) => set({ ...spec, closeGaps: e.target.checked })}
            />{' '}
            自动闭合缺口
          </label>
          <small>闭合缺口需另装 GapCloser，约 498 MB。</small>
          <label>
            <input
              type="checkbox"
              aria-label="逐张传色"
              checked={spec.propagate}
              onChange={(e) => set({ ...spec, propagate: e.target.checked })}
            />{' '}
            逐张传色
          </label>
          <small>{spec.propagate ? '从第二张开始，以上一张修正后的结果为参考。' : '每张都使用原参考图，修正只影响当前张。'}</small>
          <small>按顺序平涂，最多 {limit} 张。首张为主结果，其余保存在同一张卡上。</small>
          <small>单张不超过 64 MiB，长边上限 8192 像素，总像素上限 16,777,216。</small>
        </section>
      </aside>
    </div>
  )
}
