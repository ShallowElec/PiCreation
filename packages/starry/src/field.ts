/**
 * The Starry field: single-pixel stars, a living film grain and 1px specks, drawn on one canvas.
 * Nothing glows. Stars follow a power law (most are barely there), some flicker irregularly, and
 * all shift with depth when the view pans or zooms. Specks gather into a surface before it appears
 * and drift out of it when it leaves.
 *
 * The field fills the window behind everything, so a frame must cost little: the stars that do not
 * flicker are plotted once into a few depth layers, which pans and drift only move, and only the
 * flickering few are drawn each frame.
 */

export interface FieldOptions {
  /** Stars per 1300 px², relative. 0 draws no stars (a specks-only layer). */
  density?: number
  /** Film grain strength, 0 for none. */
  grain?: number
  /** Slow sideways drift in px/s for the nearest layer. */
  drift?: number
  /** How far stars follow the view, as a share of the pan. */
  parallax?: number
  /** Frame cap while only stars and grain move; specks and view changes run at 60. */
  fps?: number
  /**
   * A static deep-space field of dim nebula wisps and distant clusters. It sits at infinity: it does not follow pans
   * or drift, which makes the stars in front of it read as depth.
   */
  band?: boolean
  /**
   * Nothing moves by itself: no flicker, drift, living grain or specks, and the stars move only with the view.
   * Defaults to the system's reduced-motion setting; an app with a motion preference of its own passes it here.
   */
  still?: boolean
}

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export interface Speck {
  x0?: number
  y0?: number
  x1?: number
  y1?: number
  /** Position for progress 0–1, in canvas pixels. Overrides x0…y1, for specks that follow moving things. */
  fn?: (k: number) => { x: number; y: number }
  t0?: number
  dur: number
  a?: number
  big?: boolean
  ph?: number
  /** Share of the life spent fading in. */
  fi?: number
}

interface Star {
  x: number
  y: number
  b: number
  z: number
  f1: number
  f2: number
  p1: number
  p2: number
  amp: number
}

type Live = Required<Omit<Speck, 'fn'>> & { fn?: Speck['fn'] }

type Bitmap = OffscreenCanvas | HTMLCanvasElement

/** Steady stars at one depth, plotted into a bitmap the size of the canvas. */
interface Layer {
  z: number
  stars: Star[]
  image: Bitmap
}

/**
 * How many depth layers hold the steady stars; each star's depth is rounded to its layer's. A layer is a bitmap the
 * size of the canvas, drawn every frame, so one more costs memory and fill, and one fewer makes the depth coarser.
 */
const LAYERS = 3

/** How far the zoom may be from the one the layers were plotted for before they are plotted again. */
const ZOOM_SLACK = 0.0005

const reducedMotion = (): boolean => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches

function offscreen(w: number, h: number): Bitmap {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h)
  return Object.assign(document.createElement('canvas'), { width: w, height: h })
}

const wrap = (v: number, m: number): number => ((v % m) + m) % m

/** Starlight is slightly warm. */
const STAR = 'rgb(252,244,230)'

export class StarField {
  private readonly canvas: HTMLCanvasElement
  private readonly ctx: CanvasRenderingContext2D
  private readonly opt: Required<FieldOptions>
  private W = 1
  private H = 1
  private d = 1
  private px = 1
  private stars: Star[] = []
  /** The stars that flicker, drawn each frame; the rest are in `layers`. */
  private twinkling: Star[] = []
  private layers: Layer[] = []
  /** The zoom the layers were plotted for. */
  private plotted = 1
  /** The deep-space haze and its distant clusters, which never move. */
  private back: Bitmap | null = null
  private frames: Bitmap[] = []
  private specks: Live[] = []
  private raf = 0
  private paused = false
  private last = 0
  private seen = true
  private clean = false
  private cost = 0
  private moved = true
  private readonly t0 = performance.now()
  private vx = 0
  private vy = 0
  private vz = 1
  private gx = 0
  private gy = 0
  private gz = 1
  private readonly ro: ResizeObserver | null
  private readonly io: IntersectionObserver | null

  constructor(canvas: HTMLCanvasElement, options: FieldOptions = {}) {
    this.canvas = canvas
    // Without a 2D context (tests, a lost GPU) the field draws nothing and costs nothing.
    this.ctx = canvas.getContext('2d') as CanvasRenderingContext2D
    this.opt = { density: 1, grain: 0.6, drift: 0.9, parallax: 0, fps: 30, band: false, still: reducedMotion(), ...options }
    this.ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.build())
    this.io =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver((entries) => {
            this.seen = entries.some((entry) => entry.isIntersecting)
            this.wake()
          })
    if (!this.ctx) return
    this.build()
    this.ro?.observe(canvas)
    this.io?.observe(canvas)
  }

  /** Where the view is: the pan in px and the zoom. Stars ease toward it. */
  view(x: number, y: number, z = 1): void {
    this.gx = x
    this.gy = y
    this.gz = z
    this.wake()
  }

  set(options: FieldOptions): void {
    const rebuild = (['density', 'grain', 'band'] as const).some((key) => options[key] !== undefined && options[key] !== this.opt[key])
    Object.assign(this.opt, options)
    if (this.opt.still) this.specks = []
    if (rebuild) this.build()
    this.moved = true
    this.wake()
  }

  stats(): { stars: number; ms: number; fps: number } {
    return { stars: this.stars.length, ms: this.cost, fps: this.opt.fps }
  }

  /** An element's box in this canvas's pixels, correct even when an ancestor is scaled. */
  local(element: Element): Rect {
    const r = this.canvas.getBoundingClientRect()
    const e = element.getBoundingClientRect()
    const k = r.width / this.W || 1
    return { x: (e.left - r.left) / k, y: (e.top - r.top) / k, w: e.width / k, h: e.height / k }
  }

  point(clientX: number, clientY: number): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect()
    const k = r.width / this.W || 1
    return { x: (clientX - r.left) / k, y: (clientY - r.top) / k }
  }

  /** The surface breaks into specks, left to right, that drift a few pixels and fade. */
  dissolve(r: Rect, count?: number): void {
    const now = performance.now()
    const n = count ?? Math.max(120, Math.min(900, Math.round((r.w * r.h) / 28)))
    const out: Speck[] = []
    for (let i = 0; i < n; i++) {
      const x = r.x + Math.random() * r.w
      const y = r.y + Math.random() * r.h
      out.push({
        x0: x,
        y0: y,
        x1: x + (Math.random() - 0.5) * 18,
        y1: y - 2 - Math.random() * 14,
        t0: now + ((x - r.x) / Math.max(1, r.w)) * 240 + Math.random() * 60,
        dur: 900 + Math.random() * 700,
        fi: 0.08,
      })
    }
    this.add(out)
  }

  /** Specks gather from a short distance into the surface, before it appears. */
  condense(r: Rect, count?: number): void {
    const now = performance.now()
    const n = count ?? Math.max(120, Math.min(900, Math.round((r.w * r.h) / 28)))
    const out: Speck[] = []
    for (let i = 0; i < n; i++) {
      const x = r.x + Math.random() * r.w
      const y = r.y + Math.random() * r.h
      out.push({
        x0: x + (Math.random() - 0.5) * 44,
        y0: y + (Math.random() - 0.5) * 30,
        x1: x,
        y1: y,
        t0: now + Math.random() * 140,
        dur: 700 + Math.random() * 350,
        fi: 0.4,
      })
    }
    this.add(out)
  }

  emit(speck: Speck): void {
    this.add([speck])
  }

  /**
   * Stops drawing and keeps the last frame, for while something else needs the GPU, such as a picture being made on
   * this machine: the field redraws a window-sized canvas many times a second, and the GPU composites each one.
   */
  pause(): void {
    this.paused = true
    cancelAnimationFrame(this.raf)
    this.raf = 0
  }

  /** Draws again, catching up with where the view went meanwhile. */
  resume(): void {
    if (!this.paused || !this.ctx) return
    this.paused = false
    this.moved = true
    this.wake()
  }

  destroy(): void {
    cancelAnimationFrame(this.raf)
    this.ro?.disconnect()
    this.io?.disconnect()
  }

  /** Asks for a frame unless one is coming. The field stops asking while nothing on it can change. */
  private wake(): void {
    if (!this.raf && !this.paused && this.ctx) this.raf = requestAnimationFrame(this.frame)
  }

  private add(list: Speck[]): void {
    if (this.opt.still || !this.ctx) return
    const now = performance.now()
    const live = list.map((s): Live => ({
      x0: 0,
      y0: 0,
      x1: 0,
      y1: 0,
      t0: now,
      a: 0.16 + Math.pow(Math.random(), 3) * 0.8,
      big: Math.random() < 0.02,
      ph: Math.random() * 6.283,
      fi: 0.15,
      ...s,
    }))
    this.specks = this.specks.concat(live).slice(-6000)
    this.wake()
  }

  private build(): void {
    const c = this.canvas
    this.W = Math.max(1, c.clientWidth)
    this.H = Math.max(1, c.clientHeight)
    this.d = Math.min(2, window.devicePixelRatio || 1)
    this.px = Math.max(1, Math.round(this.d * 0.6))
    c.width = Math.round(this.W * this.d)
    c.height = Math.round(this.H * this.d)
    this.clean = false
    this.moved = true
    const n = Math.min(2400, Math.round(((this.W * this.H) / 1300) * this.opt.density))
    this.stars = []
    this.twinkling = []
    this.layers = Array.from({ length: n ? LAYERS : 0 }, (_, k) => ({
      z: 0.25 + (0.75 * (k + 0.5)) / LAYERS,
      stars: [],
      image: offscreen(c.width, c.height),
    }))
    for (let i = 0; i < n; i++) {
      const depth = Math.random()
      const star: Star = {
        x: Math.random() * this.W,
        y: Math.random() * this.H,
        b: Math.pow(Math.random(), 3.2),
        z: 0.25 + depth * 0.75,
        f1: 0.3 + Math.random() * 1.1,
        f2: 1.3 + Math.random() * 2.2,
        p1: Math.random() * 6.283,
        p2: Math.random() * 6.283,
        // The others would flicker by a few per cent of a faint dot, which no one sees, so they hold still in a layer.
        amp: Math.random() < 0.22 ? 0.38 : 0,
      }
      this.stars.push(star)
      if (star.amp) this.twinkling.push(star)
      else this.layers[Math.min(LAYERS - 1, Math.floor(depth * LAYERS))]!.stars.push(star)
    }
    this.plot()
    this.buildBand()
    this.frames = []
    if (this.opt.grain > 0) {
      // Half resolution on HiDPI keeps six frames small and is still finer than one CSS pixel.
      const half = this.d >= 1.5
      const gw = half ? Math.ceil(c.width / 2) : c.width
      const gh = half ? Math.ceil(c.height / 2) : c.height
      for (let f = 0; f < 6; f++) {
        const frame = offscreen(gw, gh)
        const g = frame.getContext('2d') as CanvasRenderingContext2D
        const image = g.createImageData(gw, gh)
        const q = image.data
        for (let i = 0; i < q.length; i += 4) {
          const r = Math.random()
          q[i] = 246
          q[i + 1] = 238
          q[i + 2] = 226
          q[i + 3] = (r > 0.9975 ? 70 + Math.random() * 110 : Math.random() * Math.random() * 30) * this.opt.grain
        }
        g.putImageData(image, 0, 0)
        this.frames.push(frame)
      }
    }
    this.wake()
  }

  /** Plots the steady stars into their layers for the zoom the view is at; pans and drift then only move the layers. */
  private plot(): void {
    this.plotted = this.vz
    for (const layer of this.layers) {
      const g = layer.image.getContext('2d') as CanvasRenderingContext2D
      g.clearRect(0, 0, layer.image.width, layer.image.height)
      this.plotLayer(g, layer, this.vz, 0, 0)
    }
  }

  /** A layer's stars, spread from the middle as the view zooms in (nearer layers more), shifted by whole device pixels. */
  private plotLayer(g: CanvasRenderingContext2D, layer: Layer, zoom: number, dx: number, dy: number): void {
    const { W, H, d } = this
    const { width, height } = this.canvas
    const zf = 1 + (zoom - 1) * 0.12 * layer.z
    g.fillStyle = STAR
    for (const s of layer.stars) {
      const X = (Math.round(wrap(W / 2 + (s.x - W / 2) * zf, W) * d) + dx) % width
      const Y = (Math.round(wrap(H / 2 + (s.y - H / 2) * zf, H) * d) + dy) % height
      this.dot(g, X, Y, 0.1 + 0.9 * s.b, s.b > 0.8)
    }
    g.globalAlpha = 1
  }

  /** Draws a canvas-sized bitmap shifted by whole device pixels, wrapping what leaves one edge in at the other. */
  private tile(image: Bitmap, dx: number, dy: number): void {
    const { width, height } = this.canvas
    for (const x of dx ? [dx, dx - width] : [0]) for (const y of dy ? [dy, dy - height] : [0]) this.ctx.drawImage(image, x, y)
  }

  private buildBand(): void {
    this.back = null
    if (!this.opt.band) return
    const { W, H } = this
    const back = offscreen(this.canvas.width, this.canvas.height)
    const b = back.getContext('2d') as CanvasRenderingContext2D
    const wisps = [
      {
        hue: [58, 190, 222],
        points: [
          [-0.1, 0.92, 0.18, 0.8, -0.34, 0.07],
          [0.02, 0.77, 0.15, 1.3, -0.5, 0.09],
          [0.14, 0.66, 0.12, 1.8, -0.33, 0.065],
          [0.26, 0.65, 0.1, 1.2, 0.25, 0.035],
        ],
      },
      {
        hue: [98, 120, 255],
        points: [
          [0.72, 0.91, 0.1, 1.8, -0.5, 0.045],
          [0.84, 0.82, 0.13, 1.15, 0.38, 0.07],
          [0.98, 0.83, 0.16, 1.5, 0.1, 0.05],
        ],
      },
      {
        hue: [152, 102, 255],
        points: [
          [1.03, 0.13, 0.17, 1.4, -0.24, 0.07],
          [0.91, 0.19, 0.13, 1.8, -0.65, 0.05],
          [0.8, 0.29, 0.09, 1.1, 0.17, 0.024],
        ],
      },
    ] as const
    const small = offscreen(Math.ceil(back.width / 3), Math.ceil(back.height / 3))
    const g = small.getContext('2d') as CanvasRenderingContext2D
    const glow = (x: number, y: number, r: number, stretch: number, turn: number, color: readonly number[], alpha: number) => {
      const [red, green, blue] = color
      g.save()
      g.translate(x, y)
      g.rotate(turn)
      g.scale(stretch, 1)
      const fill = g.createRadialGradient(0, 0, 0, 0, 0, r)
      fill.addColorStop(0, `rgba(${red},${green},${blue},${alpha})`)
      fill.addColorStop(0.27, `rgba(${red},${green},${blue},${alpha * 0.52})`)
      fill.addColorStop(0.72, `rgba(${red},${green},${blue},${alpha * 0.12})`)
      fill.addColorStop(1, `rgba(${red},${green},${blue},0)`)
      g.fillStyle = fill
      g.fillRect(-r, -r, r * 2, r * 2)
      g.restore()
    }
    for (const wisp of wisps) {
      for (const [x, y, radius, stretch, turn, alpha] of wisp.points)
        glow(x * small.width, y * small.height, radius * Math.min(small.width, small.height), stretch, turn, wisp.hue, alpha)
    }
    // Fine interruptions make the three large passages feel like gas, not soft-focus circles.
    for (let i = 0; i < Math.ceil((W * H) / 78_000); i++) {
      const wisp = wisps[Math.floor(Math.random() * wisps.length)]!
      const point = wisp.points[Math.floor(Math.random() * wisp.points.length)]!
      const x = (point[0] + (Math.random() - 0.5) * point[2] * 0.72) * small.width
      const y = (point[1] + (Math.random() - 0.5) * point[2] * 0.42) * small.height
      const r = (0.016 + Math.random() * 0.045) * Math.min(small.width, small.height)
      glow(x, y, r, 1 + Math.random() * 2.2, (Math.random() - 0.5) * 1.8, wisp.hue, 0.014 + Math.random() * 0.022)
    }
    b.drawImage(small, 0, 0, back.width, back.height)
    // Distant star clusters follow the clouds, while the ordinary layered stars provide the moving foreground.
    b.fillStyle = 'rgb(224,239,255)'
    const normal = (): number => Math.random() + Math.random() + Math.random() + Math.random() - 2
    const count = Math.min(950, Math.round((W * H) / 1150))
    for (let i = 0; i < count; i++) {
      const wisp = wisps[Math.floor(Math.random() * wisps.length)]!
      const point = wisp.points[Math.floor(Math.random() * wisp.points.length)]!
      const x = (point[0] + normal() * point[2] * 0.18) * W
      const y = (point[1] + normal() * point[2] * 0.13) * H
      if (x < 0 || x >= W || y < 0 || y >= H) continue
      const bright = Math.pow(Math.random(), 4.8)
      this.dot(b, Math.round(x * this.d), Math.round(y * this.d), 0.025 + bright * 0.48, bright > 0.95)
    }
    b.globalAlpha = 1
    this.back = back
  }

  /** A star or a speck at a device pixel. */
  private dot(ctx: CanvasRenderingContext2D, X: number, Y: number, a: number, big: boolean): void {
    if (big) {
      ctx.globalAlpha = a * 0.14
      ctx.fillRect(X - 1, Y - 1, this.px + 3, this.px + 3)
      ctx.globalAlpha = a
      ctx.fillRect(X, Y, this.px + 1, this.px + 1)
    } else {
      ctx.globalAlpha = a
      ctx.fillRect(X, Y, this.px, this.px)
    }
  }

  private readonly frame = (now: number): void => {
    this.raf = 0
    // A hidden canvas asks for no frames; the observer wakes it when it shows again.
    if (!this.seen) return
    if (Math.min(2, window.devicePixelRatio || 1) !== this.d) this.build()
    // Still, the stars keep with the view at once instead of easing after it.
    const ease = this.opt.still ? 1 : 0.2
    if (Math.abs(this.gx - this.vx) + Math.abs(this.gy - this.vy) > 0.05 || Math.abs(this.gz - this.vz) > ZOOM_SLACK) {
      this.vx += (this.gx - this.vx) * ease
      this.vy += (this.gy - this.vy) * ease
      this.vz += (this.gz - this.vz) * ease
      this.moved = true
    }
    const ctx = this.ctx
    const c = this.canvas
    const busy = this.specks.length > 0 || this.moved
    if (!this.stars.length && !this.frames.length && !this.specks.length && !this.back) {
      if (!this.clean) {
        ctx.setTransform(1, 0, 0, 1, 0, 0)
        ctx.clearRect(0, 0, c.width, c.height)
        this.clean = true
      }
      this.last = now
      return
    }
    // Still, nothing changes until the view does, which wakes the field again.
    if (this.opt.still && !busy) return
    this.wake()
    if (now - this.last < 1000 / (busy ? 60 : this.opt.fps)) return
    this.last = now
    this.clean = false
    this.moved = false
    const started = performance.now()
    // The first frame's timestamp can precede the constructor's clock reading.
    const t = this.opt.still ? 0 : Math.max(0, now - this.t0) / 1000
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.globalAlpha = 1
    ctx.clearRect(0, 0, c.width, c.height)
    ctx.imageSmoothingEnabled = false
    if (this.frames.length) {
      const phase = t * 3
      const i = Math.floor(phase) % 6
      const f = phase - Math.floor(phase)
      ctx.globalAlpha = 1 - f
      ctx.drawImage(this.frames[i]!, 0, 0, c.width, c.height)
      ctx.globalAlpha = f
      ctx.drawImage(this.frames[(i + 1) % 6]!, 0, 0, c.width, c.height)
      ctx.globalAlpha = 1
    }
    if (this.back) ctx.drawImage(this.back, 0, 0)
    const { W, H, d } = this
    const pan = this.vx * this.opt.parallax + t * this.opt.drift
    const rise = this.vy * this.opt.parallax
    // While the zoom eases, the layers' stars are drawn where their layers would put them, so nothing jumps when the
    // zoom settles and the layers are plotted for it.
    const zooming = Math.abs(this.gz - this.vz) > ZOOM_SLACK
    if (!zooming && Math.abs(this.vz - this.plotted) > ZOOM_SLACK) this.plot()
    for (const layer of this.layers) {
      // Whole device pixels: a bitmap drawn between pixels would blur its stars.
      const dx = Math.round(wrap(pan * layer.z, W) * d) % c.width
      const dy = Math.round(wrap(rise * layer.z, H) * d) % c.height
      if (zooming) this.plotLayer(ctx, layer, this.vz, dx, dy)
      else this.tile(layer.image, dx, dy)
    }
    ctx.fillStyle = STAR
    for (const s of this.twinkling) {
      const zf = 1 + (this.vz - 1) * 0.12 * s.z
      const x = wrap(W / 2 + (s.x - W / 2) * zf + pan * s.z, W)
      const y = wrap(H / 2 + (s.y - H / 2) * zf + rise * s.z, H)
      const flicker = 1 + s.amp * (0.6 * Math.sin(t * s.f1 + s.p1) + 0.4 * Math.sin(t * s.f2 + s.p2))
      this.dot(ctx, Math.round(x * d), Math.round(y * d), Math.max(0, Math.min(1, (0.1 + 0.9 * s.b) * flicker)), s.b > 0.8)
    }
    if (this.specks.length) {
      this.specks = this.specks.filter((p) => now - p.t0 < p.dur)
      for (const p of this.specks) {
        const el = now - p.t0
        if (el < 0) continue
        const k = el / p.dur
        const env = k < p.fi ? k / p.fi : 1 - (k - p.fi) / (1 - p.fi)
        let x: number
        let y: number
        if (p.fn) ({ x, y } = p.fn(k))
        else {
          const e = 1 - Math.pow(1 - k, 3)
          x = p.x0 + (p.x1 - p.x0) * e
          y = p.y0 + (p.y1 - p.y0) * e
        }
        this.dot(ctx, Math.round(x * d), Math.round(y * d), p.a * env * (0.86 + 0.14 * Math.sin(el * 0.018 + p.ph)), p.big)
      }
    }
    ctx.globalAlpha = 1
    this.cost = this.cost * 0.9 + (performance.now() - started) * 0.1
  }
}
