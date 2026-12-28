import { z } from 'zod'
import type { Episode } from './film'
import { hasGain } from './filmReview'
import type { Finding } from './finish'
import { rangeSchema, type FilmRange } from './productionFields'
import { readSeconds, wordsIn } from './shotLength'
import { says } from './shotWords'
import { audible, captionLines, clipAt, endOf, filmLength, type PlayedCut } from './timeline'

export const auditProgramSchema = z.strictObject({
  type: z.literal('auditProgram'),
  range: rangeSchema.optional().describe('Cut frames [start, end). Omit for the full programme including omitted scenes and shots.'),
})
export type AuditProgramOp = z.infer<typeof auditProgramSchema>

const plain = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}]/gu, '')

/** Compare the written sources, never claim the rendered dialogue was transcribed or a pictured action was understood. */
export function auditStory(episode: Episode, cut: PlayedCut, range: FilmRange, findings: Finding[], notices: string[]) {
  const { shots, script } = episode.story
  const { clips, fps } = cut
  const full = range.start === 0 && range.end === filmLength(cut)
  const within = (item: { start: number; frames: number }) => item.start < range.end && endOf(item) > range.start
  const byShot = Map.groupBy(clips, (clip) => clip.shotId)
  const ordered = new Map(shots.map((shot, i) => [shot.id, i]))
  const lines = new Map<string, { start: number; words: string; voice: boolean }[]>()
  const voiced = new Set<string>()
  function collect(item: { start: number; frames: number }, text: string | undefined, voice = false) {
    if (!within(item)) return
    const words = text && plain(text)
    const evidence = words && { start: item.start, words, voice }
    for (let at = Math.max(item.start, range.start); at < Math.min(endOf(item), range.end);) {
      const clip = clipAt(clips, at)
      if (!clip) break
      if (clip.shotId && voice) voiced.add(clip.shotId)
      if (clip.shotId && evidence) {
        const row = lines.get(clip.shotId)
        if (!row) lines.set(clip.shotId, [evidence])
        else if (row.at(-1) !== evidence) row.push(evidence)
      }
      at = endOf(clip)
    }
  }
  if (!cut.muted.includes('captions')) {
    for (const cue of captionLines(cut)) {
      if (!within(cue)) continue
      collect(cue, cue.text)
      const text = plain(cue.text)
      const units = text.length - ((text.match(/\p{Script=Latin}/gu)?.length ?? 0) * 2) / 3
      if (units * fps > cue.frames * 8)
        findings.push({
          code: 'sync',
          frame: Math.max(cue.start, range.start),
          item: cue.id,
          text: `字幕在 ${cue.frames} 帧内显示 ${text.length} 字，建议拆句或延长阅读时间。`,
        })
    }
  }
  if (audible(cut, 'dialogue')) {
    for (const clip of clips) if (clip.shotId && within(clip) && clip.source?.kind === 'video' && hasGain(clip)) voiced.add(clip.shotId)
    for (const sound of cut.sounds) if (sound.track === 'dialogue' && hasGain(sound)) collect(sound, sound.transcript, true)
  }
  if (!shots.length) {
    if (full && script.trim()) findings.push({ code: 'story', frame: 0, text: '已有剧本但没有分镜，请先拆分镜头并核对成片覆盖。' })
    else notices.push('没有分镜，未核对剧本与镜头覆盖。')
    return
  }
  if (full) notices.push(`主画面已关联 ${shots.filter(({ id }) => byShot.has(id)).length} / ${shots.length} 个分镜；素材可用性另行检查。`)
  const anchors: (FilmRange & { frame: number })[] = []
  let previous = -1
  for (const clip of clips) {
    if (!within(clip)) continue
    const index = clip.shotId && ordered.get(clip.shotId)
    if (typeof index !== 'number') continue
    if (index < previous)
      findings.push({
        code: 'story',
        frame: Math.max(clip.start, range.start),
        item: clip.id,
        text: `第 ${previous + 1} 镜后接回第 ${index + 1} 镜，请确认是否有意调整叙事顺序。`,
      })
    previous = index
  }

  // An omitted run has no picture of its own. Pin it to the following shot, or the last frame at the tail.
  let omitted = 0
  function flush(next: number, frame: number) {
    if (!omitted) return
    findings.push({
      code: 'story',
      frame,
      text: `分镜第 ${next - omitted + 1}${omitted === 1 ? '' : ` 至 ${next}`} 镜未出现在主画面，请补入或确认有意略去。`,
    })
    omitted = 0
  }
  let cursor = 0
  const last = Math.max(0, range.end - 1)
  for (const [index, shot] of shots.entries()) {
    const group = byShot.get(shot.id)
    const clip = group?.find(within)
    const frame = clip ? Math.max(range.start, clip.start) : last
    if (full) {
      if (clip) flush(index, frame)
      else omitted++
    }
    if (!clip && !full) continue
    const issues: string[] = []
    if (shot.anchor && (shot.anchor.end > script.length || script.slice(shot.anchor.start, shot.anchor.end) !== shot.source))
      issues.push('原文定位已失效，请重新关联剧本')
    else if (full && says(shot.source.trim())) {
      const start = shot.anchor?.start ?? script.indexOf(shot.source, cursor)
      if (start >= 0) {
        const end = start + shot.source.length
        anchors.push({ start, end, frame })
        cursor = end
      } else if (script.trim() && !script.includes(shot.source)) issues.push('剧本中未找到所引原文，请核对改稿')
    }
    if (!says(shot.action.trim())) issues.push('缺少动作或画面描述')
    if (clip && group && group[0]!.start >= range.start && endOf(group.at(-1)!) <= range.end) {
      const frames = group.reduce((n, part) => n + part.frames, 0)
      const seconds = readSeconds(shot.duration)
      if (!seconds && says(shot.duration.trim())) issues.push('分镜时长无法识别')
      if (seconds) {
        const planned = Math.max(1, Math.round(seconds * fps))
        if (Math.abs(frames - planned) > (shot.held ? 0 : Math.max(fps / 2, planned / 4)))
          issues.push(`分镜 ${planned} 帧、剪辑 ${frames} 帧，请核对节奏`)
      }
      const spoken = wordsIn(shot.sound)
      const recorded = lines.get(shot.id)
      if (spoken.length && recorded) {
        // Storage order follows edits. An overlapping transcript must not interrupt a sentence split across captions.
        let captions = ''
        let transcript = ''
        for (const line of recorded.sort((a, b) => a.start - b.start)) {
          if (line.voice) transcript += line.words
          else captions += line.words
        }
        if (
          spoken.some((words) => {
            const expected = plain(words)
            return !captions.includes(expected) && !transcript.includes(expected)
          })
        )
          issues.push('分镜对白与当前字幕或转写未完全对应，请核对漏句、改词或译文')
      } else if (spoken.length && !voiced.has(shot.id)) issues.push('分镜有对白，但没有对应的视频原声、对白轨或字幕，请核对配音')
    }
    if (issues.length)
      findings.push({ code: 'story', frame, ...(clip && { item: clip.id }), text: `第 ${index + 1} 镜：${issues.join('；')}。` })
  }
  flush(shots.length, last)
  if (!full) return
  if (!script.trim()) {
    notices.push('没有剧本原文，仅核对分镜和剪辑。')
    return
  }
  // Two shots may deliberately share one passage. Check the union, not a sum of quoted lengths.
  let covered = 0
  const gap = (end: number, frame: number) => {
    if (end > covered && /[\p{L}\p{N}]/u.test(script.slice(covered, end)))
      findings.push({ code: 'story', frame, text: `剧本第 ${covered + 1} 至 ${end} 字符没有对应分镜原文，请确认是否需要补镜或关联。` })
  }
  for (const anchor of anchors.sort((a, b) => a.start - b.start)) {
    gap(anchor.start, anchor.frame)
    covered = Math.max(covered, anchor.end)
  }
  gap(script.length, last)
}
