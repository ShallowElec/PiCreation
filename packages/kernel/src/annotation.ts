import { join } from 'node:path'
import type { GenerateRequest, Made, StudioSpec } from '@picreation/plugin-api'
import { loadSharp } from './loadSharp'
import { pictureSize } from './codec'

type Annotation = Extract<StudioSpec, { kind: 'annotate' }>
type Size = Pick<GenerateRequest, 'width' | 'height'>

/** Only schema-checked numbers and hex colours go into SVG. Labels and instructions are never markup. */
function paint({ marks }: Annotation, { width, height }: Size, mask = false) {
  const shapes = marks.map(({ shape, points, diameter, color }) => {
    const xy = points.map((p) => ({ x: p.x * width, y: p.y * height }))
    const a = xy[0]!,
      b = xy[1]!
    const stroke = Math.min(width, height) * diameter
    const ink = mask ? '#ffffff' : color
    if (shape === 'circle')
      return `<ellipse cx="${(a.x + b.x) / 2}" cy="${(a.y + b.y) / 2}" rx="${Math.abs(a.x - b.x) / 2}" ry="${Math.abs(a.y - b.y) / 2}" fill="${mask ? ink : 'none'}" stroke="${ink}" stroke-width="${stroke}"/>`
    if (xy.length === 1) return `<circle cx="${a.x}" cy="${a.y}" r="${stroke / 2}" fill="${ink}" opacity="${mask ? 1 : 0.6}"/>`
    if (shape === 'arrow') {
      const angle = Math.atan2(b.y - a.y, b.x - a.x)
      const length = Math.min(0.45 * Math.hypot(b.x - a.x, b.y - a.y), Math.max(10, 4 * stroke))
      for (const offset of [-Math.PI / 6, Math.PI / 6])
        xy.push({ x: b.x - length * Math.cos(angle + offset), y: b.y - length * Math.sin(angle + offset) }, b)
    }
    return `<polyline points="${xy.map((p) => `${p.x},${p.y}`).join(' ')}" fill="none" stroke="${ink}" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round" opacity="${shape === 'brush' && !mask ? 0.6 : 1}"/>`
  })
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${shapes.join('')}</svg>`)
}

/** Replace only the submission copy. Strict mode restores untouched RGBA bytes in the original coordinate system. */
export async function annotate(request: GenerateRequest, spec: Annotation) {
  const sharp = await loadSharp()
  const source = request.media![0]!
  const size = await pictureSize(source)
  const guide = join(request.dir, 'guide.png')
  const image = sharp(source).autoOrient().resize(request.width, request.height, { fit: 'fill' })
  await image
    .composite([{ input: paint(spec, request) }])
    .png()
    .toFile(guide)
  request.media![0] = guide
  if (spec.mode === 'guide') return
  return async (made: Made) => {
    const { width, height } = size
    const mask = await sharp(paint(spec, size, true))
      .extractChannel('alpha')
      .raw()
      .toBuffer()
    const original = await sharp(source).autoOrient().toColourspace('srgb').ensureAlpha().raw().toBuffer()
    for (const [i, output] of made.outputs.entries()) {
      if (output.kind !== 'image') throw new Error('严格批注需要图片结果')
      const result = await sharp(output.file)
        .autoOrient()
        .resize(width, height, { fit: 'fill' })
        .toColourspace('srgb')
        .ensureAlpha()
        .raw()
        .toBuffer()
      for (let p = 0; p < mask.length; p++) {
        if (mask[p]! < 128) result.writeUInt32LE(original.readUInt32LE(p * 4), p * 4)
      }
      const file = join(request.dir, `strict-${i}.png`)
      await sharp(result, { raw: { width, height, channels: 4 } })
        .png()
        .toFile(file)
      made.outputs[i] = { kind: 'image', file, mime: 'image/png', width, height }
    }
  }
}
