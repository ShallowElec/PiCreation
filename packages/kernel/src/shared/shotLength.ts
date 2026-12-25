/** How long a shot of a film is: as somebody set it, else as long as its video, else as long as what is said in it. */
import type { ProjectDocument } from '@picreation/core'
import type { Offering } from './image'
import { askedSeconds, videoSeconds } from './shots'
import type { StoryShot } from './story'

const CLOCK = /^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/
const UNITS = /^(?:(\d+(?:\.\d+)?)(?:分钟?|min(?:ute)?s?|m|'|′))?(?:(\d+(?:\.\d+)?)(?:秒钟?|s(?:ec(?:ond)?s?)?|"|''|′′)?)?$/

const NUMERALS = '零一二三四五六七八九'

/** 三, 两, 十二 or 二十五 in figures, wherever `text` has them; 两三 is no one number, and stays. */
const inFigures = (text: string): string =>
  text.replace(/[一二两三四五六七八九十零]+/gu, (numerals) => {
    const [read, tens, ten, units = '零'] = /^(?:([^十]?)(十))?([^十])?$/u.exec(numerals.replace('两', '二')) ?? []
    if (read === undefined) return numerals
    return String((ten ? NUMERALS.indexOf(tens || '一') * 10 : 0) + NUMERALS.indexOf(units))
  })

/** 0:05, 5, 5s, 5 秒, 1:30, 1 分 30 秒 or 1'30" in seconds; NaN for what is none of them. */
function timeOf(text: string): number {
  const [, hours = 0, minutes, seconds] = CLOCK.exec(text) ?? []
  if (minutes) return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)
  const [said, whole = 0, rest = 0] = UNITS.exec(text) ?? []
  return said ? Number(whole) * 60 + Number(rest) : NaN
}

/**
 * The seconds that `text` says, as a person types them or a shot table has them; undefined when it says none. 3-6秒 and
 * 0:03-0:06 are from one time to another, so both are 3 s.
 */
export function readSeconds(text: string): number | undefined {
  const plain = inFigures(text.normalize('NFKC').toLowerCase())
    .replace(/\s|左右/gu, '')
    .replace(/^(?:大?约|~)/u, '')
  const [first = '', last, ...more] = plain.split(/[-–—~〜至到]/u)
  // 3-6秒 says once what both count in.
  const from = last !== undefined && /^[\d.]+$/.test(first) ? first + last.replace(/^[\d.:]+/, '') : first
  const seconds = last === undefined ? timeOf(first) : timeOf(last) - timeOf(from)
  return seconds > 0 && !more.length ? Math.round(seconds * 1000) / 1000 : undefined
}

/** What a line of sound that is heard and not said may begin with, as one that is said begins with who says it. */
const HEARD = /^(?:(?:环境|背景)?(?:音效|音乐|声音|音响|音|声)|环境|配乐|bgm|sfx|sound|music|ambience)$/i

/** What is said in a shot, one for each line of its sound such as 林晚：船要开了。 */
export function linesOf(sound: string): { speaker: string; words: string }[] {
  return sound.split('\n').flatMap((line) => {
    const [, name = '', said = ''] = /^([^：:]{1,24})[：:](.+)$/u.exec(line) ?? []
    const [speaker, words] = [name.trim(), said.trim()]
    return words && /\p{L}/u.test(speaker) && !HEARD.test(speaker) ? [{ speaker, words }] : []
  })
}

/** What stands in brackets in a line: how it is said, and none of it. */
const ASIDES = /[（(][^）)]*[）)]/gu

/** The lines of a shot's sound as a voice says them and captions show them: without who says them, and how. */
export const wordsIn = (sound: string): string[] => linesOf(sound).flatMap(({ words }) => words.replace(ASIDES, '').trim() || [])

/**
 * How long `words` take to say while they have no voice: a second for four characters, three letters of an alphabet
 * being as quick as one.
 */
function secondsToSay(words: string): number {
  const said = words.replace(ASIDES, '').replace(/\s/gu, '')
  const letters = said.match(/\p{Script=Latin}/gu)?.length ?? 0
  return (said.length - letters + letters / 3) / 4
}

/** Seconds of a shot in which nothing is said and that nobody gave a length. */
const PLAIN = 3
/** Seconds between two lines, and from the last one to the end of the shot. */
const BETWEEN = 0.3
const AFTER = 0.5

export interface ShotLength {
  seconds: number
  /** Somebody set it, so it stays as it is when the video or the words change. */
  held: boolean
  /** What stands for its length says none, so another is in its place. */
  unread: boolean
  /** The second at which the last line ends; 0 when nothing is said. Past `seconds` it runs into the next shot. */
  said: number
}

type Timed = Pick<StoryShot, 'id' | 'duration' | 'held' | 'sound'>
type Voices = readonly (number | undefined)[]

/**
 * How long `shot` is, as it stands on its page or in `doc`. `voices` holds the seconds of the voice of each of its lines
 * that has one, by the line's place among them. A length that an agent or a shot table proposes is what the shot lasts at
 * least until it has a video: only one that somebody set keeps a line from making it longer.
 */
export const shotLength = (doc: ProjectDocument, shot: Timed, offering: Offering, voices: Voices = []): ShotLength =>
  lengthWith(shot, videoSeconds(doc, shot.id, offering), voices)

/**
 * How long a new video of `shot` is to be: as `shotLength`, but for the video the shot has by now, of which it takes the
 * seconds asked for. By those of the file, which is often a frame longer, each new video would be longer than the last.
 */
export const newVideoSeconds = (doc: ProjectDocument, shot: Timed, offering: Offering): number =>
  lengthWith(shot, askedSeconds(doc, shot.id, offering), []).seconds

function lengthWith(shot: Timed, video: number | undefined, voices: Voices): ShotLength {
  const given = readSeconds(shot.duration)
  const spoken = linesOf(shot.sound).map(({ words }, i) => (i ? BETWEEN : 0) + (voices[i] ?? secondsToSay(words)))
  const said = Math.round(spoken.reduce((end, seconds) => end + seconds, 0) * 1000) / 1000
  if (shot.held && given !== undefined) return { seconds: given, held: true, unread: false, said }
  const unread = given === undefined && shot.duration.trim() !== ''
  if (video !== undefined) return { seconds: video, held: false, unread, said }
  const needed = said && Math.ceil(Math.round((said + AFTER) * 1000) / 500) / 2
  return { seconds: Math.max(given ?? PLAIN, needed), held: false, unread, said }
}

/** `seconds` as a shot's length is written. */
export const lengthText = (seconds: number): string => `${Number(seconds.toFixed(2))}s`

/** `shot` with the length somebody typed for it; with none, it is as long as its video or its words again. */
export function withLength({ held: _held, ...shot }: StoryShot, text: string): StoryShot {
  return { ...shot, duration: text, ...(text.trim() && { held: true as const }) }
}
