import { nextTimelineId } from '@picreation/kernel/shared/editCut'
import type { Caption, Cut } from '@picreation/kernel/shared/timeline'
import { pictureLength } from '@picreation/kernel/shared/timeline'

type SubtitleFormat = 'srt' | 'vtt'
export type CaptionImportMode = 'append' | 'replace'

interface SubtitleCue {
  start: number
  end: number
  text: string
}

export interface ParsedSubtitles {
  format: SubtitleFormat
  cues: SubtitleCue[]
  /** How many cues hold no words, or no time that can be read. */
  skipped: number
}

export interface PreparedCaptionImport {
  format: SubtitleFormat
  captions: Caption[]
  rounded: number
  skipped: number
  cutId: string
  fps: number
  pictureFrames: number
  captionSignature: string
}

const timestamp = /^(?:(\d{1,}):)?(\d{2}):(\d{2})[.,](\d{3})$/u
/**
 * What parts two cues: a line of spaces does as well as an empty one, where the next cue begins right after it. Elsewhere
 * it belongs to its cue, as in every cue of YouTube's automatic captions.
 */
const gap = /(?<=\S)[^\S\n]*\n\s*\n(?=(?:.*\n)?.*-->)|\n{2,}/u

/** Italics, colours, places and karaoke times of SRT and WebVTT, none of which a caption has. */
const formatting = /<\/?(?:[bciusv]|font|lang|ruby|rt)(?=[\s.>])[^>]*>|<\d[\d:.]*>|\{\\[^}]*\}/giu
/** The characters WebVTT writes by name, since `<` and `&` begin something else in it. */
const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', nbsp: '\u00a0', lrm: '\u200e', rlm: '\u200f' }
/** The header of a WebVTT file goes on to an empty line, or to the first cue. */
const vttHeader = /^WEBVTT(?!\S).*(?:\n(?!.*-->).*\S.*)*/u

function readTimestamp(value: string): number | undefined {
  const match = timestamp.exec(value.trim())
  if (!match) return undefined
  const hours = Number(match[1] ?? 0)
  const minutes = Number(match[2])
  const seconds = Number(match[3])
  const milliseconds = Number(match[4])
  if (minutes >= 60 || seconds >= 60) return undefined
  return hours * 3600 + minutes * 60 + seconds + milliseconds / 1000
}

/** The cue that a block of lines holds, or what is wrong with it. */
function cueFrom(lines: readonly string[], vtt: boolean): SubtitleCue | string {
  const timeIndex = lines[0]?.includes('-->') ? 0 : 1
  const [, from = '', to = ''] = lines[timeIndex]?.match(/^(\S+)\s+-->\s+(\S+)(?:\s+.*)?$/u) ?? []
  const start = readTimestamp(from)
  const end = readTimestamp(to)
  if (start === undefined || end === undefined) return '时间格式不正确'
  if (start >= end) return '结束时间必须晚于开始时间'
  const written = lines
    .slice(timeIndex + 1)
    .join('\n')
    .replace(formatting, '')
  const text = vtt ? written.replace(/&(amp|lt|gt|nbsp|lrm|rlm);/gu, (_, name: string) => named[name]!) : written
  return text.trim() ? { start, end, text } : '没有字幕文字'
}

/** Parses the interoperable cue subset shared by UTF-8 SRT and WebVTT. The words of a cue stay as they are, line by line. */
export function parseSubtitles(value: string): ParsedSubtitles {
  const input = value.trim().replace(/\r\n?/gu, '\n')
  const vtt = vttHeader.test(input)
  const read = input
    .replace(vttHeader, '')
    .trimStart()
    .split(gap)
    .filter((block) => block.trim() && !(vtt && /^\s*(?:WEBVTT|NOTE|STYLE|REGION)(?!\S)/u.test(block)))
    .map((block) => cueFrom(block.split('\n'), vtt))
  const cues = read.filter((cue) => typeof cue !== 'string')
  if (!cues.length) throw new Error(typeof read[0] === 'string' ? `第 1 条${read[0]}` : '没有可导入的字幕')
  return { format: vtt ? 'vtt' : 'srt', cues, skipped: read.length - cues.length }
}

/**
 * Puts cues on the cut's frames. One that goes on after `room` frames, where its sound or the picture ends, is shortened
 * to it; one that begins outside, or is shorter than a frame, has no place.
 */
export function placeCues(cues: readonly SubtitleCue[], frameAt: (seconds: number) => number, room: number) {
  let rounded = 0
  const placed = cues.flatMap(({ start, end, text }) => {
    const first = Math.round(frameAt(start))
    const last = Math.min(Math.round(frameAt(end)), room)
    if (first < 0 || last <= first) return []
    if (first !== frameAt(start) || last !== frameAt(end)) rounded++
    return [{ start: first, frames: last - first, text }]
  })
  return { placed, rounded }
}

/** Turns exact subtitle timestamps into the cut's frame clock and leaves out the cues the picture cannot contain. */
export function prepareCaptionImport(cut: Cut, value: string): PreparedCaptionImport {
  if (cut.locked.includes('captions')) throw new Error('字幕轨已锁定')
  const limit = pictureLength(cut)
  if (!limit) throw new Error('请先添加画面')
  const { format, cues, skipped } = parseSubtitles(value)
  const { placed, rounded } = placeCues(cues, (seconds) => seconds * cut.fps, limit)
  if (!placed.length) throw new Error(cues[0]!.start * cut.fps < limit ? '第 1 条短于一帧' : '第 1 条超出画面时长')
  const captions: Caption[] = []
  for (const cue of placed)
    captions.push({ id: nextTimelineId({ ...cut, captions: [...cut.captions, ...captions] }, 'subtitle'), ...cue, review: true })
  return {
    format,
    captions,
    rounded,
    skipped: skipped + cues.length - placed.length,
    cutId: cut.id,
    fps: cut.fps,
    pictureFrames: limit,
    captionSignature: signature(cut),
  }
}

function signature(cut: Cut): string {
  return JSON.stringify(cut.captions)
}

export function isCaptionImportCurrent(cut: Cut, prepared: PreparedCaptionImport): boolean {
  return (
    !cut.locked.includes('captions') &&
    cut.id === prepared.cutId &&
    cut.fps === prepared.fps &&
    pictureLength(cut) === prepared.pictureFrames &&
    signature(cut) === prepared.captionSignature
  )
}

/** Applies an explicit user choice; imported captions stay independent and marked for review. */
export function applyCaptionImport(cut: Cut, prepared: PreparedCaptionImport, mode: CaptionImportMode): Cut {
  if (!isCaptionImportCurrent(cut, prepared)) throw new Error('字幕预览已失效，请重新检查')
  const existing = mode === 'append' ? cut.captions : []
  const captions: Caption[] = []
  for (const caption of prepared.captions) {
    captions.push({
      ...caption,
      id: nextTimelineId({ ...cut, captions: [...existing, ...captions] }, 'subtitle'),
    })
  }
  return { ...cut, captions: [...existing, ...captions] }
}
