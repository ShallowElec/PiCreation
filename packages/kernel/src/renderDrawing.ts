import { loadSharp } from './loadSharp'
import { colors, limbs, poseRadius, type Drawing } from './shared/drawing'

/** Rasterize a validated drawing at the destination size. Only numbers and fixed colours enter the SVG. */
export async function renderDrawing(drawing: Drawing, width: number, height: number, base?: string): Promise<Uint8Array> {
  const white = drawing.kind === 'lineart'
  const paper = white ? '#fff' : '#000'
  let art = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">`
  const circle = (x: number, y: number, r: number, color: string) =>
    `<circle cx="${x * width}" cy="${y * height}" r="${r}" fill="${color}"/>`
  if (drawing.kind === 'pose') {
    const radius = poseRadius(width, height)
    for (const person of drawing.people) {
      for (const [i, [a, b]] of limbs.entries()) {
        const start = person[a]!,
          end = person[b]!
        const x = (width * (start.x + end.x)) / 2,
          y = (height * (start.y + end.y)) / 2
        const dx = width * (end.x - start.x),
          dy = height * (end.y - start.y)
        art += `<ellipse rx="${Math.hypot(dx, dy) / 2}" ry="${radius}" transform="translate(${x} ${y}) rotate(${(Math.atan2(dy, dx) * 180) / Math.PI})" fill="${colors[i]}" opacity="0.6"/>`
      }
      for (const [i, p] of person.entries()) art += circle(p.x, p.y, radius, colors[i]!)
    }
  } else {
    if (drawing.base && !base) throw new Error('找不到控制图底稿，请重新导入')
    for (const { points, diameter, erase } of drawing.strokes) {
      const color = erase === white ? '#fff' : '#000'
      const size = diameter * Math.min(width, height)
      const first = points[0]!
      if (points.length === 1) art += circle(first.x, first.y, size / 2, color)
      else {
        const coords = points.map((p) => `${p.x * width},${p.y * height}`).join(' ')
        art += `<polyline points="${coords}" fill="none" stroke="${color}" stroke-linecap="round" stroke-linejoin="round" stroke-width="${size}"/>`
      }
    }
  }
  const sharp = await loadSharp()
  const surface = base
    ? sharp(base).resize(width, height, { fit: 'fill' }).flatten({ background: paper })
    : sharp({ create: { width, height, channels: 3, background: paper } })
  return surface
    .composite([{ input: Buffer.from(`${art}</svg>`) }])
    .png()
    .toBuffer()
}
