/** Still frames for an agent, never added to the project's assets. */
import type { OverlayOptions } from 'sharp'
import { loadSharp } from '../loadSharp'
import { downscale, type AgentPicture } from '../tools/picture'
import { renderStills, type RenderFilm } from './render'

export const PER_SHEET = 12

/** Puts the time below each picture, so it never covers a subtitle or the corner mark. */
export async function preview(options: RenderFilm, frames: number[]): Promise<AgentPicture> {
  const paths = await renderStills(options, frames)
  if (paths.length === 1) return downscale(paths[0]!)
  const { width, height, fps } = options.cut
  const columns = Math.min(paths.length, Math.ceil(Math.sqrt((paths.length * height) / width)))
  const rows = Math.ceil(paths.length / columns)
  const scale = Math.min(1568 / (columns * width), (1568 / rows - 28) / height)
  const w = Math.max(120, Math.floor(width * scale))
  const h = Math.max(1, Math.floor(height * scale))
  const sharp = await loadSharp()
  const layers: OverlayOptions[] = []
  const stamps: string[] = []
  for (const [i, path] of paths.entries()) {
    const left = (i % columns) * w
    const top = Math.floor(i / columns) * (h + 28)
    const input = await sharp(path).resize(w, h, { fit: 'contain' }).png().toBuffer()
    layers.push({ input, left, top })
    stamps.push(`<text x="${left + 6}" y="${top + h + 20}">${(frames[i]! / fps).toFixed(3)}s</text>`)
  }
  const size = { width: w * columns, height: (h + 28) * rows }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}"><g fill="white" font-family="monospace" font-size="16">${stamps.join('')}</g></svg>`
  const bytes = await sharp({ create: { ...size, channels: 3, background: '#15171a' } })
    .composite([...layers, { input: Buffer.from(svg) }])
    .webp({ quality: 80 })
    .toBuffer()
  return { mime: 'image/webp', data: bytes.toString('base64') }
}
