/** What a shot of a film says of its picture: the prompt of its cards that have none of their own (`image.ts` `promptOf`). */
import type { MediaKind } from '@picreation/plugin-api'
import type { StoryShot } from './story'

/** A setting of a shot or a card, by the name the shot's words call it and what it looks like. */
export interface Described {
  name: string
  description: string
}

/** Whether a field of a shot says anything: 无 and a dash, as tables have them, stand for nothing. */
export const says = (text: string): boolean => text !== '' && !/^(?:无|none|n\/a|[-–—/]+)$/iu.test(text)

/** The people a shot names, each with a note such as 墨灵（便服）. Lists also read 糖糖 阿朗 and 海燕+糖糖, but 林 晚 is one. */
export const namesOf = (people: string): string[] =>
  people
    .split(/(?:[、，,；;／/+＋&\n]|(?<=\p{Script=Han}{2})\s+(?=\p{Script=Han}{2}))(?![^（(]*[）)])/u)
    .map((name) => name.trim())
    .filter(says)

/** `text`, as far as it says anything, as a part of a sentence, without the end it had as one of its own. */
const part = (text = ''): string => {
  const words = text.trim().replace(/[。！？.!?]+$/u, '')
  return says(words) ? words : ''
}

/** What a prompt says of a setting; undefined for one nobody has described. */
export function describe({ name, description }: Described): string | undefined {
  const words = part(description)
  return words ? `${name}：${words}` : undefined
}

/**
 * `prompt` with a sentence for each of `settings` whose description it does not hold yet, as the words of a shot do. One
 * that says nothing stays empty, as a setting alone is no picture to make.
 */
export function withSettings(prompt: string, settings: readonly Described[]): string {
  const missing = prompt.trim() ? settings.filter(({ description }) => !prompt.includes(part(description))) : []
  if (!missing.length) return prompt
  const end = /[。！？.!?，,；;\n]\s*$/u.test(prompt) ? '' : '。'
  return `${prompt}${end}${missing.flatMap((setting) => describe(setting) ?? []).join('。')}。`
}

/** `negative` with what each of `settings` is to be without, as far as it does not say so yet. */
export function withAvoided(negative: string, settings: readonly { avoid: string }[]): string {
  const missing = settings.map(({ avoid }) => part(avoid)).filter((avoid) => avoid && !negative.includes(avoid))
  return [...(negative.trim() ? [negative] : []), ...new Set(missing)].join('，')
}

/**
 * The words of `shot` as a prompt for an `output`: how wide it is, what happens and, for a video, how the camera moves,
 * then who is in it and where it is as far as that is not said yet, and a sentence for each of its `settings` on what it
 * looks like.
 */
export function shotWords(shot: StoryShot, settings: readonly Described[], output: MediaKind): string {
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
  const described = settings.flatMap((setting) => describe(setting) ?? [])
  return described.length ? [words, ...described].filter(Boolean).join('。') + '。' : words
}
