/** The links that can be followed without asking. Neither a common word nor a shared point in time is a link. */
import { equal, type ProjectDocument } from '@picreation/core'
import type { VoiceCue } from './filmCreation'
import { storyboardCues, storyboardLines } from './creationVoice'
import type { Episode, Film } from './film'
import { followCut } from './followCut'
import type { Offering } from './image'
import { linesOf } from './shotLength'
import type { StoryDraft, StoryShot } from './story'
import { boardEstimate, clipAt, endOf, laidOut, type Cut, type PlayedClip } from './timeline'

type Span = NonNullable<StoryShot['anchor']>

/** A line split may quote identical lines more than once. Never choose the first occurrence for either shot. */
function manuscript(script: string) {
  const spans = new Map<string, Span | null>()
  let at = 0
  for (const raw of script.split('\n')) {
    const line = raw.trim()
    const start = at + raw.indexOf(line)
    if (line) spans.set(line, spans.has(line) ? null : { start, end: start + line.length })
    at += raw.length + 1
  }
  return spans
}

/** One contiguous change in UTF-16 offsets, the clock of a script selection. */
function splice(before: string, after: string) {
  let start = 0
  while (start < before.length && before[start] === after[start]) start++
  let end = before.length
  const delta = after.length - end
  while (end > start && end + delta > start && before[end - 1] === after[end + delta - 1]) end--
  return { start, end, delta, multiline: /[\r\n]/u.test(before.slice(start, end) + after.slice(start, end + delta)) }
}

/**
 * A multiline splice can end inside a repeated phrase. If the unchanged prefix of that line and the common suffix
 * put the same quote at different columns, neither tells us which copy moved. Leave its saved anchor alone.
 */
function ambiguousShift(before: string, after: string, { start, end }: Span, delta: number): boolean {
  const was = before.lastIndexOf('\n', start - 1) + 1
  const now = after.lastIndexOf('\n', start + delta - 1) + 1
  if (was + delta === now) return false
  return after.startsWith(before.slice(was, end), now) || before.startsWith(after.slice(now, end + delta), was)
}

/** Match the entire spoken part of one line. Keep the original speaker, punctuation around the name and acting notes. */
function spokenEdit(sound: string, was: string, now: string) {
  const [old] = linesOf(was.trim())
  const [next] = linesOf(now.trim())
  if (old?.speaker !== next?.speaker) return sound
  const from = old?.words ?? was.trim()
  const to = next?.words ?? now.trim()
  if (!from || !to || from === to) return sound
  const lines = sound.split('\n')
  const matched = lines.flatMap((line, i) => {
    const [spoken] = linesOf(line.trim())
    return spoken?.words === from && (!old || old.speaker === spoken.speaker) ? i : []
  })
  if (matched.length !== 1) return sound
  const index = matched[0]!
  const line = lines[index]!
  const at = line.lastIndexOf(from)
  lines[index] = line.slice(0, at) + to + line.slice(at + from.length)
  return lines.join('\n')
}

function followQuote(
  before: StoryShot,
  shot: StoryShot,
  story: StoryDraft,
  script: string,
  edit: ReturnType<typeof splice>,
  shared: boolean,
) {
  const { anchor, source } = before
  if (!anchor || !source || source !== shot.source || !equal(anchor, shot.anchor)) return shot
  const { start, end } = anchor
  if (end > story.script.length || story.script.slice(start, end) !== source) return shot
  const insertion = edit.start === edit.end && !edit.multiline
  // A word appended at the end of a quoted line belongs to it. A new line before the quote only moves its anchor.
  const atStart = insertion && edit.start === start && (!start || story.script[start - 1] === '\n')
  const atEnd = insertion && edit.start === end && (end === story.script.length || /[\r\n]/u.test(story.script[end]!))
  if (edit.end <= start && !atStart) {
    if (!edit.delta || (edit.multiline && ambiguousShift(story.script, script, anchor, edit.delta))) return shot
    return { ...shot, anchor: { start: start + edit.delta, end: end + edit.delta } }
  }
  if (shared || (edit.start >= end && !atEnd) || edit.start < start || edit.end > end || edit.multiline) return shot
  const text = script.slice(start, end + edit.delta)
  if (!text.trim()) return shot
  const row = source.slice(0, edit.start - start).split('\n').length - 1
  const old = source.split('\n')[row]!
  const line = text.split('\n')[row]!
  return {
    ...shot,
    anchor: { start, end: end + edit.delta },
    source: text,
    ...(shot.action === source && before.action === source && { action: text }),
    ...(shot.sound === before.sound && { sound: spokenEdit(shot.sound, old, line) }),
  }
}

/** Each contiguous occurrence of a shot has its own cues. An absolute subtitle may fall over it, but does not follow it. */
export function dialogueLayout(cut: Cut, episode: Episode) {
  const layout = laidOut(cut)
  const playing = [...layout.clips.values()].filter((clip) => !clip.excluded)
  const board = storyboardCues(playing, episode, false)
  const blocks = new Map<string, Map<string, VoiceCue | null>>()
  let group = new Map<string, VoiceCue | null>()
  for (const [i, clip] of playing.entries()) {
    if (clip.shotId !== playing[i - 1]?.shotId) group = new Map()
    blocks.set(clip.id, group)
  }
  for (const cue of board) {
    const block = blocks.get(clipAt(playing, cue.start)!.id)!
    block.set(cue.text, block.has(cue.text) ? null : cue)
  }
  const picture = (id: string | undefined, frame: number) => (id ? layout.clips.get(id) : clipAt(playing, frame))
  const captions = [...layout.captions.values()].flatMap(({ item, drawn, played }) => {
    if (item.lane) return []
    const anchor = typeof item.start === 'number' ? undefined : item.start[0]
    const sound = layout.sounds.get(item.soundId ?? anchor ?? '')?.item
    const owner = sound ? (typeof sound.start === 'number' ? undefined : sound.start[0]) : anchor
    const clip = picture(owner, drawn.start)
    const linked = !!owner && !!anchor && (sound ? anchor === sound.id && item.soundId === sound.id : !item.soundId)
    const locked = !!(
      cut.locked.includes('captions') ||
      clip?.protected ||
      clip?.template ||
      item.template ||
      (sound && (sound.template || cut.locked.includes(sound.track)))
    )
    const cue = clip && blocks.get(clip.id)?.get(item.text)
    // Imports also get a sync anchor and a review flag. Only board estimates can follow a rewrite, and never after word alignment.
    const generated = !!(
      played &&
      linked &&
      boardEstimate(item) &&
      !item.timings &&
      !item.group &&
      !item.template &&
      (!sound || sound.track === 'dialogue') &&
      cue &&
      clip &&
      drawn.start < endOf(clip) &&
      endOf(drawn) > clip.start
    )
    return [{ item, drawn, played, clip, sound, linked, locked, cue, generated }]
  })
  // A split or alternate translation may reproduce the same words twice. Do not guess which one is the original.
  const claims = Map.groupBy(captions, (row) => row.cue)
  for (const row of captions) if (row.generated && claims.get(row.cue)!.length !== 1) row.generated = false
  return { ...layout, playing, board, dialogue: captions, picture }
}

export function voicePicture(layout: ReturnType<typeof dialogueLayout>, id: string): PlayedClip | undefined {
  const sound = layout.sounds.get(id)
  if (!sound) return
  const { start } = sound.item
  return layout.picture(typeof start === 'number' ? undefined : start[0], sound.drawn.start)
}

/** Only an unambiguous change of words, not a new speaker, deletion, merge or reorder. */
function lineEdit(before: StoryShot, shot: StoryShot) {
  if (before.sound === shot.sound) return
  const was = storyboardLines(before.sound)
  const next = storyboardLines(shot.sound)
  if (was.length !== next.length) return
  let changed = -1
  for (const [i, line] of was.entries()) {
    if (line.speaker !== next[i]!.speaker) return
    if (line.text === next[i]!.text) continue
    if (changed !== -1) return
    changed = i
  }
  if (changed === -1) return
  const from = was[changed]!.text
  const to = next[changed]!.text
  if (was.some((line, i) => i !== changed && (line.text === from || line.text === to))) return
  return { from, to }
}

function syncEpisode(doc: ProjectDocument, before: Episode, episode: Episode, offering: Offering): Episode {
  const { script } = episode.story
  const previous = new Map(before.story.shots.map((shot) => [shot.id, shot]))
  const edit = script !== before.story.script ? splice(before.story.script, script) : undefined
  // Two shots may quote the same passage. Editing that passage does not say which one performs the new dialogue.
  const shared =
    !!edit &&
    before.story.shots.filter(
      ({ anchor, source }) =>
        anchor && anchor.start <= edit.start && edit.end <= anchor.end && before.story.script.slice(anchor.start, anchor.end) === source,
    ).length > 1
  let quotes: ReturnType<typeof manuscript> | undefined
  const changes = new Map<string, { from: string; to: string }>()
  const shots = episode.story.shots.map((shot) => {
    const was = previous.get(shot.id)
    if (!was) {
      if (shot.anchor || !shot.source || shot.source !== shot.action || !script) return shot
      const anchor = (quotes ??= manuscript(script)).get(shot.source)
      return anchor ? { ...shot, anchor } : shot
    }
    const next = edit ? followQuote(was, shot, before.story, script, edit, shared) : shot
    const change = lineEdit(was, next)
    if (change) changes.set(shot.id, change)
    return next
  })
  const story = shots.some((shot, i) => shot !== episode.story.shots[i]) ? { ...episode.story, shots } : episode.story
  const cuts = changes.size
    ? episode.cuts.map((stored) => {
        if (
          !stored.captions.length ||
          stored.locked.includes('captions') ||
          !stored.clips.some((clip) => clip.shotId && changes.has(clip.shotId))
        )
          return stored
        const original = before.cuts.find((cut) => cut.id === stored.id)
        if (!original || !equal(original, stored)) return stored
        const layout = dialogueLayout(followCut(doc, before, original, offering), before)
        const updates = new Map<string, string>()
        for (const { item, clip, generated, locked } of layout.dialogue) {
          const change = clip?.shotId && changes.get(clip.shotId)
          if (change && generated && !locked && item.text === change.from) updates.set(item.id, change.to)
        }
        if (!updates.size) return stored
        const captions = stored.captions.map((caption) => {
          const text = updates.get(caption.id)
          return text ? { ...caption, text } : caption
        })
        return { ...stored, captions }
      })
    : episode.cuts
  return story === episode.story && cuts.every((cut, i) => cut === episode.cuts[i]) ? episode : { ...episode, story, cuts }
}

/** Project the same non-destructive change for the editor, a preview and the writer. Audio and its transcript are evidence. */
export function syncDialogue<F extends Film>(doc: ProjectDocument, from: Film, to: F, offering: Offering): F {
  let changed = false
  const episodes = to.episodes.map((episode) => {
    const was = from.episodes.find(({ id }) => id === episode.id)
    if (!was || was.story === episode.story) return episode
    const next = syncEpisode(doc, was, episode, offering)
    if (next !== episode) changed = true
    return next
  })
  return changed ? { ...to, episodes } : to
}
