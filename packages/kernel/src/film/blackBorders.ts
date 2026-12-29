import { open } from 'node:fs/promises'
import { join } from 'node:path'
import type { CancelSignal } from '@picreation/plugin-api'
import type { ExportWarning } from '../shared/film'
import { endOf, type PlayedCut } from '../shared/timeline'
import type { FocusClip } from './focusCheck'

// Bound the second output of the existing inspection decode to 22.5 MiB, even for a feature film.
const width = 40
const height = 24
const bytes = width * height * 3
const limit = 8192

export function borderScan(dir: string, frames: number) {
  const path = join(dir, 'edges.rgb')
  const step = Math.ceil(frames / limit)
  const count = Math.ceil(frames / step)
  const filters = `select='not(mod(n,${step}))',scale=${width}:${height}:flags=area,format=rgb24`
  return {
    path,
    frames,
    step,
    count,
    bytes: bytes * count,
    args: [
      '-map',
      '0:v:0',
      '-vf',
      filters,
      '-fps_mode',
      'passthrough',
      '-frames:v',
      String(count),
      '-threads',
      '1',
      '-f',
      'rawvideo',
      path,
    ],
  }
}

const edges = [
  { name: '顶部', first: 0, inward: width, along: 1, length: width, depth: height },
  { name: '底部', first: (height - 1) * width, inward: -width, along: 1, length: width, depth: height },
  { name: '左侧', first: 0, inward: 1, along: width, length: height, depth: width },
  { name: '右侧', first: width - 1, inward: -1, along: width, length: height, depth: width },
]

/** A nearly black strip, followed by a sharp, broad return to picture. Neither a fade nor lights in a dark sky suffice. */
function thickness(grid: Buffer, offset: number, { first, inward, along, length, depth }: (typeof edges)[number]) {
  let black = 0
  let picture = 0
  for (let row = 0; row < depth; row++) {
    let dark = 0
    let lit = 0
    let p = offset + 3 * (first + row * inward)
    for (let i = 0; i < length; i++, p += 3 * along) {
      const value = Math.max(grid[p]!, grid[p + 1]!, grid[p + 2]!)
      if (value <= 7) dark++
      if (value >= 24) lit++
    }
    // Leave room for a corner mark. One mixed row can straddle the edge when the grid is reduced.
    if (row === black && dark >= length * 0.8) black++
    else {
      if (black < depth * 0.08 || row > black + 3) break
      picture = lit >= length * 0.45 ? picture + 1 : 0
      if (picture === 3) return black / depth
    }
  }
  return 0
}

/** A moving border can grow during a shot. Track the four edges separately, on the decoded file's clock. */
export async function readBorders(
  scan: ReturnType<typeof borderScan>,
  cut: PlayedCut,
  start: number,
  clips: readonly FocusClip[],
  signal?: CancelSignal,
): Promise<ExportWarning[]> {
  const { frames, step, count } = scan
  const runs = edges.map((edge) => ({ ...edge, since: -1, widest: 0 }))
  const warnings: ExportWarning[] = []
  const flush = (run: (typeof runs)[number], end: number) => {
    if (run.since < 0) return
    const length = end - run.since
    if (length >= cut.fps / 2 && length > step) {
      if (warnings.length < 64)
        warnings.push({
          code: 'black-border',
          start: run.since / cut.fps,
          end: end / cut.fps,
          message: `画面${run.name}疑似持续黑边，最宽约占${run.along === 1 ? '高度' : '宽度'}的 ${Math.round(100 * run.widest)}%。请核对是否有意留黑，并检查取景和画面位置。`,
        })
      else if (warnings.length === 64)
        warnings.push({ code: 'visual-unchecked', message: '黑边出现次数较多，仅列出前 64 处，请分段复核。' })
    }
    run.since = -1
    run.widest = 0
  }
  const file = await open(scan.path, 'r')
  try {
    const block = Buffer.allocUnsafe(Math.min(count, 128) * bytes)
    let clipIndex = 0
    for (let sample = 0; sample < count;) {
      if (signal?.aborted) throw signal.reason
      const size = Math.min(block.length, (count - sample) * bytes)
      for (let offset = 0; offset < size;) {
        const { bytesRead } = await file.read(block, offset, size - offset)
        if (!bytesRead) throw new Error('成片黑边检查的解码帧数不足')
        offset += bytesRead
      }
      for (let offset = 0; offset < size; offset += bytes, sample++) {
        const frame = sample * step
        // The main sequence precedes all overlays. A contain fit deliberately pads its shorter dimension.
        while (clipIndex < clips.length && endOf(clips[clipIndex]!.clip) <= start + frame) clipIndex++
        const input = clips[clipIndex]
        const ratio = input && !input.lane && input.clip.fit === 'contain' ? (input.width * cut.height) / (input.height * cut.width) : 1
        for (const run of runs) {
          const band = thickness(block, offset, run)
          const padding = (1 - (run.along === 1 ? 1 / ratio : ratio)) / 2
          if (band > Math.max(0, padding) + 1 / run.depth) {
            if (run.since < 0) run.since = frame
            run.widest = Math.max(run.widest, band)
          } else flush(run, frame)
        }
      }
    }
  } finally {
    await file.close()
  }
  for (const run of runs) flush(run, frames)
  if (step > 1 && step * 4 > cut.fps)
    warnings.push({ code: 'visual-unchecked', message: `片长较长，黑边每 ${step} 帧抽检一次，短时异常可能漏检，请分段复核。` })
  return warnings
}
