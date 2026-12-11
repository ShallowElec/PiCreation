import { describe, expect, it } from 'vitest'
import { cardRect } from './layout'
import { TEXT, textBox } from './text'

describe('textBox', () => {
  it.each([
    ['an empty text holds 2 lines', '', 76],
    ['three short lines hold 3', '雪\nsnow\n灯塔', 96],
    ['40 CJK characters, an em each, fill 2 lines of 20 ems', '灯'.repeat(40), 76],
    ['a word of 76 letters too long for a line breaks inside onto 3', 'a'.repeat(76), 96],
    ['a line of capitals takes 3', 'WIDE ANGLE SHOT OF A MOUNTAIN WITH SNOW, MOODY WEATHER, OVERCAST, WINTER', 96],
    [
      'capitalised words that do not fit what is left of a line start the next, taking 3',
      'Awesome Wonderful Magnificent Mountain Wilderness Meadow Mushroom Waterfall',
      96,
    ],
    [
      'a link breaking only after its slashes and hyphens takes 4',
      'https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/resolve/main/sd_xl_base_1.0.safetensors',
      116,
    ],
    ['100 lines stop at the cap of 12', Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n'), 276],
  ])('%s', (_, text, h) => {
    expect(textBox(text)).toEqual({ w: 320, h })
  })
})

it('gives a text node on the canvas the box of its own words', () => {
  const text = '海边的灯塔\n'.repeat(5)
  const node = { id: 't', type: TEXT, position: { x: 10, y: 20 }, params: { name: '文本 1', text } }
  expect(cardRect(node)).toEqual({ x: 10, y: 20, ...textBox(text) })
})
