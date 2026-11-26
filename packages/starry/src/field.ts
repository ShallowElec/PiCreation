/**
 * The Starry field: single-pixel stars, a living film grain and 1px specks, drawn on one canvas.
 * Nothing glows. Stars follow a power law (most are barely there), flicker irregularly, and
 * shift with depth when the view pans or zooms. Specks gather into a surface before it appears
 * and drift out of it when it leaves.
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
   * A faint milky way across the field. It sits at infinity: it does not follow pans or drift,
   * which is what makes the stars in front of it read as depth.
   */
  band?: boolean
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

const reducedMotion = (): boolean => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches

function offscreen(w: number, h: number): OffscreenCanvas | HTMLCanvasElement {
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
  private readonly reduce = reducedMotion()
  private W = 1
  private H = 1
  private d = 1
  private px = 1
  private stars: Star[] = []
  private bandStars: Star[] = []
  private dust: OffscreenCanvas | HTMLCanvasElement | null = null
  private frames: Array<OffscreenCanvas | HTMLCanvasElement> = []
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
    this.opt = { density: 1, grain: 0.6, drift: 0.9, parallax: 0, fps: 30, band: false, ...options }
    this.ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.build())
    this.io =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver((entries) => {
            this.seen = entries.some((entry) => entry.isIntersecting)
          })
    if (!this.ctx) return
    this.build()
    this.ro?.observe(canvas)
    this.io?.observe(canvas)
    this.raf = requestAnimationFrame(this.frame)
  }

  /** Where the view is: the pan in px and the zoom. Stars ease toward it. */
  view(x: number, y: number, z = 1): void {
    this.gx = x
    this.gy = y
    this.gz = z
  }

  set(options: FieldOptions): void {
    const rebuild = (['density', 'grain', 'band'] as const).some((key) => options[key] !== undefined && options[key] !== this.opt[key])
    Object.assign(this.opt, options)
    if (rebuild) this.build()
    this.moved = true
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
    this.raf = requestAnimationFrame(this.frame)
  }

  destroy(): void {
    cancelAnimationFrame(this.raf)
    this.ro?.disconnect()
    this.io?.disconnect()
  }

  private add(list: Speck[]): void {
    if (this.reduce || !this.ctx) return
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
    const n = Math.min(2400, Math.round(((this.W * this.H) / 1300) * this.opt.density))
    this.stars = []
    for (let i = 0; i < n; i++) {
      this.stars.push({
        x: Math.random() * this.W,
        y: Math.random() * this.H,
        b: Math.pow(Math.random(), 3.2),
        z: 0.25 + Math.random() * 0.75,
        f1: 0.3 + Math.random() * 1.1,
        f2: 1.3 + Math.random() * 2.2,
        p1: Math.random() * 6.283,
        p2: Math.random() * 6.283,
        amp: Math.random() < 0.22 ? 0.38 : 0.07,
      })
    }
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
  }

  private buildBand(): void {
    this.bandStars = []
    this.dust = null
    if (!this.opt.band) return
    const { W, H } = this
    // A diagonal from lower left to upper right; stars and dust thin out away from its spine.
    const ax = -0.1 * W
    const ay = 0.92 * H
    const bx = 1.1 * W
    const by = 0.05 * H
    const length = Math.hypot(bx - ax, by - ay)
    const nx = -(by - ay) / length
    const ny = (bx - ax) / length
    const gauss = (): number => (Math.random() + Math.random() + Math.random() + Math.random() - 2) / 2
    // Patchy along its length, as the real one is: bright clouds, thin stretches.
    const p1 = Math.random() * 6.283
    const p2 = Math.random() * 6.283
    const patch = (t: number): number => Math.max(0, 0.55 + 0.45 * Math.sin(t * 11 + p1) * Math.sin(t * 4.3 + p2))
    const spine = (spread: number): { x: number; y: number; t: number } => {
      const t = Math.random()
      const o = gauss() * spread
      return { x: ax + (bx - ax) * t + nx * o, y: ay + (by - ay) * t + ny * o, t }
    }
    const side = Math.min(W, H)
    const count = Math.min(6000, Math.round((W * H) / 300))
    for (let i = 0; i < count; i++) {
      const p = spine(side * 0.085)
      if (Math.random() > 0.25 + 0.75 * patch(p.t)) continue
      this.bandStars.push({
        x: p.x,
        y: p.y,
        b: Math.pow(Math.random(), 3.4) * 0.85,
        z: 0,
        f1: 0.3 + Math.random(),
        f2: 1.3 + Math.random() * 2,
        p1: Math.random() * 6.283,
        p2: Math.random() * 6.283,
        amp: 0.07,
      })
    }
    const dw = Math.ceil(W / 3)
    const dh = Math.ceil(H / 3)
    const dust = offscreen(dw, dh)
    const g = dust.getContext('2d') as CanvasRenderingContext2D
    g.filter = 'blur(7px)'
    const blobs = Math.round((W * H) / 4200)
    for (let i = 0; i < blobs; i++) {
      const p = spine(side * 0.055)
      const x = p.x / 3
      const y = p.y / 3
      const r = 4 + Math.random() * 14
      const alpha = (0.018 + Math.random() * 0.03) * patch(p.t)
      const gr = g.createRadialGradient(x, y, 0, x, y, r)
      gr.addColorStop(0, `rgba(246,236,220,${alpha})`)
      gr.addColorStop(1, 'rgba(246,236,220,0)')
      g.fillStyle = gr
      g.fillRect(x - r, y - r, 2 * r, 2 * r)
    }
    // Dark lanes of dust split the haze a little off its spine.
    g.globalCompositeOperation = 'destination-out'
    for (let i = 0; i < blobs / 3; i++) {
      const t = Math.random()
      const o = side * (0.012 + gauss() * 0.012)
      const x = (ax + (bx - ax) * t + nx * o) / 3
      const y = (ay + (by - ay) * t + ny * o) / 3
      const r = 3 + Math.random() * 7
      const gr = g.createRadialGradient(x, y, 0, x, y, r)
      gr.addColorStop(0, 'rgba(0,0,0,0.5)')
      gr.addColorStop(1, 'rgba(0,0,0,0)')
      g.fillStyle = gr
      g.fillRect(x - r, y - r, 2 * r, 2 * r)
    }
    this.dust = dust
  }

  private dot(x: number, y: number, a: number, big: boolean): void {
    const ctx = this.ctx
    const X = Math.round(x * this.d)
    const Y = Math.round(y * this.d)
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
    this.raf = requestAnimationFrame(this.frame)
    if (!this.seen) return
    if (Math.abs(this.gx - this.vx) + Math.abs(this.gy - this.vy) > 0.05 || Math.abs(this.gz - this.vz) > 0.0005) {
      this.vx += (this.gx - this.vx) * 0.2
      this.vy += (this.gy - this.vy) * 0.2
      this.vz += (this.gz - this.vz) * 0.2
      this.moved = true
    }
    const ctx = this.ctx
    const c = this.canvas
    const busy = this.specks.length > 0 || this.moved
    if (!this.stars.length && !this.frames.length && !this.specks.length && !this.dust) {
      if (!this.clean) {
        ctx.setTransform(1, 0, 0, 1, 0, 0)
        ctx.clearRect(0, 0, c.width, c.height)
        this.clean = true
      }
      this.last = now
      return
    }
    if (now - this.last < 1000 / (busy ? 60 : this.reduce ? 0.5 : this.opt.fps)) return
    this.last = now
    this.clean = false
    this.moved = false
    const started = performance.now()
    // The first frame's timestamp can precede the constructor's clock reading.
    const t = this.reduce ? 0 : Math.max(0, now - this.t0) / 1000
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.globalAlpha = 1
    ctx.clearRect(0, 0, c.width, c.height)
    if (this.frames.length) {
      const phase = t * 3
      const i = Math.floor(phase) % 6
      const f = phase - Math.floor(phase)
      ctx.imageSmoothingEnabled = false
      ctx.globalAlpha = 1 - f
      ctx.drawImage(this.frames[i]!, 0, 0, c.width, c.height)
      ctx.globalAlpha = f
      ctx.drawImage(this.frames[(i + 1) % 6]!, 0, 0, c.width, c.height)
    }
    const { W, H } = this
    if (this.dust) {
      ctx.imageSmoothingEnabled = true
      ctx.globalAlpha = 1
      ctx.drawImage(this.dust, 0, 0, c.width, c.height)
    }
    ctx.fillStyle = STAR
    for (const s of this.bandStars) {
      const flicker = 1 + s.amp * (0.6 * Math.sin(t * s.f1 + s.p1) + 0.4 * Math.sin(t * s.f2 + s.p2))
      this.dot(s.x, s.y, Math.max(0, Math.min(1, (0.06 + 0.8 * s.b) * flicker)), false)
    }
    for (const s of this.stars) {
      const zf = 1 + (this.vz - 1) * 0.12 * s.z
      const x = wrap(W / 2 + (s.x - W / 2) * zf + this.vx * s.z * this.opt.parallax + t * this.opt.drift * s.z, W)
      const y = wrap(H / 2 + (s.y - H / 2) * zf + this.vy * s.z * this.opt.parallax, H)
      const flicker = 1 + s.amp * (0.6 * Math.sin(t * s.f1 + s.p1) + 0.4 * Math.sin(t * s.f2 + s.p2))
      this.dot(x, y, Math.max(0, Math.min(1, (0.1 + 0.9 * s.b) * flicker)), s.b > 0.8)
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
        this.dot(x, y, p.a * env * (0.86 + 0.14 * Math.sin(el * 0.018 + p.ph)), p.big)
      }
    }
    ctx.globalAlpha = 1
    this.cost = this.cost * 0.9 + (performance.now() - started) * 0.1
  }
}
