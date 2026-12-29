import { maskAt, type Adjustment, type Effect, type Mask } from '@picreation/kernel/shared/effects'
import type { Grade } from '@picreation/kernel/shared/finish'
import type { Transform } from '@picreation/kernel/shared/motion'
import { endOf, type PlayedClip } from '@picreation/kernel/shared/timeline'
import type { ActiveVisual } from './playback'
import * as pixels from './previewPixels'

type Context = CanvasRenderingContext2D
type Input = HTMLImageElement | HTMLVideoElement
type Source = { input: Input; framing: ReturnType<typeof pictureFit>; value: Transform }

const enabled = (effect: Effect) =>
  !effect.disabled && (!('amount' in effect) || effect.amount > 0) && (effect.type !== 'tones' || !!(effect.highlights || effect.shadows))

export function activeAdjustments(layers: Adjustment[] | undefined, frame: number) {
  return layers?.filter((layer) => !layer.disabled && frame >= layer.start && frame < endOf(layer) && layer.effects.some(enabled))
}

/** Native playback, including CSS blends, needs no intermediate surface except when mixing two blended shots over black. */
export function needsCanvas({ clip, reveal, dissolving }: ActiveVisual) {
  return !!(reveal || clip.effects?.some(enabled) || (dissolving && clip.blend && clip.blend !== 'normal'))
}

export function pictureFit(clip: PlayedClip) {
  const cover = clip.fit === 'cover'
  return {
    cover,
    x: cover ? (1 + (clip.panX ?? 0)) / 2 : 0.5,
    y: cover ? (1 + (clip.panY ?? 0)) / 2 : 0.5,
    zoom: cover ? (clip.zoom ?? 1) : 1,
  }
}

export function drawFitted(ctx: Context, input: Input, width: number, height: number, { cover, zoom, x, y }: Source['framing']) {
  const video = 'videoWidth' in input
  const w = video ? input.videoWidth : input.naturalWidth
  const h = video ? input.videoHeight : input.naturalHeight
  if (!w || !h || (video && input.readyState < 2)) return false
  const scale = (cover ? Math.max : Math.min)(width / w, height / h) * zoom
  ctx.clearRect(0, 0, width, height)
  ctx.drawImage(input, (width - w * scale) * x, (height - h * scale) * y, w * scale, h * scale)
  return true
}

function context(canvas: HTMLCanvasElement, read: boolean) {
  const ctx = canvas.getContext('2d', { willReadFrequently: read })
  if (!ctx) throw new DOMException('无法创建画面缓冲区')
  return ctx
}

function composite(target: Context, source: Context, mode: GlobalCompositeOperation) {
  target.save()
  target.globalCompositeOperation = mode
  target.drawImage(source.canvas, 0, 0)
  target.restore()
}

function matte(ctx: Context, mask: Mask, frame: number, width: number, height: number) {
  const { x, y, shape, points, feather } = maskAt(mask, frame)
  const w = width * mask.width,
    h = height * mask.height
  const cx = width * x,
    cy = height * y
  ctx.clearRect(0, 0, width, height)
  ctx.save()
  if (feather) ctx.filter = `blur(${Math.min(w, h) * feather}px)`
  ctx.beginPath()
  if (shape === 'ellipse') ctx.ellipse(cx, cy, w / 2, h / 2, 0, 0, 2 * Math.PI)
  else if (shape === 'rectangle') ctx.rect(cx - w / 2, cy - h / 2, w, h)
  else for (const point of points!) ctx.lineTo(cx + (point.x - 0.5) * w, cy + (point.y - 0.5) * h)
  ctx.fill('evenodd')
  ctx.restore()
}

/** A blurred edge or white flash must not make a transparent overlay opaque. */
function blur(ctx: Context, sigma: number) {
  ctx.save()
  ctx.filter = `blur(${sigma}px)`
  ctx.globalCompositeOperation = 'source-atop'
  ctx.drawImage(ctx.canvas, 0, 0)
  ctx.restore()
}

function peak(ctx: Context, { type, progress }: NonNullable<ActiveVisual['reveal']>, width: number, height: number) {
  const intensity = 1 - Math.abs(2 * progress - 1)
  if (type === 'blur') blur(ctx, Math.min(width, height) * 0.02 * intensity)
  if (type === 'flash') {
    ctx.save()
    ctx.globalCompositeOperation = 'source-atop'
    ctx.globalAlpha = intensity
    ctx.fillStyle = 'white'
    ctx.fillRect(0, 0, width, height)
    ctx.restore()
  }
}

/** Reuse the working planes across the entire effect stack. No additional media elements or clocks. */
export class PreviewCanvas {
  readonly sources = new Map<string, Source>()
  paint?: () => void
  private picture?: Context
  private spare?: Context
  private mask?: Context
  private rows?: Uint16Array

  private readonly width: number
  private readonly height: number
  private still?: PlayedClip
  private decoded?: WeakMap<HTMLVideoElement, Context>

  constructor(width: number, height: number) {
    this.width = width
    this.height = height
  }

  private buffer(read = false) {
    const canvas = document.createElement('canvas')
    canvas.width = this.width
    canvas.height = this.height
    return context(canvas, read)
  }

  private apply(ctx: Context, effects: Effect[] | undefined, frame: number, grade?: Grade) {
    if (!grade && !effects?.length) return
    const { width, height } = this
    // Consecutive colour effects share a single unpremultiplied readback. Only materialize on a canvas operation.
    let pending: ImageData | undefined
    const image = () => (pending ??= ctx.getImageData(0, 0, width, height))
    const flush = () => {
      if (pending) ctx.putImageData(pending, 0, 0)
      pending = undefined
    }
    if (grade) pixels.grade(image(), grade)
    for (const effect of effects ?? []) {
      if (!enabled(effect)) continue
      const region = effect.mask
      const original = region && effect.type !== 'mask' ? (this.spare ??= this.buffer()) : undefined
      if (original) {
        flush()
        composite(original, ctx, 'copy')
      }
      switch (effect.type) {
        case 'mask':
          break
        case 'flipX':
        case 'flipY': {
          flush()
          const horizontal = effect.type === 'flipX'
          ctx.save()
          ctx.translate(horizontal ? width : 0, horizontal ? 0 : height)
          ctx.scale(horizontal ? -1 : 1, horizontal ? 1 : -1)
          composite(ctx, ctx, 'copy')
          ctx.restore()
          break
        }
        case 'blur':
          flush()
          blur(ctx, Math.min(width, height) * 0.02 * effect.amount)
          break
        case 'key':
          pixels.key(image(), effect)
          break
        case 'lut':
        case 'tones':
          pixels.lookup(image(), effect)
          break
        case 'grain':
          pixels.grain(image(), effect.amount, frame)
          break
        case 'vignette':
          pixels.vignette(image(), effect.amount)
          break
        case 'mosaic':
          pixels.mosaic(image(), effect.amount)
          break
        case 'sharpen':
          pixels.sharpen(image(), effect.amount, (this.rows ??= new Uint16Array(width * 4 * 3)))
          break
      }
      if (!region) continue
      flush()
      const mask = (this.mask ??= this.buffer())
      matte(mask, region, frame, width, height)
      composite(ctx, mask, region.invert ? 'destination-out' : 'destination-in')
      if (original) {
        // Add complementary premultiplied contributions; source-over would darken a feather twice.
        composite(original, mask, region.invert ? 'destination-in' : 'destination-out')
        composite(ctx, original, 'lighter')
      }
    }
    flush()
  }

  private place(output: Context, picture: Context, { clip, opacity, dissolving, slide, reveal }: ActiveVisual, value: Transform) {
    const { width, height } = this
    const overlay = 'lane' in clip
    const blend = clip.blend && clip.blend !== 'normal' ? clip.blend : 'source-over'
    const mode = dissolving ? 'lighter' : blend
    // Main pictures enter a transition already transformed and flattened onto their own black backing.
    const separate = reveal || (!overlay && (slide || (dissolving && blend !== 'source-over')))
    const placed = separate ? (this.spare ??= this.buffer()) : output
    if (separate) {
      if (overlay) placed.clearRect(0, 0, width, height)
      else placed.fillRect(0, 0, width, height)
    }
    placed.save()
    placed.translate((0.5 + value.x + (overlay ? slide : 0)) * width, (0.5 + value.y) * height)
    placed.rotate((value.rotation * Math.PI) / 180)
    placed.scale(value.scale, value.scale)
    placed.globalAlpha = value.opacity * (separate && (overlay || dissolving) ? 1 : opacity)
    placed.globalCompositeOperation = separate ? (overlay ? 'source-over' : blend) : mode
    placed.drawImage(picture.canvas, -width / 2, -height / 2)
    placed.restore()
    if (!separate) return

    if (overlay && reveal) peak(placed, reveal, width, height)
    output.save()
    if (reveal?.type === 'wipe') {
      output.beginPath()
      output.rect(0, 0, width * reveal.progress, height)
      output.clip()
    }
    const zoom = reveal?.type === 'zoom' ? 1 + 0.3 * (1 - reveal.progress) : 1
    // A dip overlapping a wipe fades to black, not back to the previous shot under the wipe.
    output.globalAlpha = overlay || dissolving ? opacity : 1
    output.globalCompositeOperation = dissolving ? 'lighter' : overlay ? blend : 'source-over'
    output.drawImage(
      placed.canvas,
      width * ((1 - zoom) / 2 + (overlay ? 0 : slide)),
      (height * (1 - zoom)) / 2,
      width * zoom,
      height * zoom,
    )
    output.restore()
    if (!overlay && reveal) peak(output, reveal, width, height)
  }

  render(canvas: HTMLCanvasElement, visual: ActiveVisual[], adjustments: Adjustment[] | undefined, frame: number) {
    // Two paused decoders can finish alternate seeks without ever being ready together. Keep their latest
    // pictures separately only during that overlap, instead of blocking comparison or reverse playback.
    let videos = 0,
      paused = false,
      seeking = false
    for (const { input } of this.sources.values()) {
      if (!('seeking' in input)) continue
      videos++
      paused ||= input.paused
      seeking ||= input.seeking && input.readyState < 2
    }
    if (videos < 2 || !paused) this.decoded = undefined
    else this.decoded ??= new WeakMap()
    if (seeking && !this.decoded) return
    const output = context(canvas, !!adjustments?.length)
    const { width, height } = this
    if (visual.some(({ clip }) => !clip.source || clip.source.kind === 'audio')) output.clearRect(0, 0, width, height)
    else output.fillRect(0, 0, width, height)
    for (const layer of visual) {
      const { clip } = layer
      const source = this.sources.get(clip.id)
      if (!source) continue
      const { input } = source
      const stepping = this.decoded && 'paused' in input && input.paused ? input : undefined
      const last = stepping && this.decoded?.get(stepping)
      if (stepping && stepping.readyState < 2) {
        if (last) this.place(output, last, layer, source.value)
        continue
      }
      const read = !!clip.grade || !!clip.effects?.length
      const picture = stepping ? (last ?? this.buffer(read)) : (this.picture ??= this.buffer(read))
      if (this.still !== clip) {
        if (!stepping) this.still = undefined
        if (!drawFitted(picture, input, width, height, source.framing)) continue
        this.apply(picture, clip.effects, frame - layer.start, clip.grade)
        if (stepping) this.decoded?.set(stepping, picture)
        if (
          clip.source?.kind === 'image' &&
          !clip.effects?.some((effect) => enabled(effect) && (effect.type === 'grain' || effect.mask?.keys?.length))
        ) {
          this.still = clip
        }
      }
      this.place(output, picture, layer, source.value)
    }
    if (adjustments) for (const layer of adjustments) this.apply(output, layer.effects, frame - layer.start)
  }
}
