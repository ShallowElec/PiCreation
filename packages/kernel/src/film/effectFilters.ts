import { blendSchema, effectSchema, maskAt, type Blend, type Effect, type Mask } from '../shared/effects'
import { luma } from '../shared/grade'
import { lookLevels, lookTable, toneTable } from '../shared/looks'

type Size = { width: number; height: number; fps: number }
const channels = ['r', 'g', 'b'] as const
const scale = 'scale=iw:ih:flags=bicubic+accurate_rnd+full_chroma_int'
const rgb = `${scale}:in_color_matrix=bt709:in_range=tv:out_range=full,format=gbrap`
const yuv = `${scale}:out_color_matrix=bt709:in_range=full:out_range=tv,format=yuva420p,setparams=range=tv:colorspace=bt709`

/** Even-odd crossings handle concave outlines and either winding. Each edge owns just its lower endpoint. */
function inside(mask: Mask) {
  const box = 'between(ld(0),0,1)*between(ld(1),0,1)'
  if (mask.shape === 'rectangle') return box
  if (mask.shape === 'ellipse') return 'lte((ld(0)-0.5)^2+(ld(1)-0.5)^2,0.25)'
  const points = mask.points!
  const edges: string[] = []
  for (let i = 0; i < points.length; i++) {
    let a = points[i]!,
      b = points[(i + 1) % points.length]!
    if (a.y === b.y) continue
    if (a.y > b.y) [a, b] = [b, a]
    const x = `lerp(${a.x},${b.x},(ld(1)-${a.y})/${b.y - a.y})`
    edges.push(`gte(ld(1),${a.y})*lt(ld(1),${b.y})*lt(ld(0),${x})`)
  }
  return `if(${box},mod(${edges.join('+') || 0},2),0)`
}

function matte(mask: Mask, { width, height }: Size, from: number) {
  const { x, y, keys } = maskAt(mask, from)
  const path = [{ frame: from, x, y }, ...(keys?.filter((key) => key.frame > from) ?? [])]
  // A balanced tree fits the expression depth limit even at the maximum key count.
  const center = (axis: 'x' | 'y', start = 0, end = path.length - 1): string => {
    const a = path[start]!,
      b = path[end]!
    if (start + 1 === end) return `lerp(${a[axis]},${b[axis]},min(1,(N-${a.frame - from})/${b.frame - a.frame}))`
    const mid = (start + end) >> 1
    return `if(lt(N,${path[mid]!.frame - from}),${center(axis, start, mid)},${center(axis, mid, end)})`
  }
  const moving = path.length > 1
  // Evaluate the move once per scanline; the pixel centres are then in local box coordinates.
  const move = moving ? `if(eq(X,0),st(2,${center('x')})+st(3,${center('y')}),0);` : ''
  const u = `st(0,((X+0.5)/W-${moving ? 'ld(2)' : x})/${mask.width}+0.5)`
  const v = `st(1,((Y+0.5)/H-${moving ? 'ld(3)' : y})/${mask.height}+0.5)`
  const value = mask.invert ? `1-(${inside(mask)})` : inside(mask)
  // Framesync holds the single matte of a stationary mask, never the first frame of the source.
  const shape = `${moving ? '' : 'trim=end_frame=1,'}alphaextract,geq=lum='${move}${u};${v};255*(${value})':i=nearest`
  const sigma = Math.min(width * mask.width, height * mask.height) * (mask.feather ?? 0)
  if (!sigma) return shape
  // gblur caps sigma at 1024. Scale the matte, not the picture, for a wider feather.
  const factor = Math.ceil(sigma / 1024)
  const blur = `gblur=sigma=${sigma / factor}:steps=3`
  return factor === 1
    ? `${shape},${blur}`
    : `${shape},scale=ceil(iw/${factor}):ceil(ih/${factor}):flags=area,${blur},scale=${width}:${height}:flags=bilinear`
}

function curve(values: number[]) {
  let result = String(values[255])
  for (let i = lookLevels.length - 1; i > 0; i--) {
    const a = lookLevels[i - 1]!,
      b = lookLevels[i]!
    const value = `${values[a]}+(val-${a})*${values[b]! - values[a]!}/${b - a}`
    result = `if(lt(val,${b}),${value},${result})`
  }
  return `round(${result})`
}

function colourFilter(effect: Exclude<Effect, { type: 'key' | 'mask' }>, side: number, from: number) {
  switch (effect.type) {
    case 'flipX':
      return 'hflip'
    case 'flipY':
      return 'vflip'
    case 'blur':
      return `gblur=sigma=${side * 0.02 * effect.amount}:steps=3:planes=7`
    case 'mosaic': {
      const block = 1 + Math.round(side * 0.05 * effect.amount)
      return `pixelize=w=${block}:h=${block}:planes=7`
    }
    case 'sharpen': {
      // Unsharp with a 3x3 Gaussian, on the three RGB planes only (unsharp itself requires a YUV conversion).
      const n = Math.round(2000 * effect.amount)
      const row = `${-n} ${-2 * n} ${-n}`
      const kernel = `${row} ${-2 * n} ${16000 + 12 * n} ${-2 * n} ${row}`
      return `convolution=${[0, 1, 2].map((i) => `${i}m='${kernel}':${i}rdiv=0.0000625`).join(':')}`
    }
    case 'vignette':
    case 'grain': {
      // Seed noise by clip-local frame, not by the order in which export parts run.
      const grain = effect.type === 'grain'
      const seed = grain ? `st(0,sin((X+1)*12.9898+(Y+1)*78.233+(N+${from})*37.719)*43758.5453);` : ''
      const change = grain
        ? `+(ld(0)-floor(ld(0))-0.5)*${80 * effect.amount}`
        : `*(1-${1.6 * effect.amount}*(((X+0.5)/W-0.5)^2+((Y+0.5)/H-0.5)^2))`
      const planes = channels.map((c) => `${c}='${seed}clip(round(${c}(X,Y)${change}),0,255)'`)
      return `geq=${planes.join(':')}:a='alpha(X,Y)':i=nearest`
    }
    case 'tones': {
      const mapping = curve(toneTable(effect.highlights, effect.shadows))
      return `lutrgb=${channels.map((c) => `${c}='${mapping}'`).join(':')}`
    }
    case 'lut': {
      const { amount, look } = effect
      const table = lookTable(look, amount)
      const filter = `lutrgb=${channels.map((c) => `${c}='${curve(table[c])}'`).join(':')}`
      if (look !== 'mono') return filter
      const mix = channels.flatMap((to) =>
        channels.map((source, i) => `${to}${source}=${luma[i]! * amount + (source === to ? 1 - amount : 0)}`),
      )
      return `colorchannelmixer=${mix.join(':')},${filter}`
    }
  }
}

/** The source is a fitted, graded, straight-alpha picture. Only generated labels and schema-checked parameters enter the graph. */
export function effectStack(graph: string[], input: string, effects: readonly Effect[], size: Size, from: number, prefix: string): string {
  let current = input
  let converted = false
  for (const [index, raw] of effects.entries()) {
    if (raw.disabled || ('amount' in raw && !raw.amount) || (raw.type === 'tones' && !raw.highlights && !raw.shadows)) continue
    const effect = effectSchema.parse(raw)
    const id = `${prefix}_${index}`
    const flip = effect.type === 'flipX' || effect.type === 'flipY'
    if (!converted && effect.type !== 'mask' && (effect.mask || !flip)) {
      graph.push(`[${current}]${rgb}[${id}rgb]`)
      current = `${id}rgb`
      converted = true
    }
    const region = effect.type !== 'mask' && effect.mask
    // A flip moves alpha with the colour. Weight both before mixing so hidden colours cannot tint the feather.
    const premultiply = flip && region && region.feather
    if (region) {
      graph.push(
        `[${current}]${premultiply ? 'premultiply=inplace=1,' : ''}split=3[${id}original][${id}in][${id}region]`,
        `[${id}region]${matte(region, size, from)},mergeplanes=format=gbrap[${id}weight]`,
      )
      current = `${id}in`
    }
    if (effect.type === 'mask' || effect.type === 'key') {
      // colorkey overwrites alpha. Multiply the new matte with the current alpha, including earlier cutouts.
      const mask =
        effect.type === 'mask'
          ? matte(effect.mask, size, from)
          : `format=rgba,colorkey=0x${effect.color.slice(1)}:${effect.similarity}:${effect.softness},alphaextract`
      graph.push(
        `[${current}]split=3[${id}colour][${id}source][${id}matte]`,
        `[${id}source]alphaextract[${id}alpha]`,
        `[${id}matte]${mask}[${id}mask]`,
        `[${id}alpha][${id}mask]blend=all_mode=multiply[${id}cut]`,
        `[${id}colour][${id}cut]alphamerge[${id}]`,
      )
    } else graph.push(`[${current}]${colourFilter(effect, Math.min(size.width, size.height), from)}[${id}]`)
    current = id
    if (region) {
      graph.push(`[${id}original][${id}][${id}weight]maskedmerge${premultiply ? ',unpremultiply=inplace=1' : ''}[${id}masked]`)
      current = `${id}masked`
    }
  }
  if (!converted) return current
  graph.push(`[${current}]${yuv}[${prefix}_out]`)
  return `${prefix}_out`
}

/** Keep the backing clock throughout. A missing secondary frame passes through with zero alpha. */
export function blendLayer(graph: string[], base: string, over: string, mode: Blend, prefix: string): string {
  const timing = 'eof_action=pass:repeatlast=0'
  const output = `${prefix}_out`
  if (mode === 'normal') graph.push(`[${base}][${over}]overlay=${timing}[${output}]`)
  else {
    const blend = blendSchema.parse(mode)
    graph.push(
      `[${base}]split[${prefix}_back][${prefix}_input]`,
      `[${prefix}_input]${rgb},lutrgb=a=0[${prefix}_base]`,
      `[${over}]${rgb}[${prefix}_over]`,
      `[${prefix}_base][${prefix}_over]blend=c0_mode=${blend}:c1_mode=${blend}:c2_mode=${blend}:c3_opacity=0:${timing},${yuv}[${prefix}_mixed]`,
      `[${prefix}_back][${prefix}_mixed]overlay=shortest=1[${output}]`,
    )
  }
  return output
}
