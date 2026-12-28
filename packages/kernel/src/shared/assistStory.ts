/** The consent page and the kernel see the same plot fragments, in cut order, never the script as a whole. */
import type { AssistTask } from './filmCreation'
import { privateText } from './creationMedia'
import { trailerCandidates, trailerRange } from './creationStory'
import type { Episode } from './film'
import { clipAt, endOf, filmLength, playedCut, type Cut, type PlayedClip, type PlayedCut } from './timeline'

export function scopedWords(cut: Cut, episode: Episode, played: PlayedCut, range: { start: number; end: number }) {
  const captions = new Map<string, string[]>()
  if (!played.muted.includes('captions')) {
    const originals = new Map(cut.captions.map((cue) => [cue.id, cue]))
    for (const cue of played.captions) {
      if (cue.lane || cue.start < range.start || endOf(cue) > range.end) continue
      // A split sound can leave the complete sentence on both halves. Check the spoken interval as well as the display time.
      const { frames, lead = 0, trail = 0 } = originals.get(cue.id)!
      const start = cue.start + lead
      if (cue.frames - lead - trail < frames || start < range.start || start + frames > range.end) continue
      const clip = clipAt(played.clips, start)
      if (!clip) continue
      const words = captions.get(clip.id) ?? []
      words.push(cue.text)
      captions.set(clip.id, words)
    }
  }
  const board = new Map(episode.story.shots.map((shot) => [shot.id, shot]))
  // A split clip shares the entire shot description, including what happens beyond a spoiler boundary.
  for (const clip of played.clips) {
    if (clip.shotId && (clip.start < range.start || endOf(clip) > range.end)) board.delete(clip.shotId)
  }
  return (clip: PlayedClip) => {
    const shot = clip.shotId ? board.get(clip.shotId) : undefined
    const plot = shot ? [shot.scene, shot.people, shot.action, shot.source, shot.sound] : []
    return [...plot, ...(captions.get(clip.id) ?? [])].filter((word) => word.trim() && !privateText.test(word))
  }
}

export function assistStory(cut: Cut, episode: Episode, task: Extract<AssistTask, { type: 'story' }>) {
  const played = playedCut(cut)
  if (task.range && task.range.end > filmLength(played)) throw new Error('选段超出剪辑，请重新设置入点和出点')
  const wordsFor = scopedWords(cut, episode, played, trailerRange(cut, task))
  const result: { id: string; frames: number; minimum: number; words: string[] }[] = []
  let size = 0
  for (const { clip, start, end, minimum } of trailerCandidates(cut, episode, task)) {
    const words = wordsFor(clip)
    if (!words.length) continue
    if (result.length === 500) throw new Error('每次最多分析 500 个镜头，请缩小范围')
    for (const word of words) size += word.length
    if (size > 40_000) throw new Error('每次最多分析 4 万字剧情，请缩小范围')
    result.push({ id: clip.id, frames: end - start, minimum, words })
  }
  if (!result.length) throw new Error('所选画面没有可供分析的分镜或字幕文字，未发送请求')
  return result
}
