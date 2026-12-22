/** An edit owns its source ranges. Changing a canvas selection never changes a cut. */
import { z } from 'zod'
import { MEDIA_ID } from './image'

const id = z.string().min(1).max(256)
const frame = z.int().min(0).max(10_000_000)
const length = frame.positive()
/** Frames to either side of something. */
const offset = z.int().min(-10_000_000).max(10_000_000)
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

/**
 * Where a sound or a caption begins: so many frames after a clip does, or a caption after a sound, and before it when
 * negative; it then goes wherever that one goes, whatever moves it. A number alone is a frame of the cut. The id and the
 * frames are one value, as an undo of either alone would join it with somebody else's other.
 */
const place = z.union([frame, z.tuple([id, offset])])
export type CutPlace = z.infer<typeof place>
/** The place `frames` after `start`, on the same item. */
export const placeAfter = (start: CutPlace, frames: number): CutPlace =>
  typeof start === 'number' ? Math.max(0, start + frames) : [start[0], start[1] + frames]
const windowFields = { id, start: place, frames: length }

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
  /**
   * What it plays, from which frame of that and how fast, 1 when it does not say. A clip's own sound has none of the three:
   * it plays its clip's file in step with the picture. An in-point before the file only means that less is heard.
   */
  source: sourceSchema.optional(),
  inFrame: offset.optional(),
  speed: speed.optional(),
  volume: gain,
  fadeIn: frame,
  fadeOut: frame,
  /** Whether it belongs to the clip it stands on. */
  linked: z.literal(true).optional(),
  /**
   * Whether its start or its end lies at the clip's own, outside the clip, or where a sound of the clip beside it goes on, only
   * because an edit of the clip has put it there. It stays with its words, unlike a person's J- or L-cut, and as a start it is
   * not heard before the clip.
   */
  looseStart: z.literal(true).optional(),
  looseEnd: z.literal(true).optional(),
  transcript: z.string().optional(),
})
export type SoundClip = z.infer<typeof soundSchema>
/** How many of its first frames a sound leaves out, waiting for its clip to begin. */
export const waits = ({ looseStart, start }: SoundClip) => (looseStart && typeof start !== 'number' ? Math.max(0, -start[1]) : 0)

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
type Items = z.infer<z.ZodObject<Pick<typeof cutFields, 'clips' | 'sounds' | 'captions'>>>
const checked = <T extends z.ZodType<Items>>(cut: T): T =>
  cut
    .refine(({ clips, sounds, captions }) => {
      const ids = [...clips, ...sounds, ...captions].map((item) => item.id)
      return new Set(ids).size === ids.length
    }, '时间线片段重复')
    .refine(({ clips, sounds, captions }) => {
      const on = (items: { id: string }[]) => {
        const ids = new Set(items.map((item) => item.id))
        return ({ start }: { start: CutPlace }) => typeof start === 'number' || ids.has(start[0])
      }
      return sounds.every(on(clips)) && captions.every(on([...clips, ...sounds]))
    }, '找不到所在片段')
    .refine(
      ({ sounds }) =>
        sounds.every(({ source, inFrame, linked, start }) => (source ? inFrame !== undefined : linked && typeof start !== 'number')),
      '声音缺少素材',
    )
/** A cut as it is stored and edited. Nothing in it is worked out from the rest: `playedCut` does that. */
export const cutSchema = checked(z.strictObject({ id, ...cutFields }))
export type Cut = z.infer<typeof cutSchema>
/** What a cut's record holds: its id is the record's own, and `created` keeps its place among the episode's cuts. */
export const cutRecordSchema = checked(z.strictObject({ ...cutFields, created: z.int().nonnegative() }))
export type CutRecord = z.infer<typeof cutRecordSchema>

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

export function pictureLength(cut: Pick<Cut, 'clips'>): number {
  return cut.clips.reduce((end, clip) => end + (clip.excluded ? 0 : clip.frames), 0)
}

/** The part of its file a clip or a sound plays. */
export interface SourceWindow {
  source?: FilmSource
  inFrame: number
  frames: number
  speed?: number
}

/** How far into its file a clip or a sound goes. */
export function sourceEnd({ inFrame, frames, speed = 1 }: SourceWindow): number {
  return inFrame + frames * speed
}

/** For how many frames of the cut its file goes on from the in-point, give or take a sample. A still never ends. */
export function framesLeft({ source, inFrame, speed = 1 }: Omit<SourceWindow, 'frames'>, fps: number): number {
  if (source?.duration === undefined || source.kind === 'image') return Infinity
  return Math.floor(((source.duration + 1 / 48_000) * fps - inFrame) / speed)
}

/** Whether its file is long enough for a clip or a sound; one of unknown length is. */
export function fitsSource(item: SourceWindow, fps: number): boolean {
  return item.frames <= framesLeft(item, fps)
}

/**
 * The frame of its file that a clip or a sound has reached `frames` after it began. Rounded down, so that two halves need
 * no more of the file than the whole did. A place such as 25 × 1.16 comes out a hair below its frame.
 */
export function inPointAfter({ inFrame, speed = 1 }: Pick<SourceWindow, 'inFrame' | 'speed'>, frames: number): number {
  return inFrame + Math.floor(frames * speed + 1e-6)
}

export type PlayedClip = FilmClip & { start: number }
export type PlayedSound = Omit<SoundClip, 'start' | 'source' | 'inFrame' | 'speed'> & {
  start: number
  source: FilmSource
  inFrame: number
  speed: number
}
export type PlayedCaption = Omit<Caption, 'start'> & { start: number }
/** A cut as it is played: every item at its frame of the cut, every sound with its file, and only what is seen or heard. */
export interface PlayedCut extends Omit<Cut, 'clips' | 'sounds' | 'captions' | 'locked' | 'sync'> {
  clips: PlayedClip[]
  sounds: PlayedSound[]
  captions: PlayedCaption[]
}

/** A sound in the timeline. One that is not heard may have nothing to play, as a clip's own has while the clip is a still. */
export type DrawnSound = Omit<PlayedSound, 'source'> & { source?: FilmSource }
interface Laid<Item, Played, Drawn = Played> {
  item: Item
  /** The frame its place asks for, which may lie before the cut begins. */
  start: number
  /** What is seen or heard of it, if anything is. */
  played: Played | undefined
  /** It where the timeline shows it, also when it is left out. */
  drawn: Drawn
}

/** Every item of `cut` by its id, with where it begins. The one place where starts, files and in-points are worked out. */
export function laidOut(cut: Cut) {
  const clips = new Map<string, PlayedClip>()
  const sounds = new Map<string, Laid<SoundClip, PlayedSound, DrawnSound>>()
  const captions = new Map<string, Laid<Caption, PlayedCaption>>()
  let end = 0
  for (const clip of cut.clips) {
    clips.set(clip.id, { ...clip, start: end })
    if (!clip.excluded) end += clip.frames
  }
  const at = (place: CutPlace, frames: number, linked = false) => {
    if (typeof place === 'number') return { start: place, out: false }
    const [id, after] = place
    const sound = sounds.get(id)
    if (sound) return { start: sound.start + after, out: !sound.played }
    const clip = clips.get(id)!
    // With a clip that is left out goes what is linked to it or ends by its end. What goes on starts where the clip was.
    const out = clip.excluded === true && (linked || after + frames <= clip.frames)
    return { start: clip.start + (clip.excluded && !out ? Math.max(0, after - clip.frames) : after), out }
  }
  /** What a sound plays, from the frame `after` of what counts from the in-point: a clip's own sound of its clip. */
  const file = ({ source, inFrame = 0, speed = 1, start }: SoundClip) => {
    if (source || typeof start === 'number') return { source, inFrame, speed, after: 0 }
    const clip = clips.get(start[0])!
    const video = clip.source?.kind === 'video' ? clip.source : undefined
    return { source: video, inFrame: clip.inFrame, speed: clip.speed, after: start[1] }
  }
  for (const item of cut.sounds) {
    const { start, out } = at(item.start, item.frames, item.linked)
    const { source, after, ...from } = file(item)
    // Nothing is heard before the cut begins, or before the file does. A loose start waits for its clip.
    const first = after + Math.max(0, -start, waits(item), Math.ceil((-from.inFrame - 1e-6) / from.speed) - after)
    const inFrame = inPointAfter(from, first)
    const frames = Math.min(item.frames - (first - after), framesLeft({ source, ...from, inFrame }, cut.fps))
    const heard = { ...item, source, inFrame, speed: from.speed, start: start + first - after, frames }
    const drawn = frames > 0 ? heard : { ...heard, start: Math.max(0, start), frames: item.frames }
    sounds.set(item.id, { item, start, drawn, played: source && !out && frames > 0 ? { ...heard, source } : undefined })
  }
  for (const item of cut.captions) {
    const { start, out } = at(item.start, item.frames)
    const sound = item.soundId === undefined ? undefined : sounds.get(item.soundId)
    const frames = item.frames + Math.min(0, start)
    const drawn = { ...item, start: Math.max(0, start), frames: frames > 0 ? frames : item.frames }
    captions.set(item.id, { item, start, drawn, played: !out && (!sound || sound.played) && frames > 0 ? drawn : undefined })
  }
  return { clips, sounds, captions }
}

/** `cut` as it is played. The monitor, the check and the export all start from this. */
export function playedCut(cut: Cut): PlayedCut {
  const { locked: _locked, sync: _sync, ...rest } = cut
  const { clips, sounds, captions } = laidOut(cut)
  return {
    ...rest,
    clips: [...clips.values()].filter((clip) => !clip.excluded),
    sounds: [...sounds.values()].flatMap(({ played }) => played ?? []),
    captions: [...captions.values()].flatMap(({ played }) => played ?? []),
  }
}

/**
 * `cut` with each sound and caption at the place it follows from now on, which changes nothing of what is played. A linked
 * sound stays on its clip. While captions are in `sync`, one that belongs to a sound stands on that. Anything else on a
 * track in `sync` stands on the clip it begins over, or on the last one when it begins after that; what is left, and all
 * of it while no clip is played, at a frame of the cut. What is left out keeps its place, to be back there with its clip.
 */
export function settled(cut: Cut): Cut {
  const { clips, sounds, captions } = laidOut(cut)
  const playing = [...clips.values()].filter((clip) => !clip.excluded)
  const over = (start: number, track: Track): CutPlace => {
    const clip = cut.sync.includes(track) ? (playing.find((c) => start < c.start + c.frames) ?? playing.at(-1)) : undefined
    return clip ? [clip.id, start - clip.start] : start
  }
  const keeps = ({ item: { start: place }, start, played }: Laid<SoundClip | Caption, unknown>) =>
    !played || start < 0 || (typeof place !== 'number' && clips.get(place[0])?.excluded)
  return {
    ...cut,
    sounds: [...sounds.values()].map((laid) => {
      const { linked, speed = 1, ...rest } = laid.item
      const item = speed === 1 ? rest : { ...rest, speed }
      if (linked && typeof item.start !== 'number') return { ...item, linked }
      return keeps(laid) ? item : { ...item, start: over(laid.start, item.track) }
    }),
    captions: [...captions.values()].map((laid) => {
      const { item, start } = laid
      if (keeps(laid)) return item
      const sound = cut.sync.includes('captions') && item.soundId !== undefined ? sounds.get(item.soundId) : undefined
      return { ...item, start: sound ? [sound.item.id, start - sound.start] : over(start, 'captions') }
    }),
  }
}

/** A dip-to-black transition cannot consume more than half of either adjacent picture. */
export function fadeFrames(clip: FilmClip | undefined, previous?: FilmClip): number {
  if (!clip) return 0
  if (clip.transition !== 'fade') return 0
  return Math.min(clip.transitionFrames, Math.floor(clip.frames / 2), previous ? Math.floor(previous.frames / 2) : Infinity)
}

export function audible(cut: Pick<Cut, 'muted' | 'solo'>, track: Track): boolean {
  return !cut.muted.includes(track) && (!cut.solo.length || cut.solo.includes(track))
}
