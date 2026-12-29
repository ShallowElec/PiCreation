import { timelineIds } from './editCut'
import { parseSubtitles, placeCues } from './subtitles'
import { filmLength, playedCut, type Caption, type Cut } from './timeline'

export type CaptionImportMode = 'append' | 'replace'

export interface PreparedCaptionImport {
  format: ReturnType<typeof parseSubtitles>['format']
  captions: Caption[]
  rounded: number
  skipped: number
  cutId: string
  fps: number
  pictureFrames: number
  captionSignature: string
}

/** Map standalone subtitle files to the current programme, including any black tail. */
export function prepareCaptionImport(cut: Cut, value: string): PreparedCaptionImport {
  if (cut.locked.includes('captions')) throw new Error('字幕轨已锁定')
  const limit = filmLength(playedCut(cut))
  if (!limit) throw new Error('请先添加画面')
  const { format, cues, skipped } = parseSubtitles(value)
  const { placed, rounded } = placeCues(cues, (seconds) => seconds * cut.fps, limit)
  if (!placed.length) throw new Error(cues[0]!.start * cut.fps < limit ? '第 1 条短于一帧' : '第 1 条超出画面时长')
  const nextId = timelineIds(cut, 'subtitle')
  const captions = placed.map((cue) => ({ id: nextId(), ...cue, review: true }))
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
    filmLength(playedCut(cut)) === prepared.pictureFrames &&
    signature(cut) === prepared.captionSignature
  )
}

/** Applies an explicit user choice; imported captions stay independent and marked for review. */
export function applyCaptionImport(cut: Cut, prepared: PreparedCaptionImport, mode: CaptionImportMode): Cut {
  if (!isCaptionImportCurrent(cut, prepared)) throw new Error('字幕预览已失效，请重新检查')
  const existing = mode === 'append' ? cut.captions : cut.captions.filter((caption) => caption.lane)
  const nextId = timelineIds({ ...cut, captions: existing }, 'subtitle')
  const captions = prepared.captions.map((caption) => ({ ...caption, id: nextId() }))
  return { ...cut, captions: [...existing, ...captions] }
}
