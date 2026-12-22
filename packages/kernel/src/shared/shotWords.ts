/** What a shot of a film says of its picture: the prompt of its cards that have none of their own (`image.ts` `promptOf`). */
import type { MediaKind } from '@picreation/plugin-api'
import type { StoryShot } from './story'

/** A setting bound to a shot, by the name the shot's words call it and what it looks like. */
export interface ShotSetting {
  name: string
  description: string
}

/** The people a shot names, each with a note such as 墨灵（便服）. Lists also read 糖糖 阿朗 and 海燕+糖糖, but 林 晚 is one. */
const namesOf = (people: string): string[] =>
  people
    .split(/(?:[、，,；;／/+＋&\n]|(?<=\p{Script=Han}{2})\s+(?=\p{Script=Han}{2}))(?![^（(]*[）)])/u)
    .map((name) => name.trim())
    .filter(Boolean)

/** `text` as a part of a sentence, without the end it had as one of its own. */
const part = (text = ''): string => text.trim().replace(/[。！？.!?]+$/u, '')

/**
 * The words of `shot` as a prompt for an `output`: how wide it is, what happens and, for a video, how the camera moves,
 * then who is in it and where it is as far as that is not said yet, and a sentence for each of its `settings` on what it
 * looks like.
 */
export function shotWords(shot: StoryShot, settings: readonly ShotSetting[], output: MediaKind): string {
  const { action } = shot
  const people = namesOf(shot.people).filter((name) => !action.includes(name))
  const scene = part(shot.scene)
  const words = [
    part(shot.size),
    part(action),
    output === 'video' ? part(shot.camera) : '',
    people.join('、'),
    action.includes(scene) ? '' : scene,
  ]
    .filter(Boolean)
    .join('，')
  const described = settings.flatMap(({ name, description }) => (part(description) ? `${name}：${part(description)}` : []))
  return described.length ? [words, ...described].filter(Boolean).join('。') + '。' : words
}
