import { type Bitmap, inBands } from './edits'

/** Red, green and blue, 0 to 255. */
export type Colour = readonly [number, number, number]

export const WHITE: Colour = [255, 255, 255]
/**
 * What a cut-out is laid on for a model that knows no transparency, the first that neither the picture nor the request
 * has itself: on white a white hat band is lost in the ground, and a shadow is as gray as a gray thing. Never magenta,
 * which marks a selection. The `words` only guess at what the model draws; `Doubt` tells when they guessed wrong.
 */
const GROUNDS: { colour: Colour; words: RegExp }[] = [
  {
    colour: [0, 177, 64],
    words:
      /[绿草叶树]|植物|青蛙|花环|迷彩|仙人掌|翡翠|森林|西瓜|\b(?:(?:ever)?green|emerald|camouflage|cactus|forest|frog|ivy|wreath|grass|lea(?:f|ves)|trees?|plants?)\b/i,
  },
  { colour: [30, 90, 210], words: /[蓝海紫]|藏青|警服|警察|天空|牛仔|\b(?:blue|navy|purple|violet|lavender|sky|sea|ocean|denim|jeans)\b/i },
]
/** For a picture that has all of those: white and black still stand out from it. */
const GRAY: Colour = [128, 128, 128]
/** A picture has a colour when more than `share` of it holds more than `hue` of its hue; `clear` is how much of a cut-out is ground. */
const HAS = { hue: 0.35, share: 0.01, clear: 0.01 }

/** By how much the channel `key` is above both others. */
export const above = (key: number, r: number, g: number, b: number): number =>
  key === 0 ? r - Math.max(g, b) : key === 1 ? g - Math.max(r, b) : b - Math.max(r, g)

/** The channel a colour is strongest in. */
export const keyOf = ([r, g, b]: readonly number[]): number => (r! >= g! && r! >= b! ? 0 : g! >= b! ? 1 : 2)

/** What to lay `picture` on for an edit that asks for `prompt`; null for one that has next to no clear ground. */
export async function groundFor({ width, height, data }: Bitmap, prompt: string): Promise<Colour | null> {
  let [clear, solid] = [0, 0]
  const has = GROUNDS.map(() => 0)
  await inBands(height, width, (from, to) => {
    for (let i = from * width * 4; i < to * width * 4; i += 4) {
      if (data[i + 3]! < 16) clear++
      if (data[i + 3]! < 128) continue
      solid++
      for (const [n, { colour }] of GROUNDS.entries()) {
        const key = keyOf(colour)
        if (above(key, data[i]!, data[i + 1]!, data[i + 2]!) > HAS.hue * above(key, ...colour)) has[n]!++
      }
    }
  })
  if (clear <= HAS.clear * width * height) return null
  return GROUNDS.find(({ words }, n) => has[n]! <= HAS.share * solid && !words.test(prompt))?.colour ?? GRAY
}

/** Of the grounds but `ground` itself, the one farthest from `colour`: a thing of that colour is told from it best. */
export function farthestFrom(colour: Colour, ground: Colour): Colour {
  const off = (from: Colour) => Math.hypot(...from.map((v, n) => v - colour[n]!))
  return [...GROUNDS.map((g) => g.colour), GRAY]
    .filter((g) => String(g) !== String(ground))
    .reduce((best, g) => (off(g) > off(best) ? g : best))
}

/** `picture` laid on `ground`, with nothing see-through left. */
export async function laidOn(picture: Bitmap, ground: Colour): Promise<Bitmap> {
  const data = new Uint8Array(picture.data)
  await inBands(picture.height, picture.width, (from, to) => {
    for (let i = from * picture.width * 4; i < to * picture.width * 4; i += 4) {
      const alpha = data[i + 3]!
      if (alpha === 255) continue
      for (let n = 0; n < 3; n++) data[i + n] = Math.round(ground[n]! + ((data[i + n]! - ground[n]!) * alpha) / 255)
      data[i + 3] = 255
    }
  })
  return { ...picture, data }
}
