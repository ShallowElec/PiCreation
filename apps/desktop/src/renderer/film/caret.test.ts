import { expect, it, vi } from 'vitest'
import { keepCaret } from './caret'

/** Where the caret of a field with `before` in it, from `from` to `to`, is once others' words make it `after`. */
function moved(before: string, from: number, to: number, after: string) {
  const field = { value: before, selectionStart: from, selectionEnd: to, selectionDirection: 'forward', setSelectionRange: vi.fn() }
  vi.stubGlobal('document', { activeElement: field })
  // A field given another text has its caret at the end.
  keepCaret(() => void (field.value = after))
  return field.setSelectionRange.mock.calls
}

it.each<[string, before: string, from: number, to: number, after: string, now: [number, number]]>([
  ['before it', '灯塔亮了', 2, 2, '海边的灯塔亮了', [5, 5]],
  ['after it', '灯塔亮了', 2, 2, '灯塔亮了。起雾。', [2, 2]],
  ['on both sides of it', '灯塔\n亮了\n船', 4, 4, '一座灯塔\n亮了\n渡船', [6, 6]],
  ['around what is selected', '灯塔亮了', 0, 2, '灯塔又亮了', [0, 2]],
  ['in place of the words it was in', '海边有灯塔', 4, 4, '海边有船', [4, 4]],
])('keeps the caret at its words when others’ come %s', (_, before, from, to, after, now) => {
  expect(moved(before, from, to, after)).toEqual([[...now, 'forward']])
})

it('leaves the caret where it is when nothing in its field changes', () => {
  expect(moved('灯塔', 1, 1, '灯塔')).toEqual([])
})
