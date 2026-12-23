/**
 * The stand-in's engine tasks, so edit steps and their tests have an engine without a GPU. Each answers the same every
 * time: `remove-background` keeps an ellipse in the middle of the picture and makes the rest transparent, `segment`
 * selects a disc around each point to include and takes away one around each point to exclude, `erase` paints what its mask
 * marks gray, `depth` has every picture come nearer from its top to its bottom, and `instruct-edit` gives the picture back
 * tinted warm.
 */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Capability, GenerateRequest, Made } from '@picreation/plugin-api'
import { readSized } from './init.ts'
import { encodePng } from './png.ts'

export const TASKS: Capability[] = ['remove-background', 'segment', 'erase', 'depth', 'instruct-edit']

/** The colour `instruct-edit` tints towards. */
const WARM = [255, 160, 64]

/** Whether pixel x, y is inside the matte: an ellipse over the middle 70 % of the width and 90 % of the height. */
const inMatte = (x: number, y: number, width: number, height: number) =>
  ((x + 0.5) / width - 0.5) ** 2 / 0.35 ** 2 + ((y + 0.5) / height - 0.5) ** 2 / 0.45 ** 2 <= 1

interface SegmentPoint {
  x: number
  y: number
  include: boolean
}

/** `segment`'s points, in the picture's pixels. */
function pointsOf(r: GenerateRequest): SegmentPoint[] {
  const points = r.params?.['points']
  if (!Array.isArray(points)) throw new Error('选择物体需要在图上点一个点')
  return points.map((p) => {
    if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p['x'] !== 'number' || typeof p['y'] !== 'number')
      throw new Error('选择物体的点需要有坐标')
    return { x: p['x'], y: p['y'], include: p['include'] !== false }
  })
}

/** Runs task `r.task`, one of TASKS, on the first picture in `r.media` (or `r.references`) at the request's size. */
export async function runTask(r: GenerateRequest): Promise<Made> {
  const source = r.media?.[0] ?? r.references?.[0]
  if (!source) throw new Error('演示引擎没有收到要处理的图片')
  const input = await readSized(source, r.width, r.height)
  if (!input) throw new Error('演示引擎只能读取 PNG 图片')
  const out = new Uint8Array(input.length)
  const points = r.task === 'segment' ? pointsOf(r) : null
  const marked = r.task === 'erase' ? await readSized(r.media?.[1] ?? '', r.width, r.height) : null
  const radius = Math.min(r.width, r.height) / 8
  const near = (x: number, y: number, include: boolean) =>
    points?.some((p) => p.include === include && Math.hypot(x - p.x, y - p.y) <= radius)
  for (let y = 0; y < r.height; y++)
    for (let x = 0; x < r.width; x++) {
      const i = (y * r.width + x) * 4
      out[i + 3] = 255
      if (points) out.fill(near(x, y, true) && !near(x, y, false) ? 255 : 0, i, i + 3)
      else if (marked) out.set(marked[i] ? [128, 128, 128] : input.subarray(i, i + 3), i)
      else if (r.task === 'depth') out.fill(Math.round((255 * (y + 1)) / r.height), i, i + 3)
      else if (r.task === 'instruct-edit') WARM.forEach((tint, c) => (out[i + c] = Math.round((input[i + c] ?? 0) * 0.7 + tint * 0.3)))
      else {
        out.set(input.subarray(i, i + 3), i)
        if (!inMatte(x, y, r.width, r.height)) out[i + 3] = 0
      }
    }
  const file = join(r.dir, `${r.task}.png`)
  await writeFile(file, encodePng(out, r.width, r.height))
  return {
    outputs: [{ kind: 'image', file, mime: 'image/png', width: r.width, height: r.height }],
    ...(r.seed === null ? {} : { seed: r.seed }),
  }
}
