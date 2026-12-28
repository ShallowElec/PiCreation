import { equal } from '@picreation/core'
import { finishEdit, lockText } from './editCut'
import type { Episode } from './film'
import { rippleChapters } from './filmClocks'
import { variantSchema, type Variant } from './finish'
import { storedCut } from './followCut'
import { setKey } from './motion'
import { endOf, firstTransition, framesLeft, pictureLength, playedCut, settled, type Cut, type FilmClip } from './timeline'

type Pace = Variant['pace']

/** Unknown video duration is not permission to extend it or to borrow handles for a transition. */
function available(clip: FilmClip, fps: number) {
  if (!clip.source || clip.source.kind === 'audio') throw new Error(`请先为镜头「${clip.name || clip.id}」补齐画面`)
  if (clip.source.kind === 'video' && clip.source.duration === undefined) return clip.frames
  return Math.min(10_000_000, framesLeft(clip, fps))
}

function constraints(cut: Cut) {
  const anchored = new Set<string>()
  for (const track of [cut.sounds, cut.captions]) for (const item of track) if (typeof item.start !== 'number') anchored.add(item.start[0])
  const { clips, overlays, sounds, captions } = playedCut(cut)
  let covered = 0
  for (const track of [overlays ?? [], sounds, captions]) for (const item of track) covered = Math.max(covered, endOf(item))
  // A transition involving a protected picture must keep the same handles on both sides.
  for (let i = 1; i < clips.length; i++) {
    const left = clips[i - 1]!
    const right = clips[i]!
    if (right.transition === 'cut') continue
    if (left.protected) anchored.add(right.id)
    if (right.protected) anchored.add(left.id)
  }
  const slack = Math.max(0, pictureLength(cut) - covered)
  const shots = cut.clips.flatMap((clip) => {
    if (clip.excluded && !clip.protected) return []
    const capacity = clip.excluded ? clip.frames : available(clip, cut.fps)
    const free =
      !clip.protected &&
      !clip.group &&
      !anchored.has(clip.id) &&
      !clip.keyframes?.length &&
      !clip.master?.duck?.length &&
      !clip.spatial?.keys?.length
    if (capacity < 1) throw new Error(`镜头「${clip.name || clip.id}」没有可用的素材帧`)
    if (!free && capacity < clip.frames) throw new Error(`镜头「${clip.name || clip.id}」素材不足，请先处理停帧或关联片段`)
    return { clip, capacity, free }
  })
  return { shots, slack, fps: cut.fps }
}

function durationFactor(pace: Pace, index: number, count: number) {
  if (pace === 'calm') return 1.2
  if (pace === 'brisk') return 0.75
  // Leave a longer closing product shot after the commercial's quick opening beats.
  return index === count - 1 ? 1.1 : index % 2 ? 0.8 : 0.55
}

/** Keep every linked item on its original picture and frame. Between anchors, trade time among the free shots. */
function timings({ shots, slack, fps }: ReturnType<typeof constraints>, pace: Pace) {
  const lengths = new Map<string, number>()
  let run = 0
  let delta = 0
  for (let i = 0; i <= shots.length; i++) {
    const shot = shots[i]
    if (shot?.free) {
      const { clip, capacity } = shot
      const floor = Math.min(clip.frames, Math.max(2, Math.round(fps * 0.5)))
      const frames = Math.min(capacity, Math.max(floor, Math.round(clip.frames * durationFactor(pace, i, shots.length))))
      lengths.set(clip.id, frames)
      delta += frames - clip.frames
      continue
    }
    // End exactly at the next anchor. Only the final run may change the length, without creating a new black tail.
    let need = shot ? -delta : Math.max(0, -slack - delta)
    for (let j = i - 1; j >= run && need; j--) {
      const { clip, capacity } = shots[j]!
      const frames = lengths.get(clip.id)!
      const limit = Math.min(capacity, Math.round(clip.frames * 1.25))
      const change = need > 0 ? Math.min(limit - frames, need) : Math.max(Math.min(0, clip.frames - frames), need)
      lengths.set(clip.id, frames + change)
      need -= change
    }
    if (need) throw new Error('素材余量不足，无法在保留关联片段和受保护镜头的同时避免停帧')
    run = i + 1
    delta = 0
  }
  return lengths
}

/** An overlap needs real outgoing footage. A short dip uses just the adjacent pictures' own frames. */
function transition(clip: FilmClip, previous: FilmClip, fps: number, pace: Pace): Pick<FilmClip, 'transition' | 'transitionFrames'> {
  const spare = available(previous, fps) - previous.frames
  const kind = pace === 'brisk' ? 'cut' : spare < 2 ? 'fade' : pace === 'calm' ? 'dissolve' : 'push'
  const length = Math.ceil(fps * (pace === 'calm' ? 0.5 : 0.2))
  const frames = Math.min(firstTransition(kind, clip, fps, previous), kind === 'fade' ? Infinity : spare, length)
  return frames < 2 ? { transition: 'cut', transitionFrames: 0 } : { transition: kind, transitionFrames: frames }
}

function camera(clip: FilmClip, pace: Pace): FilmClip {
  if (clip.frames < 2) return clip
  if (clip.keyframes?.some((k) => k.scale !== undefined || k.x !== undefined || k.y !== undefined || k.rotation !== undefined)) return clip
  const base = clip.transform?.scale ?? 1
  const closer = Math.min(8, base * (pace === 'calm' ? 1.04 : pace === 'brisk' ? 1.08 : 1.16))
  if (closer === base) return clip
  const pull = pace === 'brisk'
  const end = pull ? Math.ceil((clip.frames - 1) / 3) : clip.frames - 1
  const keys = setKey(clip.keyframes, 0, { scale: pull ? closer : base }, pace === 'calm' ? 'smooth' : 'out')
  return { ...clip, keyframes: setKey(keys, end, { scale: pull ? base : closer }) }
}

function alternative(cut: Cut, pace: Pace, lengths: Map<string, number>): Cut {
  let previous: FilmClip | undefined
  let timed = cut
  let start = 0
  const clips = cut.clips.map((clip) => {
    if (clip.excluded) return clip
    let next = clip
    if (!clip.protected) {
      const frames = lengths.get(clip.id) ?? clip.frames
      if (frames !== clip.frames) {
        // Two duration changes can cancel at the next protected shot while moving the cut between them.
        timed = rippleChapters(timed, start, clip.frames, frames)
        next = { ...clip, frames }
      }
      if (previous && !previous.protected) next = { ...next, ...transition(next, previous, cut.fps, pace) }
      next = camera(next, pace)
    }
    start += next.frames
    previous = next
    return next
  })
  return finishEdit(cut, { ...timed, clips })
}

/** Build each alternative from the same visible edit. Saving the returned episode is a single undoable change. */
export function makeVariants(episode: Episode, cut: Cut, variants: Variant[], newId: () => string): Episode {
  if (cut.locked.includes('picture')) throw new Error(lockText('picture'))
  if (!variants.length || variants.length > 3) throw new Error('请选择一至三种不同的剪辑节奏')
  const before = settled(cut)
  const limits = constraints(before)
  const ids = new Set(episode.cuts.map((item) => item.id))
  const choices = new Set<Pace>()
  const pictures = [before.clips]
  const added = variants.map((variant) => {
    const result = variantSchema.safeParse(variant)
    if (!result.success) throw new Error('请选择剪辑节奏并填写版本名称（最多 128 个字）')
    const { name, pace } = result.data
    if (choices.has(pace)) throw new Error('请为各版本选择不同的剪辑节奏')
    choices.add(pace)
    const next = alternative(before, pace, timings(limits, pace))
    if (pictures.some((clips) => equal(clips, next.clips))) throw new Error(`「${name}」没有可调整的画面，请检查镜头保护、关键帧和素材时长`)
    pictures.push(next.clips)
    const id = newId()
    if (!id || id.length > 256 || ids.has(id)) throw new Error('剪辑版本 ID 无效或已存在')
    ids.add(id)
    return storedCut({ ...next, id, name })
  })
  return { ...episode, cuts: [...episode.cuts, ...added] }
}
