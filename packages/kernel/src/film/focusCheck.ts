/** A local contrast and framing check, not recognition of people, objects or text. */
import { loadSharp } from '../loadSharp'
import type { ExportWarning } from '../shared/film'
import { captionBox, placed } from '../shared/filmReview'
import { motionAt, textStyle } from '../shared/motion'
import { textAt, textKeys } from '../shared/textAnimation'
import { endOf, type Cut, type PlayedCaption, type PlayedCut } from '../shared/timeline'
import { intersects, type ClipInput, type Interval } from './composite'
import { monitorPoint } from './followMotion'
import type { RenderFilm } from './render'
import { analysisRuntime, fittedImage, regions, sampleGrid, samplePixels, sampleVideo } from './visualAnalysis'

export type FocusClip = Pick<ClipInput, 'clip' | 'path' | 'lane' | 'pictureEnd' | 'alpha' | 'hd'> & { width: number; height: number }

const gridSize = () => sampleGrid.width * sampleGrid.height
const maxSamples = 96

// A large sky can easily beat a small bright detail on *total* energy. Prefer compact islands
// with strong contrast per pixel; discount noise and broad patches running off the source.
function focus(pixels: Buffer, adjacent?: Parameters<typeof regions>[1]) {
  const cells = gridSize()
  let best: ReturnType<typeof regions>[number] | undefined
  let score = 3 * 40 ** 2
  for (const region of regions({ pixels, frame: 0 }, adjacent)) {
    const [left, top, right, bottom] = region.bounds
    const extent = Math.max(right - left, bottom - top)
    if (extent > 0.7 || (extent > 0.2 && (!left || !top || right === 1 || bottom === 1))) continue
    const fill = region.area / ((right - left) * (bottom - top) * cells)
    const contrast = (region.strength * fill) / Math.max(region.area, cells * 0.003)
    if (contrast > score) {
      best = region
      score = contrast
    }
  }
  return best
}

type Focus = ReturnType<typeof focus>

function lettering(cut: PlayedCut, cue: PlayedCaption) {
  const box = captionBox(cut, cue)
  const style = textStyle(cut, cue)
  const origin = cue.positions?.length ? style.y : Math.max(style.y, box.h / 1.2)
  const keys = textKeys(cue, cut.fps, style.size, origin)
  return (frame: number) => {
    const at = placed(box, frame)
    const pose = keys && textAt(keys, frame - cue.start)
    if (pose && pose.opacity < 0.25) return
    const scale = pose?.scale ?? 1
    const center = at.x + box.w / 2
    const tracked = cue.positions?.length && cue.animation?.type !== 'credits'
    const bottom = (pose?.y ?? origin) + (tracked ? at.y + box.h - origin : 0)
    return { left: center - (box.w * scale) / 2, right: center + (box.w * scale) / 2, top: bottom - box.h * scale, bottom }
  }
}

const outside = (x: number, y: number) => x < 0 || y < 0 || x > 1 || y > 1

function projection(canvas: Cut, { clip, width, height }: FocusClip) {
  const fit = fittedImage(canvas, clip, width / height)
  // A deliberate entrance moves a picture off screen. Only check the underlying framing for crop;
  // text, on the other hand, meets the picture where it actually appears during the transition.
  const steady = clip.transition === 'cut' ? clip : { ...clip, transition: 'cut' as const }
  return (subject: NonNullable<Focus>, local: number, ink: ReturnType<ReturnType<typeof lettering>>) => {
    const hit = (u: number, v: number) => {
      const x = fit.left + u * fit.w,
        y = fit.top + v * fit.h
      // Translating the cropped canvas cannot bring a discarded detail back into view.
      if (outside(x, y)) return !ink
      const point = monitorPoint(canvas, ink ? clip : steady, { x, y, frame: local })
      if (outside(point.x, point.y)) return !ink
      return !!ink && point.x * 100 >= ink.left && point.x * 100 <= ink.right && point.y * 100 >= ink.top && point.y * 100 <= ink.bottom
    }
    // A grazing edge is not enough. Check the centre and the inner quarters of the island.
    if (hit(subject.x, subject.y)) return true
    const [l, t, r, b] = subject.bounds
    let count = 0
    for (const x of [0.25, 0.75]) for (const y of [0.25, 0.75]) if (hit(l + x * (r - l), t + y * (b - t))) count++
    return count >= 2
  }
}

function sampleTimes({ clip }: FocusClip, start: number, end: number, lines: PlayedCaption[]) {
  if (clip.source?.kind === 'image' || clip.retime?.freeze) return [start]
  const at = new Set([start, Math.floor((start + end) / 2), end - 1])
  // Short cues may fall between all three samples.
  for (const cue of lines) {
    if (at.size >= 6) break
    if (![...at].some((t) => t >= cue.start && t < endOf(cue)))
      at.add(Math.floor((Math.max(start, cue.start) + Math.min(end, endOf(cue))) / 2))
  }
  return [...at].sort((a, b) => a - b)
}

/** All positions, including the burned cues passed by the renderer, are still on the project clock. */
export async function focusCheck(
  options: RenderFilm,
  cut: PlayedCut,
  range: Interval,
  clips: readonly FocusClip[],
): Promise<ExportWarning[]> {
  const { signal } = options
  if (signal?.aborted) throw signal.reason
  const { width, height, fps } = cut
  const canvas = { ...options.cut, width, height }
  const cues = cut.muted.includes('captions')
    ? []
    : cut.captions.filter((cue) => (cue.lane || options.captions === 'burn') && cue.text.trim())
  const warnings: ExportWarning[] = []
  const seconds = (frame: number) => (frame - range.start) / fps
  const unchecked = (start: number, end: number, reason: string) => {
    warnings.push({
      code: 'visual-unchecked',
      start: seconds(start),
      end: seconds(end),
      message: `${reason}，未能检查主体裁切和文字遮挡，请查看画面`,
    })
  }
  const covers = clips.filter(
    ({ lane, alpha, clip }) =>
      lane &&
      !alpha &&
      clip.fit === 'cover' &&
      !clip.transform &&
      !clip.keyframes?.length &&
      !clip.effects?.length &&
      (!clip.blend || clip.blend === 'normal') &&
      clip.transition === 'cut',
  )
  const stills = new Map<string, Focus>()
  let remaining = maxSamples
  for (const input of clips) {
    const { clip, path } = input
    const start = Math.max(range.start, clip.start)
    const end = Math.min(range.end, endOf(clip))
    if (end <= start) continue
    const moving = clip.keyframes?.some(
      ({ x, y, rotation, scale, opacity }) =>
        x !== undefined || y !== undefined || rotation !== undefined || scale !== undefined || opacity !== undefined,
    )
    const pose = motionAt(clip, start - clip.start)
    if (!moving && !pose.opacity) continue
    const higher = covers.filter((layer) => layer.lane > input.lane && intersects(layer.clip, { start, end }))
    if (higher.some((layer) => layer.clip.start <= start && endOf(layer.clip) >= end)) continue
    const name = `「${clip.name}」`
    const kind = clip.source?.kind
    if (!input.width || !input.height || (kind !== 'image' && kind !== 'video')) {
      unchecked(start, end, `${name}缺少原画面尺寸或媒体信息`)
      continue
    }
    const lines = cues.filter((cue) => intersects(cue, { start, end }))
    const cropped = clip.fit === 'cover' && ((clip.zoom ?? 1) > 1 || input.width * height !== input.height * width)
    const canCrop = cropped || moving || pose.x || pose.y || pose.rotation || pose.scale > 1
    if (!canCrop && !lines.length) continue
    if (
      clip.effects?.some(
        (e) => !e.disabled && (e.type === 'mask' || e.type === 'key' || (e.mask && (e.type === 'flipX' || e.type === 'flipY'))),
      )
    ) {
      unchecked(start, end, `${name}使用了局部翻转、遮罩或抠像`)
      continue
    }
    const frames = sampleTimes(input, start, end, lines)
    remaining -= frames.length
    if (remaining < 0) {
      unchecked(start, range.end, '超出本次本地画面抽检上限')
      break
    }
    let subjects: Focus[] | undefined
    try {
      if (kind === 'image') {
        if (!stills.has(path)) stills.set(path, focus(await samplePixels((await loadSharp())(path).autoOrient())))
        subjects = [stills.get(path)]
      } else {
        await options.room?.(gridSize() * 4 * frames.length)
        // Keep seeks local even for a container with no video duration. Never replay from its start to a distant sample.
        const media = input.pictureEnd ? input : { ...input, pictureEnd: clip.source?.duration ?? Infinity }
        const sampled = await sampleVideo(
          { ...options, runtime: analysisRuntime(options.runtime) },
          media,
          frames.map((n) => n - clip.start),
          Math.ceil(fps / 8),
        )
        subjects = sampled?.map(({ pixels }, i) => focus(pixels, sampled[i + 1] ?? sampled[i - 1]))
      }
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error
      unchecked(start, end, `${name}本地取样失败`)
      continue
    }
    if (signal?.aborted) throw signal.reason
    if (!subjects) {
      unchecked(start, end, `${name}无法解码取样帧`)
      continue
    }
    const risk = projection(canvas, input)
    const review = (cue?: PlayedCaption) => {
      const text = cue && lettering(cut, cue)
      const dynamic = moving || higher.length || cue?.positions?.length || cue?.animation || (cue && clip.transitionFrames)
      let last: ExportWarning | undefined
      for (const [i, sample] of frames.entries()) {
        const subject = subjects[i]
        if (!subject) continue
        // A sample represents its nearest interval; stills need no further decode as the camera or text moves.
        const first = Math.max(cue?.start ?? start, i ? Math.ceil((frames[i - 1]! + sample) / 2) : start)
        const until = Math.min(cue ? endOf(cue) : end, i + 1 < frames.length ? Math.ceil((sample + frames[i + 1]!) / 2) : end)
        if (first >= until) continue
        const step = dynamic ? Math.ceil((until - first) / 240) : until - first
        for (let frame = first; frame < until; frame += step) {
          if (higher.some(({ clip }) => clip.start <= frame && frame < endOf(clip))) continue
          const local = frame - clip.start
          if (motionAt(clip, local).opacity < 0.1) continue
          const ink = text?.(frame)
          if ((cue && !ink) || !risk(subject, local, ink)) continue
          const stop = seconds(Math.min(until, frame + step))
          if (last?.end === seconds(frame)) last.end = stop
          else {
            const location = `原画面横向 ${Math.round(subject.x * 100)}%、纵向 ${Math.round(subject.y * 100)}% 附近`
            last = {
              code: cue ? 'caption-cover' : 'subject-crop',
              start: seconds(frame),
              end: stop,
              message: cue
                ? `${name}${cue.lane ? '标题' : '字幕'}的估计范围与高反差区重叠，可能遮挡主体，请核对文字位置`
                : `${name}${location}的高反差区可能被裁掉，请核对主体取景`,
            }
            warnings.push(last)
          }
        }
      }
    }
    if (canCrop) review()
    for (const line of lines) review(line)
  }
  return warnings
}
