import type { NodeRecord } from '@picreation/core'
import { changesOf } from '@picreation/kernel/testing'
import { defaultRecipe } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Changed } from './Changed'
import type { Names } from './words'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1', origin: 'http://127.0.0.1:47620' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const NAMES = { backend: { models: [], backends: [] }, models: { models: [], folders: [], found: [] }, contributions: { entries: [] } }
const RECIPE = defaultRecipe(
  { model: 'cloud', tier: 'high', width: 64, height: 64, count: 1 },
  { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
)
const picture = (recipe: object) =>
  ({
    id: 'p',
    type: 'image',
    position: { x: 0, y: 0 },
    params: { name: '灯塔', recipe: { ...RECIPE, ...recipe }, results: [], current: 0, size: 256 },
  }) as unknown as NodeRecord

/** The lines of what turning the settings `was` of a card into `is` changed, as the kernel records it. */
function lines(was: object, is: object) {
  const after = picture(is)
  const { changes = [] } = changesOf(
    [{ table: 'nodes', id: 'p', before: picture(was), after }],
    { nodes: { p: after }, edges: {} } as unknown as Parameters<typeof changesOf>[1],
    (text) => text,
  )
  return mount(<Changed changes={changes} names={NAMES as unknown as Names} />)
}

const COUNTED = Array.from({ length: 3000 }, (_, i) => i).join(' ')
const LONG = '海边的灯塔，浪花拍打着礁石，远处有一艘归航的渔船，天空布满厚厚的云层，画面安静而辽阔'

it('has a line for each field, with what it was and is', () => {
  const { text } = lines({ prompt: '白天', seed: 1, steps: 4 }, { prompt: '夜景', seed: 11, steps: 4 })
  expect(text()).toBe('提示词白天 → 夜景种子1 → 11')
})

it.each([
  ['at the end', LONG, `${LONG}，月光`, '…，画面安静而辽阔，月光'],
  ['in the middle', LONG, LONG.replace('归航', '远去'), '…礁石，远处有一艘归航远去的渔船，天空布满…'],
  ['past what fits a line', 'a'.repeat(900) + '日' + 'b'.repeat(900), 'a'.repeat(900) + '月' + 'b'.repeat(900), '…aaaaaaaa日月bbbbbbbb…'],
  ['in two places', LONG, `清晨${LONG}，黄昏`, '清晨海边的灯塔，浪花…，画面安静而辽阔，黄昏'],
  [
    'in two places within it',
    LONG,
    LONG.replace('浪花', '海鸥').replace('厚厚', '薄薄'),
    '海边的灯塔，浪花海鸥拍打着礁石，远处…的渔船，天空布满厚厚薄薄的云层，画面安静…',
  ],
  ['near the start of a text not kept whole', `日${COUNTED}`, `月光${COUNTED}`, '日月光0 1 2 3 …'],
  ['deep in a text not kept whole', 'a'.repeat(9000) + '日', 'a'.repeat(9000) + '月', '…aaaaaaaa日月'],
])('shows of a long text only what differs, %s, and the whole of it at a press', async (_, was, is, shown) => {
  const view = lines({ prompt: was }, { prompt: is })
  expect(view.text()).toBe(`提示词${shown}`)
  if (is.length > 2000) return
  await view.fire('click', 'change-text')
  expect(view.text()).toBe(`提示词${was}${is}`)
})

it('marks in the whole of a long text each place that differs', async () => {
  const view = lines({ prompt: LONG }, { prompt: `清晨${LONG.replace('归航', '远去')}` })
  await view.fire('click', 'change-text')
  expect(view.tagged('mark')).toHaveLength(3)
})

it('marks the first places of a long text that is changed throughout, and the rest as one, as telling all apart takes seconds', async () => {
  // No character twice, so that only what stands between two changes is shared.
  const was = Array.from({ length: 1900 }, (_, i) => String.fromCodePoint(0x4e00 + i))
  const is = was.map((char, i) => (i % 10 === 9 ? '，' : char))
  const view = lines({ prompt: was.join('') }, { prompt: is.join('') })
  await view.fire('click', 'change-text')
  const marks = view.tagged('mark').length
  expect(marks).toBeGreaterThan(2)
  expect(marks).toBeLessThan(40)
  expect(view.text()).toContain(is.join(''))
})
