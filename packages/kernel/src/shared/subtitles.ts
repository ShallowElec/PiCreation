import { sourceStart, travel, untravel } from './retime'
import type { SourceWindow } from './timeline'

type SubtitleFormat = 'srt' | 'vtt'

interface SubtitleCue {
  start: number
  end: number
  text: string
}

interface ParsedSubtitles {
  format: SubtitleFormat
  cues: SubtitleCue[]
  /** How many cues hold no words, or no time that can be read. */
  skipped: number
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

/** Cues mark boundaries, not decoded frame centres. Reverse the interval as well as the order of its words. */
export function placeSourceCues(
  cues: readonly SubtitleCue[],
  sound: SourceWindow,
  fps: number,
  trim: boolean,
  room: number,
  clipStart = false,
) {
  const offset = trim ? 0 : sourceStart(sound)
  const reverse = sound.retime?.reverse
  const end = reverse ? travel(sound, sound.frames) : 0
  const frameAt = (seconds: number) => {
    const delta = seconds * fps - offset
    const local = untravel(sound, reverse ? end - delta : delta)
    return clipStart ? Math.max(0, local) : local
  }
  const ordered = reverse ? cues.map(({ start, end, text }) => ({ start: end, end: start, text })).reverse() : cues
  return placeCues(ordered, frameAt, room)
}
