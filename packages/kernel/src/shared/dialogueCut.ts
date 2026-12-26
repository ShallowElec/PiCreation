import type { StudioData } from '@picreation/plugin-api'
import { makeSound, pictureClip } from './assemble'
import { changedLock, editCut, lockText, timelineIds } from './editCut'
import type { Result } from './image'
import { mediaOf } from './media'
import { placeCues } from './subtitleImport'
import { framesLeft, pictureLength, settled, type Cut } from './timeline'

type Words = NonNullable<StudioData['words']>
type Cue = Pick<Words[number], 'start' | 'end' | 'text'>
const compact = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}，。？！、：；…]/u
const separator = (left: string, right: string) =>
  !left || compact.test(left.at(-1)!) || compact.test(right[0]!) || /[“‘（(「『-]$/u.test(left) || /^[.,!?;:’”）)」』-]/u.test(right)
    ? ''
    : ' '

/** Rejoin aligner's tokens without putting spaces between the characters of a Chinese line. */
export function dialogueText(words: Words): string {
  return words.reduce((text, word, i) => text + separator(words[i - 1]?.text ?? '', word.text) + word.text, '')
}

/** The same breath groups in the editor, a subtitle file and a film. Timing stays in seconds until the cut is chosen. */
export function dialogueCues(words: Words): Cue[] {
  const cues: Cue[] = []
  for (const { start, end, text } of words) {
    const line = cues.at(-1)
    if (line && start - line.end < 0.6 && end - line.start <= 5 && !/[.!?。！？][”’」』]?$/u.test(line.text)) {
      const combined = line.text + separator(line.text, text) + text
      if (combined.length <= (compact.test(combined) ? 22 : 44)) {
        line.end = end
        line.text = combined
        continue
      }
    }
    cues.push({ start, end, text })
  }
  return cues
}

/** Word indices are inclusive. Audio starts at a cut frame, video extends the picture. A captions-only edit keeps source time by default. */
export function applyDialogue(
  cut: Cut,
  result: Result,
  action: 'cut' | 'captions' | 'both',
  first: number,
  last: number,
  start?: number,
): Cut {
  const original = result.made?.recipe.creation?.studio
  const input = original?.media[0]
  const words = result.studioData?.words
  if (original?.spec.kind !== 'align' || !input || input.kind === 'image' || result.kind !== 'audio' || !words?.length)
    throw new Error('请选择台词对齐的声音结果')
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 0 || last < first || last >= words.length)
    throw new Error('请选择有效的台词范围')
  if (start !== undefined && (!Number.isInteger(start) || start < 0 || start > 10_000_000)) throw new Error('请指定有效的时间线起始帧')
  const video = input.kind === 'video' && action !== 'captions'
  if (video && start !== undefined) throw new Error('视频片段只能追加到片尾')
  const selected = words.slice(first, last + 1)
  const duration = Math.min(result.duration ?? 0, input.duration ?? 0)
  let previous = words[first - 1]?.end ?? 0
  for (const word of selected) {
    if (word.uncertain) throw new Error(`请先校对「${word.text}」的时间`)
    if (!word.text.trim() || !(word.start >= previous && word.start < word.end && word.end <= duration))
      throw new Error('台词时间重叠、无效或超出素材，请先校对')
    previous = word.end
  }
  if (previous > (words[last + 1]?.start ?? duration)) throw new Error('台词时间与下一词重叠，请先校对')
  const { fps } = cut
  const inFrame = Math.round(selected[0]!.start * fps)
  const transcript = dialogueText(selected)
  const source = mediaOf(transcript.slice(0, 64), video ? input : result)
  const frames = Math.min(Math.round(previous * fps) - inFrame, framesLeft({ source, inFrame }, fps))
  if (frames <= 0) throw new Error('选区短于一帧，请扩大选区')
  const at = video ? pictureLength(cut) : (start ?? (action === 'captions' ? inFrame : 0))
  const nextId = timelineIds(cut, 'dialogue')
  let next = cut
  let soundId: string | undefined
  if (video) {
    const clip = { ...pictureClip(nextId(), fps, source), inFrame, frames }
    next = { ...cut, clips: [...cut.clips, clip] }
  } else if (action !== 'captions') {
    soundId = nextId()
    const sound = makeSound(cut, soundId, source, at, { inFrame, frames, track: 'dialogue' })
    next = editCut(cut, { type: 'addSound', sound: { ...sound, transcript } })
  }
  if (action !== 'cut') {
    if (at + frames > pictureLength(next)) throw new Error('字幕超出画面，请先添加画面或提前字幕起点')
    const cues = dialogueCues(selected)
    const { placed } = placeCues(cues, (time) => time * fps - inFrame, frames)
    if (placed.length !== cues.length) throw new Error('字幕短于一帧，请校对时间')
    const added = placed.map((cue) => ({ ...cue, id: nextId(), start: at + cue.start, ...(soundId && { soundId }) }))
    next = { ...next, captions: [...next.captions, ...added] }
  }
  const after = settled(next)
  const locked = changedLock(cut, after)
  if (locked) throw new Error(lockText(locked))
  return after
}
