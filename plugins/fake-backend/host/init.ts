/**
 * How the stand-in honours an input picture: it mixes the painted scene into the picture to redraw, by the request's
 * strength and, with a mask, only where the mask is white, so a redraw or an inpaint visibly changes what it should and
 * keeps the rest. Only PNG inputs are read, here and for a video's first and last frames; this stand-in has no decoder
 * for JPEG or WebP, and draws over those.
 */
import { readFile } from 'node:fs/promises'
import type { GenerateRequest } from '@picreation/plugin-api'
import { decodePng, isPng } from './png.ts'

/** A PNG's pixels sampled to `width` × `height`, nearest pixel; null for a file that is not a PNG. */
export async function readSized(path: string, width: number, height: number): Promise<Uint8Array | null> {
  const bytes = await readFile(path)
  if (!isPng(bytes)) return null
  const png = decodePng(bytes)
  const out = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    const sy = Math.min(png.height - 1, Math.floor((y * png.height) / height))
    for (let x = 0; x < width; x++) {
      const sx = Math.min(png.width - 1, Math.floor((x * png.width) / width))
      out.set(png.rgba.subarray((sy * png.width + sx) * 4, (sy * png.width + sx) * 4 + 4), (y * width + x) * 4)
    }
  }
  return out
}

/** `painted` (RGBA at the request's size) mixed into the request's init picture, when it has one the stand-in can read. */
export async function withInit(painted: Uint8Array, r: GenerateRequest): Promise<Uint8Array> {
  const init = r.init && (await readSized(r.init.path, r.width, r.height))
  if (!init || !r.init) return painted
  const mask = r.mask ? await readSized(r.mask, r.width, r.height) : null
  const out = new Uint8Array(painted.length)
  for (let i = 0; i < out.length; i++) {
    const m = mask ? (mask[i - (i % 4)] ?? 0) / 255 : 1
    const t = m * r.init.strength
    out[i] = Math.round((init[i] ?? 0) * (1 - t) + (painted[i] ?? 0) * t)
  }
  return out
}
