type Pixels = Pick<ImageData, 'width' | 'height' | 'data'>

export interface Conversion {
  kind: 'lineart' | 'scribble' | 'canny' | 'depth'
  threshold: number
  whiteInk: boolean
}

/** The original paper shows through translucent ink. In particular, transparent black isn't a black background. */
function luminance(data: Pixels['data'], i: number, paper: number): number {
  const gray = (54 * data[i]! + 183 * data[i + 1]! + 19 * data[i + 2]!) >> 8
  return paper + ((gray - paper) * data[i + 3]!) / 255
}

/** Canny: a separable 3 × 3 Gaussian, Sobel gradients, non-maximum suppression and eight-way hysteresis. */
function edges({ data, width: w, height: h }: Pixels, high: number) {
  const n = w * h
  const gray = new Uint8Array(n)
  for (let i = 0; i < n; i++) gray[i] = luminance(data, 4 * i, 255)
  // Reuse the consumed RGBA buffer for each pass rather than keeping several full-size copies of a 4K photo.
  for (let i = 0; i < n; i++) {
    const x = i % w
    data[i] = (gray[x ? i - 1 : i]! + 2 * gray[i]! + gray[x === w - 1 ? i : i + 1]!) / 4
  }
  for (let i = 0; i < n; i++) gray[i] = (data[i < w ? i : i - w]! + 2 * data[i]! + data[i + w < n ? i + w : i]!) / 4

  const magnitude = new Uint16Array(n)
  const step = [1, w, w + 1, w - 1]
  const tan = Math.SQRT2 - 1
  for (let y = 1; y < h - 1; y++) {
    for (let i = y * w + 1; i < (y + 1) * w - 1; i++) {
      const a = gray[i + w + 1]! - gray[i - w - 1]!
      const b = gray[i - w + 1]! - gray[i + w - 1]!
      const dx = a + b + 2 * (gray[i + 1]! - gray[i - 1]!)
      const dy = a - b + 2 * (gray[i + w]! - gray[i - w]!)
      const x = Math.abs(dx)
      const v = Math.abs(dy)
      magnitude[i] = x + v
      data[i] = v <= x * tan ? 0 : x <= v * tan ? 1 : dx * dy > 0 ? 2 : 3
    }
  }
  gray.fill(0)
  for (let i = w + 1; i < n - w - 1; i++) {
    const m = magnitude[i]!
    if (m < high * 0.4) continue
    const d = step[data[i]!]!
    // Break a tie on just one side: an ideal step has two equal maxima but should leave a single line.
    if (m > magnitude[i - d]! && m >= magnitude[i + d]!) gray[i] = m >= high ? 255 : 1
  }
  const queue = new Uint32Array(data.buffer, data.byteOffset, n)
  let end = 0
  for (let i = 0; i < n; i++) if (gray[i] === 255) queue[end++] = i
  const around = [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1]
  for (let k = 0; k < end; k++) {
    for (const offset of around) {
      const j = queue[k]! + offset
      if (gray[j] !== 1) continue
      gray[j] = 255
      queue[end++] = j
    }
  }
  return gray
}

/** Replaces the photo in place with an opaque control map. False means no lines survived the threshold. */
export function controlMap(pixels: Pixels, { kind, threshold, whiteInk }: Conversion): boolean {
  const { data } = pixels
  const outline = kind === 'canny' ? edges(pixels, threshold) : undefined
  let marked = false
  for (let i = 0; i < data.length; i += 4) {
    let value: number
    if (kind === 'depth') value = luminance(data, i, 0)
    else {
      const ink = outline ? outline[i / 4] === 255 : (whiteInk ? 255 - luminance(data, i, 0) : luminance(data, i, 255)) < threshold
      marked ||= ink
      value = ink === (kind === 'lineart') ? 0 : 255
    }
    data[i] = data[i + 1] = data[i + 2] = value
    data[i + 3] = 255
  }
  return marked || kind === 'depth'
}

/** Use the same paper margins for the editable base and for the flattened result. */
export function drawPaper(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, white: boolean, pixels?: ImageData) {
  const { width, height } = ctx.canvas
  ctx.fillStyle = white ? '#fff' : '#000'
  ctx.fillRect(0, 0, width, height)
  if (pixels) ctx.putImageData(pixels, Math.floor((width - pixels.width) / 2), Math.floor((height - pixels.height) / 2))
}

/** Only processed lines go here, never the local photo, tracing sheet or hand-drawn strokes. */
export function basePng(width: number, height: number, white: boolean, pixels: ImageData): Promise<Blob> {
  const paper = new OffscreenCanvas(width, height)
  const ctx = paper.getContext('2d')
  if (!ctx) throw new Error('无法保存线稿，请减小输出尺寸')
  drawPaper(ctx, white, pixels)
  return paper.convertToBlob({ type: 'image/png' })
}
