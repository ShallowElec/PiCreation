/** An edit owns its source ranges. Changing a canvas selection never changes a cut. */
import { z } from 'zod'
import { MEDIA_ID } from './image'

const id = z.string().min(1).max(256)
const frame = z.int().min(0).max(10_000_000)
const length = frame.positive()
const gain = z.number().min(0).max(4)
const speed = z.number().min(0.1).max(8)
const asset = z.string().regex(MEDIA_ID)

export const sourceSchema = z.strictObject({
  asset,
  kind: z.enum(['image', 'video', 'audio']),
  duration: z.number().positive().optional(),
  poster: asset.optional(),
  width: z.int().positive().optional(),
  height: z.int().positive().optional(),
  nodeId: id.optional(),
  name: z.string(),
})
export type FilmSource = z.infer<typeof sourceSchema>

export const audioTracks = ['dialogue', 'ambience', 'effects', 'music'] as const
export const tracks = ['picture', 'captions', ...audioTracks] as const
export type Track = (typeof tracks)[number]
const trackSchema = z.enum(tracks)
const windowFields = { id, start: frame, frames: length }

// Frames are measured at the cut's fps, including in-points. Source durations retain their original seconds.
export const clipSchema = z.strictObject({
  id,
  shotId: id.optional(),
  name: z.string(),
  source: sourceSchema.optional(),
  inFrame: frame,
  frames: length,
  speed,
  fit: z.enum(['contain', 'cover']),
  zoom: z.number().min(1).max(4).optional(),
  panX: z.number().min(-1).max(1).optional(),
  panY: z.number().min(-1).max(1).optional(),
  transition: z.enum(['cut', 'fade', 'dissolve']),
  transitionFrames: frame,
  volume: gain,
  excluded: z.boolean().optional(),
})
export type FilmClip = z.infer<typeof clipSchema>

const soundSchema = z.strictObject({
  ...windowFields,
  track: z.enum(audioTracks),
  source: sourceSchema,
  inFrame: frame,
  /** 1 when absent. */
  speed: speed.optional(),
  volume: gain,
  fadeIn: frame,
  fadeOut: frame,
  linkedClip: id.optional(),
  transcript: z.string().optional(),
})
export type SoundClip = z.infer<typeof soundSchema>

const captionSchema = z.strictObject({
  ...windowFields,
  text: z.string(),
  soundId: id.optional(),
  review: z.boolean().optional(),
})
export type Caption = z.infer<typeof captionSchema>

const cutFields = {
  name: z.string().trim().min(1).max(128),
  fps: z.int().min(1).max(120),
  width: z.int().min(16).max(7680).multipleOf(2),
  height: z.int().min(16).max(7680).multipleOf(2),
  clips: z.array(clipSchema),
  sounds: z.array(soundSchema),
  captions: z.array(captionSchema),
  locked: z.array(trackSchema),
  muted: z.array(trackSchema),
  solo: z.array(trackSchema),
  sync: z.array(trackSchema),
  language: z.string().optional(),
  captionSize: z.number().min(1).max(15).optional(),
}
const distinct = (cut: Record<'clips' | 'sounds' | 'captions', { id: string }[]>) => {
  const ids = [...cut.clips, ...cut.sounds, ...cut.captions].map((item) => item.id)
  return new Set(ids).size === ids.length
}
const REPEATED = '时间线片段重复'
export const cutSchema = z.strictObject({ id, ...cutFields }).refine(distinct, REPEATED)
/**
 * A place in a cut as a record holds it: a frame of one of its clips, which stays on that clip when an undo changes the
 * picture before it, or a frame of the cut. The clip and the frame are one value, as an undo of either alone would join it
 * with somebody else's other.
 */
const place = z.union([frame, z.tuple([id, frame])])
export type CutPlace = z.infer<typeof place>
/**
 * What a cut's record holds: its id is the record's own, and `created` keeps its place among the episode's cuts. A sound or
 * a caption on a track in `sync` starts at a place on a clip.
 */
export const cutRecordSchema = z
  .strictObject({
    ...cutFields,
    sounds: z.array(soundSchema.extend({ start: place })),
    captions: z.array(captionSchema.extend({ start: place })),
    created: z.int().nonnegative(),
  })
  .refine(distinct, REPEATED)
  .refine(({ clips, sounds, captions }) => {
    const ids = new Set(clips.map((clip) => clip.id))
    return [...sounds, ...captions].every((item) => typeof item.start === 'number' || ids.has(item.start[0]))
  }, '找不到画面片段')
export type CutRecord = z.infer<typeof cutRecordSchema>
export type Cut = z.infer<typeof cutSchema>

export function emptyCut(id: string, name = '剪辑 1'): Cut {
  return {
    id,
    name,
    fps: 24,
    width: 1920,
    height: 1080,
    clips: [],
    sounds: [],
    captions: [],
    locked: [],
    muted: [],
    solo: [],
    sync: ['captions', 'dialogue', 'effects'],
  }
}

export function pictureLength(cut: Cut): number {
  return cut.clips.reduce((end, clip) => end + (clip.excluded ? 0 : clip.frames), 0)
}

/** The part of its file a clip or a sound plays. */
export type SourceWindow = Pick<SoundClip, 'inFrame' | 'frames' | 'speed'> & { source?: FilmSource }

/** How far into its file a clip or a sound goes. */
export function sourceEnd({ inFrame, frames, speed = 1 }: SourceWindow): number {
  return inFrame + frames * speed
}

/** Whether its file is long enough for a clip or a sound, give or take a sample; one of unknown length is. */
export function fitsSource(item: SourceWindow, fps: number): boolean {
  return item.source?.duration === undefined || sourceEnd(item) / fps <= item.source.duration + 1 / 48_000
}

/** A dip-to-black transition cannot consume more than half of either adjacent picture. */
export function fadeFrames(clip: FilmClip | undefined, previous?: FilmClip): number {
  if (!clip) return 0
  if (clip.transition !== 'fade') return 0
  return Math.min(clip.transitionFrames, Math.floor(clip.frames / 2), previous ? Math.floor(previous.frames / 2) : Infinity)
}

export function audible(cut: Cut, track: Track): boolean {
  return !cut.muted.includes(track) && (!cut.solo.length || cut.solo.includes(track))
}
