/**
 * A cut and what is in it. As it is stored, a clip of a shot says nothing of what it plays (`StoredCut`); `followCut.ts`
 * works that out, and everything that plays, draws, edits or exports takes the cut it gives (`Cut`).
 */
import { z } from 'zod'
import { mediaAssetSchema, mediaKinds } from './media'

const id = z.string().min(1).max(256)
const frame = z.int().min(0).max(10_000_000)
const length = frame.positive()
/** Frames to either side of something. */
const offset = z.int().min(-10_000_000).max(10_000_000)
const gain = z.number().min(0).max(4)
const maxSpeed = 8
const speed = z.number().min(0.1).max(maxSpeed)
const { asset, duration, fps, poster, width, height } = mediaAssetSchema.shape

/** A source plays by asset even if its card is gone. A clip's timing and framing belong to the clip alone. */
export const sourceSchema = z.strictObject({
  asset,
  kind: z.enum(mediaKinds),
  duration,
  fps,
  poster,
  width: width.optional(),
  height: height.optional(),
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
const keeps = z.enum(['cut', 'picture', 'apart'])
/**
 * A longer place says that the sound belongs to the clip, and what its start keeps to when the clip is edited: its distance
 * from the `cut`, where the clip begins, as a J-cut does; or the frame of the `picture` it begins over. A person decides that by
 * where they put it. One that lies wholly `apart` from the clip stays as far before it, or, not negative, behind its end. Of the
 * clip's `own` sound it says that too, so that an undo beside somebody else's linking can't make it another clip's.
 */
const soundPlace = z.union([place, z.tuple([id, offset, keeps]), z.tuple([id, offset, keeps, z.literal('own')])])
type SoundPlace = z.infer<typeof soundPlace>
/** The place of a sound that belongs to a clip. */
export const tied = (start: SoundPlace) => (typeof start !== 'number' && start.length !== 2 ? start : undefined)
/** How many frames after its clip a sound begins that belongs to that. */
export const intoClip = ([, n, keeps]: NonNullable<ReturnType<typeof tied>>, clip: { frames: number }) =>
  keeps === 'apart' && n >= 0 ? n + clip.frames : n

// Frames are measured at the cut's fps, including in-points. Source durations retain their original seconds.
export const clipSchema = z.strictObject({
  id,
  shotId: id.optional(),
  name: z.string(),
  source: sourceSchema.optional(),
  /** It plays what its shot shows by now. One that does not keeps a version on purpose, or is no shot's. */
  follows: z.literal(true).optional(),
  inFrame: frame,
  /** The in-point it was trimmed to in each version of its shot, by the version's file. */
  trims: z.record(asset, frame).optional(),
  /** The in-point in a version it was not trimmed in; the beginning when it says none. */
  from: frame.optional(),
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

/**
 * A clip as its cut's record holds it. One of a shot has the shot's name, and without a `source` it follows the shot: what
 * it plays and from which frame is worked out from what the shot shows.
 */
const storedClipSchema = clipSchema.omit({ follows: true }).partial({ name: true, inFrame: true })
export type StoredClip = z.infer<typeof storedClipSchema> & { follows?: never }

const soundSchema = z.strictObject({
  id,
  start: soundPlace,
  /** None or fewer when an edit of its clip has left nothing of it, which comes back with the picture. */
  frames: offset,
  /** Whether its end keeps its distance from where its clip ends, and not to the picture it ends over. */
  cutEnd: z.literal(true).optional(),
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
  transcript: z.string().optional(),
})
export type SoundClip = z.infer<typeof soundSchema>

const captionSchema = z.strictObject({
  id,
  /** On a sound, the place and the length of its words, none when it lies beside the sound. It is shown while they are heard. */
  start: place,
  frames: frame,
  /** How much sooner and longer than its words it is shown. Negative offsets also keep split words clipped while out of sync. */
  lead: offset.optional(),
  trail: offset.optional(),
  text: z.string(),
  soundId: id.optional(),
  /** Whether a person has yet to check it. One of whose words a part is not heard is to be checked as well (`laidOut`). */
  review: z.boolean().optional(),
})
export type Caption = z.infer<typeof captionSchema>

const board = z
  .array(z.strictObject({ id, frames: length }))
  .refine((shots) => new Set(shots.map((shot) => shot.id)).size === shots.length, '镜头重复')

const cutFields = {
  name: z.string().trim().min(1).max(128),
  fps: z.int().min(1).max(120),
  width: z.int().min(16).max(7680).multipleOf(2),
  height: z.int().min(16).max(7680).multipleOf(2),
  /**
   * The shots of the storyboard this cut has taken so far, each with the length it had then. One whose clips a person has
   * taken out stays here, so that it is not offered again.
   */
  board: board.optional(),
  /**
   * Somebody has edited its clips and brought them back to what they were by hand, which does not make them the storyboard's
   * again. Any other edit shows in what the cut holds.
   */
  edited: z.literal(true).optional(),
  sounds: z.array(soundSchema),
  captions: z.array(captionSchema),
  locked: z.array(trackSchema),
  muted: z.array(trackSchema),
  solo: z.array(trackSchema),
  sync: z.array(trackSchema),
  language: z.string().optional(),
  /** Of the picture's height, in percent, as is `captionHeight`: how far above its foot the captions end. */
  captionSize: z.number().min(1).max(15).optional(),
  captionHeight: z.number().min(0).max(90).optional(),
}
type Items = z.infer<z.ZodObject<Pick<typeof cutFields, 'sounds' | 'captions'>>> & { clips: { id: string }[] }
const checked = <T extends z.ZodType<Items>>(cut: T): T =>
  cut
    .refine(({ clips, sounds, captions }) => {
      const ids = [...clips, ...sounds, ...captions].map((item) => item.id)
      return new Set(ids).size === ids.length
    }, '时间线片段重复')
    .refine(({ clips, sounds, captions }) => {
      const on = (items: { id: string }[]) => {
        const ids = new Set(items.map((item) => item.id))
        return ({ start }: { start: SoundPlace }) => typeof start === 'number' || ids.has(start[0])
      }
      return sounds.every(on(clips)) && captions.every(on([...clips, ...sounds]))
    }, '找不到所在片段')
    .refine(
      ({ sounds }) =>
        sounds.every(({ source, inFrame, start, frames }) => {
          const [, , keeps, own] = tied(start) ?? []
          return own ? !source : source && inFrame !== undefined && (keeps || frames > 0)
        }),
      '声音缺少素材',
    )
    .refine(({ captions }) => captions.every(({ frames, lead = 0, trail = 0 }) => frames + lead + trail > 0), '字幕短于一帧')
/** A cut as it is edited, every clip with what it plays. Where things are in it is worked out from it: `playedCut` does that. */
/** `follows` says that it is what the storyboard says, as nobody has edited it. That is worked out, and never stored. */
export const cutSchema = checked(z.strictObject({ id, ...cutFields, clips: z.array(clipSchema), follows: z.literal(true).optional() }))
export type Cut = z.infer<typeof cutSchema>
const storedFields = { ...cutFields, clips: z.array(storedClipSchema) }
const storedCut = z.strictObject({ id, ...storedFields })
/** A cut as the project holds it. The compiler lets nobody play one, nor store one that was worked out. */
export type StoredCut = Omit<z.infer<typeof storedCut>, 'clips'> & { clips: StoredClip[] }
export const storedCutSchema: z.ZodType<StoredCut, StoredCut> = checked(storedCut)
/** What a cut's record holds: its id is the record's own, and `created` keeps its place among the episode's cuts. */
export const cutRecordSchema = checked(z.strictObject({ ...storedFields, created: z.int().nonnegative() }))
export type CutRecord = Omit<StoredCut, 'id'> & { created: number }

export function emptyCut(id: string, name = '剪辑 1'): Omit<Cut, 'clips'> & { clips: [] } {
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

/** The clips a cut has of `board`, as they are stored, until somebody edits it. Each has its shot's id, so two pages name it alike. */
export const boardClips = (board: NonNullable<StoredCut['board']>): StoredClip[] =>
  board.map(({ id, frames }) => ({
    id,
    shotId: id,
    frames,
    speed: 1,
    fit: 'cover',
    transition: 'cut',
    transitionFrames: 0,
    volume: 1,
  }))

export const endOf = (item: { start: number; frames: number }) => item.start + item.frames
/** The frame of what is at `item` that is nearest to `n`, or its end. */
const within = (n: number, item: { start: number; frames: number }) => Math.min(Math.max(n, item.start), endOf(item))

/** The first of `clips`, one after another, that ends after the frame `n`. A long cut has thousands, and asks for each item. */
export function clipAt<T extends { start: number; frames: number }>(clips: readonly T[], n: number): T | undefined {
  let [from, to] = [0, clips.length]
  while (from < to) {
    const middle = Math.floor((from + to) / 2)
    if (n < endOf(clips[middle]!)) to = middle
    else from = middle + 1
  }
  return clips[from]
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

/** How many frames at `fps` a file has, give or take a sample. A still never ends. */
const framesIn = (source: FilmSource | undefined, fps: number) =>
  source?.duration === undefined || source.kind === 'image' ? Infinity : (source.duration + 1 / 48_000) * fps

/** For how many frames of the cut its file goes on from the in-point. */
export function framesLeft({ source, inFrame, speed = 1 }: Omit<SourceWindow, 'frames'>, fps: number): number {
  return Math.floor((framesIn(source, fps) - inFrame) / speed)
}

/** How many frames of it have nothing to play, as its file ends before: a clip holds its last picture for as long. */
export function shortBy(item: SourceWindow, fps: number): number {
  return Math.max(0, item.frames - Math.max(0, framesLeft(item, fps)))
}

/**
 * How many frames of its video come after each clip of `cut`, by its id, that is still as long as the cut took its shot, so
 * that nobody has chosen to leave them out. Less than a tenth of a second is none: a video is often a frame or two longer
 * than was asked for.
 */
export function unplayed(cut: Cut): Map<string, number> {
  const taken = new Map(cut.board?.map(({ id, frames }) => [id, frames]))
  const lost = new Map<string, number>()
  for (const clip of cut.clips) {
    const { shotId, source, frames } = clip
    if (clip.excluded || shotId === undefined || frames !== taken.get(shotId) || source?.kind !== 'video' || !source.duration) continue
    const left = framesLeft(clip, cut.fps) - frames
    if (left * 10 > cut.fps) lost.set(clip.id, left)
  }
  return lost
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

/**
 * The in-point of a clip of a shot in `source`, a version of that: where it was trimmed to in it, or else as in one never
 * trimmed. When the file is too short for the clip from there on, it begins as much sooner as it can.
 */
export function inPointIn(
  clip: Pick<FilmClip, 'trims' | 'from' | 'frames' | 'speed'>,
  source: FilmSource | undefined,
  fps: number,
): number {
  if (source?.kind !== 'video') return 0
  const asked = clip.trims?.[source.asset] ?? clip.from ?? 0
  return Math.max(0, Math.min(asked, Math.floor(framesIn(source, fps) - clip.frames * clip.speed)))
}

/** The in-points of `clip`, a shot's, in the versions it was trimmed in, that of the one it plays among them. */
export function trimsOf({ trims, source, inFrame, ...clip }: FilmClip, fps: number): FilmClip['trims'] {
  if (source?.kind !== 'video' || inPointIn({ ...clip, trims }, source, fps) === inFrame) return trims
  return { ...trims, [source.asset]: inFrame }
}

export type PlayedClip = FilmClip & { start: number }
export type PlayedSound = Omit<SoundClip, 'start' | 'cutEnd' | 'source' | 'inFrame' | 'speed'> & {
  start: number
  source: FilmSource
  inFrame: number
  speed: number
}
export type PlayedCaption = Omit<Caption, 'start' | 'lead' | 'trail'> & { start: number }
/** A cut as it is played: every item at its frame of the cut, every sound with its file, and only what is seen or heard. */
export interface PlayedCut extends Omit<Cut, 'clips' | 'sounds' | 'captions' | 'locked' | 'sync'> {
  clips: PlayedClip[]
  sounds: PlayedSound[]
  captions: PlayedCaption[]
  /** The preceding part of a caption cut with its sound, by caption id. */
  continues?: ReadonlyMap<string, string>
}

/** A sound in the timeline. One that is not heard may have nothing to play, as a clip's own has while the clip is a still. */
export type DrawnSound = Omit<PlayedSound, 'source'> & { source?: FilmSource }
interface Laid<Item, Played, Drawn = Played> {
  item: Item
  /** The frame its place asks for, which may lie before the cut begins, or before it is heard. */
  start: number
  /** What is seen or heard of it, unless it is left out with its clip. */
  played: Played | undefined
  /** It where the timeline shows it, also when it is left out. */
  drawn: Drawn
}

/** The clips that a sound of their own stands on. That is heard instead of them. */
export const detached = (cut: Pick<Cut, 'sounds'>) =>
  new Set(cut.sounds.flatMap(({ source, start }) => (source || typeof start === 'number' ? [] : [start[0]])))

/**
 * Every item of `cut` by its id, with where it begins. The one place where starts, files and in-points are worked out. A sound
 * or a caption of which nothing is left is not among them: the picture it belongs to has been cut away, and brings it back.
 */
export function laidOut(cut: Pick<Cut, 'fps' | 'clips' | 'sounds' | 'captions'>) {
  const clips = new Map<string, PlayedClip>()
  const sounds = new Map<string, Laid<SoundClip, PlayedSound, DrawnSound>>()
  const captions = new Map<string, Laid<Caption, PlayedCaption>>()
  const silent = detached(cut)
  let end = 0
  for (const clip of cut.clips) {
    clips.set(clip.id, { ...clip, volume: silent.has(clip.id) ? 0 : clip.volume, start: end })
    if (!clip.excluded) end += clip.frames
  }
  /** The frame a place asks for, and whether what is there is left out. None on a sound of which nothing is left. */
  const at = (place: SoundPlace, frames: number) => {
    if (typeof place === 'number') return { start: place, out: false }
    const [id, after] = place
    const sound = sounds.get(id)
    if (sound) return { start: sound.start + after, out: !sound.played }
    const clip = clips.get(id)
    if (!clip) return
    const belongs = tied(place)
    if (belongs) return { start: clip.start + intoClip(belongs, clip), out: clip.excluded === true }
    // With a clip that is left out goes what ends by its end. What goes on starts where the clip was.
    if (clip.excluded && after + frames > clip.frames) return { start: clip.start + Math.max(0, after - clip.frames), out: false }
    return { start: clip.start + after, out: clip.excluded === true }
  }
  for (const item of cut.sounds) {
    const { cutEnd: _, ...sound } = item
    const { start, out } = at(item.start, item.frames)!
    const [id, after = 0, keeps] = tied(item.start) ?? []
    const clip = id === undefined ? undefined : clips.get(id)
    // What has no file is the clip's own sound, which plays the clip's in step with the picture.
    const { inFrame = 0, speed = 1, source: file } = item.source || !clip ? item : clip
    const source = item.source || file?.kind === 'video' ? file : undefined
    const begun = item.source || !clip ? 0 : start - clip.start
    // Nothing is heard before the cut begins, or before the file does. What keeps to the picture waits for it.
    const first = Math.max(0, -start, keeps === 'picture' ? -after : 0, Math.ceil((-inFrame - 1e-6) / speed) - begun)
    const from = { source, inFrame: inPointAfter({ inFrame, speed }, begun + first), speed }
    const frames = Math.min(item.frames - first, framesLeft(from, cut.fps))
    if (frames < 1 || (clip && keeps !== 'apart' && after >= clip.frames)) continue
    const drawn = { ...sound, ...from, start: start + first, frames }
    sounds.set(item.id, { item, start, drawn, played: source && !out ? { ...drawn, source } : undefined })
  }
  /** Display padding can hide a missing word, but cannot restore it for review. */
  interface Part {
    drawn: PlayedCaption
    voice?: PlayedSound
    origin: number
    first: number
    last: number
    of: number
    missingStart: boolean
    missingEnd: boolean
  }
  const parts: Part[] = []
  for (const item of cut.captions) {
    const { lead = 0, trail = 0, ...caption } = item
    const place = at(item.start, item.frames)
    if (!place) continue
    const on = typeof item.start === 'number' ? undefined : sounds.get(item.start[0])?.drawn
    // Its words, as far as they are heard.
    const [from, to] = [place.start, place.start + item.frames].map((n) => (on ? within(n, on) : n)) as [number, number]
    const [start, frames] = [from - lead, to - from + lead + trail]
    const less = to - from < item.frames
    if ((less && to === from) || start + frames <= 0) continue
    const drawn: PlayedCaption = { ...caption, start: Math.max(0, start), frames: frames + Math.min(0, start) }
    const out = place.out || (item.soundId !== undefined && !sounds.get(item.soundId)?.played)
    // A split can leave a cue spanning more than one sound. Its part of the original words is the visible interval
    // inside the phrase, independent of which sound holds it or whether caption sync is on.
    const first = item.frames ? Math.max(0, start - place.start) : 0
    const last = item.frames ? Math.min(item.frames, start + frames - place.start) : 0
    const sound = !out && item.soundId ? sounds.get(item.soundId) : undefined
    const voice = sound?.played
    const edge = sound && voice && tied(sound.item.start) && (voice.start === start || (sound.item.cutEnd && endOf(voice) === endOf(drawn)))
    if (less || first > 0 || last < item.frames || edge) {
      parts.push({
        drawn,
        voice,
        origin: place.start,
        first,
        last,
        of: item.frames,
        missingStart: from > place.start,
        missingEnd: to < place.start + item.frames,
      })
    }
    captions.set(item.id, { item, start, drawn, played: out ? undefined : drawn })
  }
  let continues: Map<string, string> | undefined
  if (parts.some((p) => p.missingStart || p.missingEnd || p.first > 0 || p.last < p.of)) {
    const open = new Map<string, Part[]>()
    // Project a J-cut from the owning picture, not from its already rounded sound in-point.
    const position = (sound: PlayedSound, frame: number) => {
      const { item } = sounds.get(sound.id)!
      const own = !item.source && tied(item.start)
      const source = own ? clips.get(own[0])! : sound
      return inPointAfter(source, frame - source.start)
    }
    for (const part of parts) {
      const { drawn, voice, first, last, of } = part
      if (!voice || !of) continue
      if (last < of || endOf(voice) === endOf(drawn)) {
        const key = `${endOf(drawn)} ${drawn.text}`
        const group = open.get(key)
        if (group) group.push(part)
        else open.set(key, [part])
      }
      const previous = open.get(`${drawn.start} ${drawn.text}`)
      if (!previous) continue
      const at = position(voice, drawn.start)
      let closest = Infinity
      let index = -1
      let intact = false
      for (const [i, other] of previous.entries()) {
        const sound = other.voice!
        if (sound.track !== voice.track || sound.source.asset !== voice.source.asset) continue
        if (!first && other.last === other.of) continue
        const meets = Math.abs(other.last * of - first * other.of) <= Math.max(other.of, of)
        const distance = Math.abs(position(sound, drawn.start) - at)
        const complementary = first > 0 && other.last < other.of && meets && distance <= Math.ceil(sound.speed / 2)
        if (!complementary) {
          // Retiming can round away a hidden end. Compare both ends of the original phrase across an actual sound cut.
          // Each end can round by half a frame at its own speed. An earlier speed is unknown once restored.
          if (!sounds.get(sound.id)!.item.cutEnd || voice.start !== drawn.start || endOf(sound) !== drawn.start) continue
          const tolerance = Math.ceil(Math.max(maxSpeed, sound.speed + voice.speed) / 2)
          if (distance > tolerance) continue
          const leftStart = position(sound, other.origin)
          const rightStart = position(voice, part.origin)
          if (Math.abs(leftStart - rightStart) > tolerance) continue
          const leftEnd = position(sound, other.origin + other.of)
          const rightEnd = position(voice, part.origin + of)
          // Neighbouring short replies can be within tolerance without sharing any source words.
          if (leftEnd <= rightStart || rightEnd <= leftStart || Math.abs(leftEnd - rightEnd) > tolerance) continue
        }
        // Prefer two complementary parts over a whole cue ending at the same frame.
        const score = complementary ? distance : maxSpeed + distance
        if (score >= closest) continue
        closest = score
        index = i
        intact = meets
        if (!score) break
      }
      if (index < 0) continue
      const left = previous.splice(index, 1)[0]!
      // One phrase can still need review if the edit cut out some of its words.
      if (intact) {
        left.missingEnd = false
        part.missingStart = false
      }
      continues ??= new Map()
      continues.set(drawn.id, left.drawn.id)
    }
    for (const { drawn, missingStart, missingEnd } of parts) if (missingStart || missingEnd) drawn.review = true
  }
  return { clips, sounds, captions, continues }
}

/** The sounds that belong to a clip that is seen. They are heard while its media is a video, and that has a sound. */
export function ownSounds(cut: Pick<Cut, 'fps' | 'clips' | 'sounds' | 'captions'>): DrawnSound[] {
  const { clips, sounds } = laidOut(cut)
  return [...sounds.values()].flatMap(({ item, drawn }) => {
    const clip = item.source ? undefined : clips.get(tied(item.start)?.[0] ?? '')
    return clip?.source && !clip.excluded ? drawn : []
  })
}

/** `cut` as it is played. The monitor, the check and the export all start from this. */
export function playedCut(cut: Cut): PlayedCut {
  const { locked: _locked, sync: _sync, ...rest } = cut
  const { clips, sounds, captions, continues } = laidOut(cut)
  return {
    ...rest,
    ...(continues && { continues }),
    clips: [...clips.values()].filter((clip) => !clip.excluded),
    sounds: [...sounds.values()].flatMap(({ played }) => played ?? []),
    captions: [...captions.values()].flatMap(({ played }) => played ?? []),
  }
}

/** The captions of a cut as a caption file has them. The two halves of one that was split with its sound are read as one. */
export function captionLines(cut: Pick<PlayedCut, 'captions' | 'continues'>, mode: 'export' | 'legacy' = 'export'): PlayedCaption[] {
  const lines: PlayedCaption[] = []
  let tails: Map<PlayedCaption, PlayedCaption> | undefined
  for (const caption of cut.captions) {
    if (caption.frames <= 0 || !caption.text.trim()) continue
    const previous = cut.continues?.get(caption.id)
    const before =
      (mode === 'legacy' || caption.soundId !== undefined) &&
      lines.findLast((line) => {
        if (endOf(line) !== caption.start || line.text !== caption.text) return false
        const last = tails?.get(line) ?? line
        return mode === 'legacy' || last.soundId === caption.soundId || last.id === previous
      })
    if (before) {
      before.frames += caption.frames
      tails ??= new Map()
      tails.set(before, caption)
    } else lines.push({ ...caption })
  }
  return lines
}

/**
 * `cut` with each sound and caption at the place it follows from now on, which changes nothing of what is played. A sound that
 * belongs to a clip stays on it. While captions are in `sync`, one that belongs to a sound stands on that. Anything else on a
 * track in `sync` stands on the clip it begins over, or on the last one when it begins after that; what is left, and all
 * of it while no clip is played, at a frame of the cut. What is left out keeps its place, to be back there with its clip.
 */
export function settled(cut: Cut): Cut {
  const { clips, sounds, captions } = laidOut(cut)
  const playing = [...clips.values()].filter((clip) => !clip.excluded)
  const over = (start: number, track: Track): CutPlace => {
    const clip = cut.sync.includes(track) ? (clipAt(playing, start) ?? playing.at(-1)) : undefined
    return clip ? [clip.id, start - clip.start] : start
  }
  const keeps = (laid: Laid<{ start: SoundPlace }, unknown>) =>
    !laid.played || laid.start < 0 || (typeof laid.item.start !== 'number' && clips.get(laid.item.start[0])?.excluded)
  return {
    ...cut,
    sounds: cut.sounds.map((sound) => {
      // Most are as they should be, and a long cut has thousands.
      if (tied(sound.start) && sound.speed !== 1) return sound
      const { cutEnd, speed = 1, ...rest } = sound
      const item = speed === 1 ? rest : { ...rest, speed }
      if (tied(item.start)) return cutEnd ? { ...item, cutEnd } : item
      const laid = sounds.get(item.id)
      return !laid || keeps(laid) ? item : { ...item, start: over(laid.start, item.track) }
    }),
    captions: cut.captions.map((item) => {
      const laid = captions.get(item.id)
      const sound = cut.sync.includes('captions') && item.soundId !== undefined ? sounds.get(item.soundId) : undefined
      const stays = sound && typeof item.start !== 'number' && item.start[0] === sound.item.id
      if (!laid || stays || keeps(laid)) return item
      const { start, frames, ...caption } = laid.drawn
      // Keep the word span through a sync toggle; flattening it would turn the two halves into independent lines.
      if (item.soundId && item.frames > 0) {
        if (typeof item.start === 'number' && ((item.lead ?? 0) < 0 || (item.trail ?? 0) < 0)) {
          if (!sound) return item
          const first = within(item.start, sound.drawn)
          const last = within(item.start + item.frames, sound.drawn)
          if (first < last) {
            const lead = first - start
            const trail = start + frames - last
            const words: CutPlace = [sound.item.id, item.start - sound.start]
            return { ...caption, start: words, frames: item.frames, ...(lead && { lead }), ...(trail && { trail }) }
          }
        }
        if (!sound && typeof item.start !== 'number' && item.start[0] === item.soundId) {
          const origin = sounds.get(item.soundId)!.start + item.start[1]
          const from = Math.max(0, origin)
          const to = origin + item.frames
          if (to > from && frames < item.frames + (item.lead ?? 0) + (item.trail ?? 0)) {
            return { ...caption, start: from, frames: to - from, lead: from - start, trail: start + frames - to }
          }
        }
      }
      if (!sound) return { ...caption, start: over(start, 'captions'), frames }
      // Its words are what of it is over the sound.
      const [from, to] = [within(start, sound.drawn), within(start + frames, sound.drawn)]
      const [lead, trail] = [from - start, start + frames - to]
      const words: CutPlace = [sound.item.id, from - sound.start]
      return { ...caption, start: words, frames: to - from, ...(lead && { lead }), ...(trail && { trail }) }
    }),
  }
}

/** A dip-to-black transition cannot consume more than half of either adjacent picture. */
export function fadeFrames(clip: FilmClip | undefined, previous?: FilmClip): number {
  if (!clip) return 0
  if (clip.transition !== 'fade') return 0
  return Math.min(clip.transitionFrames, Math.floor(clip.frames / 2), previous ? Math.floor(previous.frames / 2) : Infinity)
}

/** How long a transition `clip` is given begins with, half a second where it and the clip before it have as much. */
export function firstTransition(transition: FilmClip['transition'], clip: FilmClip, fps: number, previous?: FilmClip): number {
  if (transition === 'cut') return 0
  const transitionFrames = Math.max(1, Math.round(fps / 2))
  return transition === 'fade'
    ? fadeFrames({ ...clip, transition, transitionFrames }, previous)
    : Math.min(transitionFrames, clip.frames, previous?.frames ?? Infinity)
}

/** Where captions stand in a cut that does not say. */
export const CAPTION_HEIGHT = 8

/** How high captions set to `height` end when they are drawn `block` tall, both in percent of the picture: none leaves its top. */
export const captionFoot = (height: number, block: number): number => Math.max(0, Math.min(height, 100 - block))

export function audible(cut: Pick<Cut, 'muted' | 'solo'>, track: Track): boolean {
  return !cut.muted.includes(track) && (!cut.solo.length || cut.solo.includes(track))
}
