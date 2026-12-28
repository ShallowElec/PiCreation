import type { Chapter, Spatial, WordTiming } from './productionFields'
import { spatialAt } from './soundSync'
import { positionAt } from './textAnimation'
import type { Caption, Cut } from './timeline'

type Clock = (frame: number) => number
type CaptionKeys = Pick<Caption, 'positions' | 'timings'>

/** A slower output clock can collapse several source keys onto one frame. The last authored value wins. */
function rescale<T extends { frame: number }>(keys: T[], frames: number, to: Clock): T[] {
  const result: T[] = []
  for (const key of keys) {
    const frame = Math.max(0, Math.min(frames > 0 ? frames - 1 : Infinity, to(key.frame)))
    if (result.at(-1)?.frame === frame) result.pop()
    result.push({ ...key, frame })
  }
  return result
}

export function scaleSpatial(spatial: Spatial, frames: number, to: Clock): Spatial {
  return spatial.keys?.length ? { ...spatial, keys: rescale(spatial.keys, frames, to) } : spatial
}

/** Pan and distance have an implicit key at zero. A cut through a move must retain its slope at both ends. */
export function sliceSpatial(spatial: Spatial, from: number, frames: number): Spatial {
  const keys = spatial.keys
  if (!keys?.length || frames <= 0) return spatial
  const last = from + frames - 1
  const base = spatialAt(spatial, Math.max(0, from))
  const kept = keys.filter((key) => key.frame > from && key.frame <= last).map((key) => ({ ...key, frame: key.frame - from }))
  if (from < 0 && keys[0]!.frame > 0 && last >= 0) kept.unshift({ ...base, frame: -from })
  if (frames > 1 && last > 0 && keys.at(-1)!.frame > last && kept.at(-1)?.frame !== frames - 1)
    kept.push({ ...spatialAt(spatial, last), frame: frames - 1 })
  if (kept.length > 128) throw new Error('延长后声像关键帧超过 128 个，请先减少关键帧')
  return kept.length ? { ...base, keys: kept } : base
}

/** Local caption clocks include the padding around the words, even when the sound clips their visible window. */
export const captionDuration = ({ frames, lead = 0, trail = 0 }: Pick<Caption, 'frames' | 'lead' | 'trail'>) => frames + lead + trail

export function scaleCaption({ positions, timings }: CaptionKeys, frames: number, to: Clock): CaptionKeys {
  return {
    ...(positions?.length && { positions: rescale(positions, frames, to) }),
    ...(timings?.length && {
      timings: timings.map((word) => {
        const start = Math.max(0, Math.min(frames - 1, to(word.start)))
        return { ...word, start, end: Math.max(start + 1, Math.min(frames, to(word.end))) }
      }),
    }),
  }
}

/** Keep text offsets intact. An empty timing list means silence, not a request to estimate the words again. */
export function sliceCaption({ positions, timings }: CaptionKeys, from: number, frames: number): CaptionKeys {
  const result: CaptionKeys = {}
  const end = from + frames
  if (timings?.length) {
    const kept: WordTiming[] = []
    for (const word of timings) {
      if (word.start >= end) break
      if (word.end > from) kept.push({ ...word, start: Math.max(0, word.start - from), end: Math.min(frames, word.end - from) })
    }
    result.timings = kept
  }
  if (positions?.length) {
    const kept = positions.filter((key) => key.frame >= from && key.frame < end).map((key) => ({ ...key, frame: key.frame - from }))
    if (positions[0]!.frame < from && kept[0]?.frame !== 0) kept.unshift({ ...positionAt(positions, from), frame: 0 })
    if (positions.at(-1)!.frame >= end && kept.at(-1)?.frame !== frames - 1)
      kept.push({ ...positionAt(positions, end - 1), frame: frames - 1 })
    result.positions = kept
  }
  return result
}

/** Inserts belong to neither neighbour at a shared boundary; a range crossing the insertion includes it. */
export function rippleChapters(cut: Cut, at: number, removed: number, added: number): Cut {
  if (!cut.chapters?.length || removed === added) return cut
  const to = (n: number) => {
    if (n < at) return n
    if (n >= at + removed) return n + added - removed
    return at + Math.round(((n - at) * added) / removed)
  }
  if (removed && added) {
    const end = cut.chapters.reduce((end, chapter) => Math.max(end, chapter.start + chapter.frames), at + removed)
    return { ...cut, chapters: scaleChapters(cut.chapters, to, to(end)) }
  }
  const chapters = cut.chapters.flatMap((chapter) => {
    const end = chapter.start + chapter.frames
    if (end <= at) return chapter
    const start = to(chapter.start)
    const frames = to(end) - start
    return frames ? { ...chapter, start, frames } : []
  })
  return { ...cut, chapters }
}

/** Keep a minimum of one output frame even for a marker on the very last input frame. */
export function scaleChapters(chapters: Chapter[], to: Clock, length: number): Chapter[] {
  const result = chapters.map((chapter) => {
    const end = Math.min(length, to(chapter.start + chapter.frames))
    const start = Math.max(0, Math.min(end - 1, to(chapter.start)))
    return { ...chapter, start, frames: Math.max(1, end - start) }
  })
  const ordered = result.filter((chapter) => chapter.kind === 'chapter').sort((a, b) => a.start - b.start)
  if (ordered.length > length || (!length && result.length)) throw new Error('新时长不足以保留全部章节或标记，请先调整章节')
  let end = 0
  for (const [i, chapter] of ordered.entries()) {
    const latest = length - (ordered.length - i)
    const start = Math.max(end, Math.min(chapter.start, latest))
    const following = ordered[i + 1]?.start ?? length
    end = Math.max(start + 1, Math.min(following, chapter.start + chapter.frames, latest + 1))
    chapter.start = start
    chapter.frames = end - start
  }
  return result
}

/** A moved interval may carry only part of a chapter. Never bridge unrelated material with the old chapter name. */
export function arrangeChapters(
  chapters: Chapter[],
  parts: (chapter: Chapter) => { start: number; frames: number }[],
  fresh: () => string,
): Chapter[] {
  const result: Chapter[] = []
  for (const chapter of chapters) {
    let previous: Chapter | undefined
    for (const { start, frames } of parts(chapter).sort((a, b) => a.start - b.start)) {
      if (previous && previous.start + previous.frames === start) previous.frames += frames
      else {
        if (result.length >= 10_000) throw new Error('剪辑后章节和标记超过 10000 个，请先减少标记')
        previous = { ...chapter, id: previous ? fresh() : chapter.id, start, frames }
        result.push(previous)
      }
    }
  }
  return result.sort((a, b) => a.start - b.start)
}
