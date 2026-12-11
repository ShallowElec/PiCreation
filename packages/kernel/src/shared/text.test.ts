import { describe, expect, it } from 'vitest'
import { cardRect } from './layout'
import { TEXT, textBox } from './text'

describe('textBox', () => {
  it.each([
    ['an empty text holds 2 lines', '', 76],
    ['three short lines hold 3', '雪\nsnow\n灯塔', 96],
    ['40 CJK characters, 2 width units each, wrap onto 3 lines of 38 units', '灯'.repeat(40), 96],
    ['a line of 76 Latin characters wraps onto 2', 'a'.repeat(76), 76],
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
