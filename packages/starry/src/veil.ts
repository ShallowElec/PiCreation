/**
 * The veil: a live field of star-noise laid over a picture. While a picture is being made the
 * veil covers it; when the picture is ready it develops out of the noise: shapes first, then
 * detail, colour last. The noise is the starfield, so the starlight explains what the model does.
 */

const reducedMotion = (): boolean => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches

/** Six noise frames shared by every veil of the same size, so many cards cost one set. */
const frameCache = new Map<string, ImageBitmap[] | HTMLCanvasElement[]>()

function noiseFrames(w: number, h: number): HTMLCanvasElement[] {
  const key = `${w}x${h}`
  const cached = frameCache.get(key)
  if (cached) return cached as HTMLCanvasElement[]
  const frames: HTMLCanvasElement[] = []
  for (let f = 0; f < 6; f++) {
    const c = Object.assign(document.createElement('canvas'), { width: w, height: h })
    const g = c.getContext('2d') as CanvasRenderingContext2D
    const image = g.createImageData(w, h)
    const q = image.data
    for (let i = 0; i < q.length; i += 4) {
      const r = Math.random()
      const v = r > 0.9935 ? 150 + Math.random() * 105 : Math.random() * Math.random() * 46
      q[i] = 20 + v
      q[i + 1] = 18 + v
      q[i + 2] = 15 + v
      q[i + 3] = 255
    }
    g.putImageData(image, 0, 0)
    frames.push(c)
  }
  if (frameCache.size > 24) frameCache.delete(frameCache.keys().next().value as string)
  frameCache.set(key, frames)
  return frames
}

export class NoiseVeil {
  private readonly canvas: HTMLCanvasElement
  private readonly ctx: CanvasRenderingContext2D
  private frames: HTMLCanvasElement[] = []
  private raf = 0
  /** Covering a picture, so the noise should boil; frozen, it stays one still frame until thawed. */
  private live = false
  private frozen = false
  private last = 0
  private index = 0
  private fade: Animation | null = null
  private readonly reduce = reducedMotion()
  private readonly ro: ResizeObserver | null

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas
    this.ctx = canvas.getContext('2d') as CanvasRenderingContext2D
    this.ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.size())
    if (!this.ctx) return
    this.size()
    this.ro?.observe(canvas)
  }

  /** Cover the picture with live noise. */
  cover(ms = 0): void {
    this.fade?.cancel()
    this.canvas.style.opacity = '1'
    if (ms && !this.reduce)
      this.fade = this.canvas.animate([{ opacity: 0 }, { opacity: 1 }], { duration: ms, easing: 'cubic-bezier(.22,.8,.24,1)' })
    this.boil()
  }

  /**
   * Develop `picture` out of the noise. The veil thins fast at first and slowly at the end,
   * while the picture sharpens and only then takes its colour.
   */
  develop(picture: HTMLElement | null, ms = 2400): Promise<void> {
    this.fade?.cancel()
    if (this.reduce) {
      this.hide()
      return Promise.resolve()
    }
    this.boil()
    // A veil already thinned by previews develops from where it is.
    const from = Number(this.canvas.style.opacity || 1)
    this.fade = this.canvas.animate(
      [
        { opacity: from, offset: 0 },
        { opacity: 0.62 * from, offset: 0.22 },
        { opacity: 0.22 * from, offset: 0.6 },
        { opacity: 0, offset: 1 },
      ],
      { duration: ms, easing: 'linear', fill: 'forwards' },
    )
    picture?.animate(
      [
        { filter: 'blur(14px) saturate(0) brightness(1.15)', offset: 0 },
        { filter: 'blur(4px) saturate(0.1) brightness(1.05)', offset: 0.45 },
        { filter: 'blur(0.5px) saturate(0.55) brightness(1)', offset: 0.75 },
        { filter: 'blur(0) saturate(1) brightness(1)', offset: 1 },
      ],
      { duration: ms * 1.1, easing: 'cubic-bezier(.22,.8,.24,1)' },
    )
    return this.fade.finished.then(
      () => this.hide(),
      () => undefined,
    )
  }

  /** Thin the veil to `opacity` over `ms`, so the picture under it shows through more, e.g. as previews arrive. */
  thin(opacity: number, ms = 600): void {
    const from = getComputedStyle(this.canvas).opacity
    this.fade?.cancel()
    this.fade = null
    this.canvas.style.opacity = String(opacity)
    if (ms && !this.reduce) this.canvas.animate([{ opacity: from }, { opacity }], { duration: ms, easing: 'cubic-bezier(.22,.8,.24,1)' })
    this.boil()
  }

  /** Fade the veil away without developing anything, e.g. when the engine's own previews take over. */
  clear(ms = 480): void {
    if (this.canvas.style.opacity === '0' && !this.fade) return
    this.fade?.cancel()
    if (this.reduce) {
      this.hide()
      return
    }
    this.fade = this.canvas.animate([{ opacity: getComputedStyle(this.canvas).opacity }, { opacity: 0 }], {
      duration: ms,
      easing: 'cubic-bezier(.4,0,1,1)',
      fill: 'forwards',
    })
    this.fade.finished.then(
      () => this.hide(),
      () => undefined,
    )
  }

  hide(): void {
    this.fade?.cancel()
    this.fade = null
    this.canvas.style.opacity = '0'
    this.live = false
    this.stop()
  }

  /**
   * Keeps the noise still, for while something else needs the GPU, such as a picture being made on this machine. Fades
   * and developing still play: they are short and end by themselves.
   */
  freeze(): void {
    this.frozen = true
    this.stop()
  }

  thaw(): void {
    this.frozen = false
    if (this.live) this.boil()
  }

  destroy(): void {
    this.hide()
    this.ro?.disconnect()
  }

  private size(): void {
    // The noise is the picture's grain, not the screen's: 1.5× is enough and keeps big cards cheap.
    const d = Math.min(1.5, window.devicePixelRatio || 1)
    const w = Math.max(1, Math.round(this.canvas.clientWidth * d))
    const h = Math.max(1, Math.round(this.canvas.clientHeight * d))
    if (w === this.canvas.width && h === this.canvas.height && this.frames.length) return
    this.canvas.width = w
    this.canvas.height = h
    this.frames = noiseFrames(w, h)
    this.draw()
  }

  private draw(): void {
    if (!this.ctx) return
    const frame = this.frames[this.index % this.frames.length]
    if (frame) this.ctx.drawImage(frame, 0, 0)
  }

  private stop(): void {
    cancelAnimationFrame(this.raf)
    this.raf = 0
  }

  private boil(): void {
    this.live = true
    if (this.frozen) {
      this.draw()
      return
    }
    if (this.raf || !this.ctx) return
    const step = (now: number): void => {
      this.raf = requestAnimationFrame(step)
      if (this.reduce || now - this.last < 66) return
      this.last = now
      this.index = (this.index + 1 + Math.floor(Math.random() * 4)) % 6
      this.draw()
    }
    this.draw()
    this.raf = requestAnimationFrame(step)
  }
}
