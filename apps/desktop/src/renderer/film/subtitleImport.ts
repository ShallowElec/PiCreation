import type { Caption, Cut } from '@picreation/kernel/shared/timeline'
import { pictureLength } from '@picreation/kernel/shared/timeline'
import { nextTimelineId } from './clipProperties'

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
}

export interface PreparedCaptionImport {
  format: SubtitleFormat
  captions: Caption[]
  rounded: number
  cutId: string
  fps: number
  pictureFrames: number
  captionSignature: string
}

const timestamp = /^(?:(\d{1,}):)?(\d{2}):(\d{2})[.,](\d{3})$/u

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

function cueFrom(lines: readonly string[], index: number): SubtitleCue {
  const timeIndex = lines[0]?.includes('-->') ? 0 : 1
  const timing = lines[timeIndex]
  const match = timing?.match(/^(\S+)\s+-->\s+(\S+)(?:\s+.*)?$/u)
  if (!match) throw new Error(`第 ${index} 条时间格式不正确`)
  const start = readTimestamp(match[1]!)
  const end = readTimestamp(match[2]!)
  if (start === undefined || end === undefined) throw new Error(`第 ${index} 条时间格式不正确`)
  if (start >= end) throw new Error(`第 ${index} 条结束时间必须晚于开始时间`)
  const text = lines.slice(timeIndex + 1).join('\n')
  if (!text.trim()) throw new Error(`第 ${index} 条没有字幕文字`)
  return { start, end, text }
}

/** Parses the interoperable cue subset shared by UTF-8 SRT and WebVTT without changing cue text. */
export function parseSubtitles(value: string): ParsedSubtitles {
  const input = value
    .replace(/^\uFEFF/u, '')
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
  const lines = input.split('\n')
  const vtt = /^WEBVTT(?:[ \t].*)?$/u.test(lines[0]?.trim() ?? '')
  if (vtt) {
    lines.shift()
    while (lines.length && lines[0]!.trim()) lines.shift()
    if (lines[0] !== undefined && !lines[0]!.trim()) lines.shift()
  }
  const blocks = lines
    .join('\n')
    .split(/\n{2,}/u)
    .map((block) => block.split('\n'))
    .filter((block) => block.some((line) => line.trim()))
  const cues = blocks.flatMap((block, index) => {
    if (vtt && /^(NOTE|STYLE|REGION)(?:[ \t].*)?$/u.test(block[0]?.trim() ?? '')) return []
    return [cueFrom(block, index + 1)]
  })
  if (!cues.length) throw new Error('没有可导入的字幕')
  return { format: vtt ? 'vtt' : 'srt', cues }
}

/** Turns exact subtitle timestamps into the cut's frame clock and refuses cues the current picture cannot contain. */
export function prepareCaptionImport(cut: Cut, value: string): PreparedCaptionImport {
  if (cut.locked.includes('captions')) throw new Error('字幕轨已锁定')
  const limit = pictureLength(cut)
  if (!limit) throw new Error('请先添加画面')
  const parsed = parseSubtitles(value)
  const captions: Caption[] = []
  let rounded = 0
  for (const [index, cue] of parsed.cues.entries()) {
    const exactStart = cue.start * cut.fps
    const exactEnd = cue.end * cut.fps
    const start = Math.round(exactStart)
    const end = Math.round(exactEnd)
    if (start !== exactStart || end !== exactEnd) rounded++
    if (end <= start) throw new Error(`第 ${index + 1} 条短于一帧`)
    if (start < 0 || end > limit) throw new Error(`第 ${index + 1} 条超出画面时长`)
    captions.push({
      id: nextTimelineId({ ...cut, captions: [...cut.captions, ...captions] }, 'subtitle'),
      start,
      frames: end - start,
      text: cue.text,
      review: true,
    })
  }
  return { format: parsed.format, captions, rounded, cutId: cut.id, fps: cut.fps, pictureFrames: limit, captionSignature: signature(cut) }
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
