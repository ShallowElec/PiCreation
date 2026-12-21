import type { ProjectDocument } from '@picreation/core'
import { activeCut, type Episode } from '@picreation/kernel/shared/film'
import { kindOf, readImage, shownResult } from '@picreation/kernel/shared/image'
import type { StoryDraft, StoryShot } from '@picreation/kernel/shared/story'
import { cutSchema, type Cut, type FilmSource, type FilmClip } from '@picreation/kernel/shared/timeline'
import { randomId } from '../bridge'

/** References are guidance for a shot, never its approved image. Only a take or an actual canvas result can supply picture. */
function sourceFor(shot: StoryShot, episode: Episode, doc: ProjectDocument): FilmSource | undefined {
  const picked = episode.shots.find((s) => s.id === shot.id)?.selected
  if (picked) return episode.takes.find((t) => t.id === picked && t.shotId === shot.id)?.source
  for (const node of Object.values(doc.nodes)) {
    if (node.params['shotId'] !== shot.id) continue
    const params = readImage(node)
    const result = params && shownResult(params)
    if (!params || !result || kindOf(result) === 'audio') continue
    return {
      asset: result.asset,
      name: params.name,
      nodeId: node.id,
      kind: kindOf(result),
      ...('duration' in result && result.duration ? { duration: result.duration } : {}),
      ...('poster' in result && result.poster ? { poster: result.poster } : {}),
      width: result.width,
      height: result.height,
    }
  }
}

export function makePicture(fps: number, source?: FilmSource, shot?: StoryShot): FilmClip {
  const match = shot?.duration.trim().match(/^(\d+(?:\.\d+)?)\s*(?:秒|s)?$/i)
  const seconds = (match ? Number(match[1]) : 0) || source?.duration || 3
  const available = source?.duration ? Math.floor(source.duration * fps) : Infinity
  const frames = Math.max(1, Math.min(Math.round(seconds * fps), available))
  return {
    id: randomId(),
    ...(shot ? { shotId: shot.id } : {}),
    name: shot?.action || shot?.source || source?.name || '空镜头',
    ...(source ? { source } : {}),
    inFrame: 0,
    frames,
    speed: 1,
    fit: 'contain',
    transition: 'cut',
    transitionFrames: 0,
    volume: 1,
  }
}

/** Append only new shots. Timeline choices, trims and intentional exclusions are retained on every import. */
export function fromBoard(episode: Episode, story: StoryDraft, doc: ProjectDocument): Cut {
  const cut = activeCut(episode)
  if (cut.locked.includes('picture')) throw new Error('画面轨已锁定')
  const used = new Set(cut.clips.map((c) => c.shotId))
  const more = story.shots.filter((s) => !used.has(s.id)).map((s) => makePicture(cut.fps, sourceFor(s, episode, doc), s))
  if (!more.length) throw new Error(story.shots.length ? '镜头已在时间线中' : '请先添加分镜')
  return { ...cut, clips: [...cut.clips, ...more] }
}

export function changeRate(cut: Cut, fps: number): Cut {
  if (cut.fps === fps) return cut
  if (cut.locked.length) throw new Error('请先解锁轨道')
  const frames = (n: number) => Math.round((n * fps) / cut.fps)
  const window = (item: { start: number; frames: number }) => ({
    start: frames(item.start),
    frames: Math.max(1, frames(item.start + item.frames) - frames(item.start)),
  })
  // Round absolute boundaries, not shot lengths, so a long sequence doesn't accumulate rounding drift.
  let start = 0
  const clips = cut.clips.map((c) => {
    const duration = c.excluded ? Math.max(1, frames(c.frames)) : window({ start, frames: c.frames }).frames
    if (!c.excluded) start += c.frames
    return { ...c, frames: duration, inFrame: frames(c.inFrame), transitionFrames: frames(c.transitionFrames) }
  })
  return cutSchema.parse({
    ...cut,
    fps,
    clips,
    sounds: cut.sounds.map((s) => ({
      ...s,
      ...window(s),
      inFrame: frames(s.inFrame),
      fadeIn: frames(s.fadeIn),
      fadeOut: frames(s.fadeOut),
    })),
    captions: cut.captions.map((s) => ({ ...s, ...window(s) })),
  })
}

export function timecode(frame: number, fps: number) {
  const s = Math.floor(frame / fps)
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60, frame % fps].map((value) => String(value).padStart(2, '0')).join(':')
}
