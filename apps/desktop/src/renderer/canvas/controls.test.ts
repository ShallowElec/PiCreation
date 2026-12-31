import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe } from '@picreation/kernel/shared/image'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { Chip as Tag } from '../ui/labels'
import { besideBar, Chip, Choice, MenuAction, MenuItem, NumberField, offRun, Slider, Text } from './controls'
import { ModelMenu, recipeRows } from './ModelPicker'
import { CompareMenu } from './RecipeBar'

// The page in a browser, which has no shell: the page's modules read the location at import. React checks the window
// for a focused iframe on each commit, and `act` warns unless told it runs in a test. An open menu listens on the
// window for Escape.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom })
const DESKTOP = { width: 1600, height: 900 }
const MENU = { width: 380, height: 300 }

it.each([
  [
    'right of its bar, level with its chip',
    box(500, 420, 560, 444),
    box(400, 300, 920, 600),
    MENU,
    DESKTOP,
    { x: 928, top: 420, height: 464 },
  ],
  [
    'left of a bar at the window’s right edge',
    box(1200, 420, 1260, 444),
    box(1100, 300, 1580, 600),
    MENU,
    DESKTOP,
    { x: 712, top: 420, height: 464 },
  ],
  [
    'beside its bar but up, as far as it must to stay in the window',
    box(500, 800, 560, 824),
    box(400, 700, 920, 880),
    MENU,
    DESKTOP,
    { x: 928, top: 584, height: 300 },
  ],
  [
    'beside its bar lifted whole, though two rows fit under its chip, when it is shorter than half the window',
    box(500, 780, 560, 804),
    box(400, 700, 920, 880),
    MENU,
    DESKTOP,
    { x: 928, top: 584, height: 300 },
  ],
  [
    'beside its bar low in the window, with room to grow only down to the window’s bottom',
    box(500, 560, 560, 584),
    box(400, 300, 920, 600),
    { width: 380, height: 120 },
    DESKTOP,
    { x: 928, top: 560, height: 324 },
  ],
  [
    'beside its bar level with its chip, scrolling in the room under it, when it is taller than the window',
    box(500, 420, 560, 444),
    box(400, 300, 920, 600),
    { width: 380, height: 1200 },
    DESKTOP,
    { x: 928, top: 420, height: 464 },
  ],
  [
    'beside its bar level with its chip, scrolling in the room under it, when it fits the window only lifted',
    box(500, 500, 560, 524),
    box(400, 300, 920, 600),
    { width: 380, height: 860 },
    { width: 1600, height: 971 },
    { x: 928, top: 500, height: 455 },
  ],
  [
    'above its chip, at the chip, when the chip is near the window’s foot: not one row tall under it, nor lifted across the bar away from it',
    box(500, 835, 560, 859),
    box(400, 520, 920, 910),
    { width: 380, height: 680 },
    { width: 1600, height: 971 },
    { x: 500, bottom: 827, height: 811 },
  ],
  [
    'beside its bar lifted as far as it must when it is not tall and its chip is near the window’s foot',
    box(500, 835, 560, 859),
    box(400, 520, 920, 910),
    { width: 380, height: 300 },
    { width: 1600, height: 971 },
    { x: 928, top: 655, height: 300 },
  ],
  [
    'below a bar with no room beside it',
    box(500, 200, 560, 224),
    box(100, 100, 950, 400),
    MENU,
    { width: 1000, height: 900 },
    { x: 500, top: 408, height: 476 },
  ],
  [
    'above a phone’s bar docked at the bottom, where there is more room, held by its bottom so that it grows up',
    box(20, 600, 80, 644),
    box(8, 500, 382, 760),
    { width: 358, height: 300 },
    { width: 390, height: 844 },
    { x: 16, bottom: 492, height: 476 },
  ],
  [
    'below its chip, over its bar, when a card zoomed in to the window’s size leaves no room around it',
    box(100, 300, 160, 324),
    box(-200, -500, 1200, 600),
    { width: 380, height: 400 },
    { width: 1024, height: 640 },
    { x: 100, top: 332, height: 300 },
  ],
  [
    'above its chip, over its bar, when the bar runs past the window’s foot',
    box(100, 560, 160, 584),
    box(-200, -500, 1200, 900),
    { width: 380, height: 400 },
    { width: 1024, height: 640 },
    { x: 100, bottom: 552, height: 544 },
  ],
])('a menu that must leave its bar in sight opens %s', (_, chip, bar, menu, screen, at) => {
  expect(besideBar(chip, bar, menu, screen)).toEqual(at)
})

it('the menu of what a card lacks, opened by its run button near the inspector, covers neither', () => {
  // The selected card's rows in a window 1600 wide whose inspector starts at x 1260: its model and 缺 1 项, then its run
  // button; the menu is one row naming the model and its two ways.
  const chip = box(1075, 836, 1120, 856)
  const run = box(1020, 866, 1135, 886)
  const inspector = box(1260, 60, 1580, 960)
  const menu = { width: 500, height: 40 }
  const at = offRun(chip, box(814, 510, 1134, 900), menu, { width: 1260, height: 971 })
  const top = 'top' in at ? at.top : at.bottom - menu.height
  const drawn = box(at.x, top, at.x + menu.width, top + menu.height)
  const meets = (a: typeof drawn, b: typeof drawn) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
  expect({ run: meets(drawn, run), inspector: meets(drawn, inspector) }).toEqual({ run: false, inspector: false })
})

it('the menu of what a card lacks, opened from its 缺 1 项 at the card’s right, stays over that card, off the next one', () => {
  // A card 95–380 wide with its 缺 1 项 at its right, the next card from x 482, and the menu of one model's two ways.
  const chip = box(322, 668, 365, 686)
  const next = box(482, 570, 710, 830)
  const menu = { width: 280, height: 64 }
  const at = offRun(chip, box(95, 340, 380, 730), menu, { width: 1260, height: 971 })
  expect({ x: at.x, clear: at.x + menu.width <= next.left }).toEqual({ x: 100, clear: true })
})

it('a wide chip on a card opens its menu clear of the inspector beside the card', async () => {
  // A card selected in a window 1600 × 900 whose inspector starts at x 1260, with its 运行于 chip in its control row.
  const rect = (left: number, top: number, right: number, bottom: number) => ({
    ...box(left, top, right, bottom),
    width: right - left,
    height: bottom - top,
  })
  const inspector = { getBoundingClientRect: () => rect(1260, 60, 1580, 880) }
  const canvas = { querySelector: (query: string) => (query === ':scope > .inspector' ? inspector : null) }
  const card = { getBoundingClientRect: () => rect(800, 300, 1120, 860), closest: (query: string) => (query === '.canvas' ? canvas : null) }
  const page = mount(null)
  // The fake page lays nothing out: the chip's parts sit in the card's row, and the menu takes a wide menu's size.
  const make = document.createElement
  document.createElement = ((tag: string) => {
    const made = make(tag)
    if (tag === 'span')
      Object.assign(made, {
        closest: (query: string) => (query.split(', ').includes('.card2d') ? card : null),
        getBoundingClientRect: () => rect(900, 800, 1000, 826),
      })
    if (tag === 'div') Object.assign(made, { offsetWidth: MENU.width, scrollHeight: MENU.height })
    return made
  }) as typeof document.createElement
  page.show(createElement(Chip, { label: '演示引擎', wide: true, children: () => '本机' }))
  await page.click('演示引擎')
  const left = parseFloat(String(page.styleOf('menu')?.left))
  expect(left + MENU.width).toBeLessThanOrEqual(1260)
})

it('a row of choices is one stop for Tab, on the choice picked, and is read out by its name', () => {
  const options = ['跟随系统', '慢', '标准'].map((label) => ({ value: label, label }))
  const html = renderToStaticMarkup(createElement(Choice, { label: '动画速度', value: '慢', options, onChange: () => undefined }))
  const stops = [...html.matchAll(/tabindex="(-?\d)"[^>]*>([^<]+)</g)].map(([, at, name]) => [name, at])
  expect([html.match(/aria-label="([^"]+)"/)?.[1], stops]).toEqual([
    '动画速度',
    [
      ['跟随系统', '-1'],
      ['慢', '0'],
      ['标准', '-1'],
    ],
  ])
})

const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
/** Model M, which runs here, and model N, whose engine is installed but not running. */
const INFO = {
  models: [
    { id: 'm', name: 'M', backend: 'b', tiers: [''], capabilities: ['text-to-image'] },
    { id: 'n', name: 'N', backend: 'c', tiers: [''], capabilities: ['text-to-image'] },
  ],
  backends: [
    { id: 'b', name: '引擎', plugin: 'p', ready: true, offers },
    {
      id: 'c',
      name: '停着的引擎',
      plugin: 'q',
      ready: false,
      offers,
      library: { items: [{ id: 'e', kind: 'engine', name: 'E', state: 'installed' }] },
    },
  ],
  runsOn: {},
} as unknown as BackendInfo
const RECIPE = defaultRecipe({ model: 'm', tier: '', width: 512, height: 512, count: 1 }, INFO)

/** Why N cannot be picked: its engine is installed but not running. */
const STOPPED = '未启动：「停着的引擎」没有运行'

/** Each row that cannot be picked now: what it is mounted in, given where a pick lands, the row's name and its tip. */
const GREYED: [string, (picked: string[]) => Promise<ReturnType<typeof mount>>, string, string][] = [
  [
    'a menu action',
    async (picked) =>
      mount(
        createElement(MenuAction, { icon: null, label: '拼图', disabled: '拼图需要选中至少两张图片', onPick: () => picked.push('拼图') }),
      ),
    '拼图',
    '拼图需要选中至少两张图片',
  ],
  [
    'a model in the 对比 menu',
    async (picked) =>
      mount(
        createElement(CompareMenu, {
          backend: INFO,
          envs: [],
          recipe: RECIPE,
          roles: [],
          also: [],
          toggle: ({ model }) => picked.push(model),
        }),
      ),
    '同时用 N 生成',
    STOPPED,
  ],
  [
    'a model in the model picker, among the ones that cannot run',
    async (picked) => {
      vi.spyOn(api, 'queryModels').mockResolvedValue({ models: [], total: 0 } as unknown as Awaited<ReturnType<typeof api.queryModels>>)
      const session = {
        document: { nodes: {}, edges: {} },
        runs: [],
        envs: [],
        contributions: { entries: [] },
        preferences: {},
        principal: { scopes: ['view', 'edit', 'run'] },
      }
      const page = mount(
        createElement(ModelMenu, {
          store: new Store(session as unknown as Session, { state: 'idle' }),
          doc: { nodes: {}, edges: {} },
          info: INFO,
          library: [],
          gpu: { devices: [], holders: [], others: [], pressure: 'ok' },
          listed: recipeRows(INFO, RECIPE, []),
          picked: 'm',
          tier: '',
          pick: (model) => picked.push(model),
          close: () => undefined,
          onKeys: () => undefined,
        }),
      )
      await page.click('显示不可用的 1 个')
      return page
    },
    'N',
    STOPPED,
  ],
]

it.each(GREYED)(
  '%s that cannot be picked now stays reachable with its reason as its tip, and a click does nothing',
  async (_, shown, name, reason) => {
    const picked: string[] = []
    const page = await shown(picked)
    await page.click(name)
    const greyed = page.tagged('button').filter((b) => b['aria-disabled'] === 'true')
    expect({ shown: page.said().includes(name), tipped: greyed.map((b) => b['data-tip']), picked }).toEqual({
      shown: true,
      tipped: [reason],
      picked: [],
    })
  },
)

it('a chip that opens a menu ends in ⌄, and a static one has none', () => {
  const menu = renderToStaticMarkup(createElement(Chip, { label: '标准', children: () => null }))
  const still = renderToStaticMarkup(createElement(Tag, null, '标准'))
  expect([menu.includes('chip-chevron"><svg'), still.includes('<svg')]).toEqual([true, false])
})

it('of a menu’s choices, the picked one shows ✓ in a column the others keep empty, so their details line up', () => {
  const row = (picked: boolean) =>
    renderToStaticMarkup(
      createElement(MenuItem, {
        picked,
        onPick: () => undefined,
        children: ['方形', createElement('span', { key: 'size', className: 'quiet-inline' }, '1024×1024')],
      }),
    )
  const picked = row(true)
  expect({
    check: picked.includes('<span class="menu-check" aria-hidden="true">✓</span>'),
    same: picked.replace('true', 'false').replace('✓', ''),
  }).toEqual({
    check: true,
    same: row(false),
  })
})

it.each([
  ['sends a number typed in with Enter, which stays in the field', '28', 'Enter', 28],
  ['keeps a number typed past the slider’s end at its end', '99', 'Enter', 60],
  ['puts a number typed between steps on the nearest one', '7.3', 'Enter', 7],
  ['moves it a step with ↑', null, 'ArrowUp', 21],
])('a slider’s value %s', async (_, typed, key, sent) => {
  const commit = vi.fn()
  const page = mount(createElement(Slider, { name: '步数', value: 20, min: 1, max: 60, step: 1, onCommit: commit }))
  if (typed !== null) await page.type('步数数值', typed)
  const kept = await page.press('步数数值', key)
  expect({ sent: commit.mock.calls, kept }).toEqual({ sent: [[sent]], kept: true })
})

/** Turns the wheel over the slider value read out as `name`, as `turns` say; counts the turns kept from scrolling the panel. */
async function turnWheel(page: ReturnType<typeof mount>, name: string, turns: { deltaY: number; deltaMode: number }[]) {
  let held = 0
  for (const turn of turns) await page.fire('wheel', name, { ...turn, preventDefault: () => held++ })
  return held
}

const swipe = Array.from({ length: 30 }, () => ({ deltaY: -10, deltaMode: 0 }))
const notches = (deltaY: number, deltaMode: number, n = 3) => Array.from({ length: n }, () => ({ deltaY, deltaMode }))

it.each([
  ['a trackpad’s swipe, in many small turns', swipe],
  ['a mouse wheel’s notches, in px', notches(-100, 0)],
  ['a mouse wheel’s notches, in lines', notches(-3, 1)],
])('a slider’s value moves at once by how far the wheel turns, and is sent once the wheel rests: %s', async (_, turns) => {
  vi.useFakeTimers()
  const commit = vi.fn()
  const page = mount(createElement(Slider, { name: '步数', value: 20, min: 1, max: 60, step: 1, onCommit: commit }))
  await page.fire('focusin', '步数数值')
  await turnWheel(page, '步数数值', turns)
  const turning = { shown: page.valueOf('步数数值'), sent: commit.mock.calls.length }
  await page.settle(() => vi.advanceTimersByTime(200))
  vi.useRealTimers()
  expect({ turning, sent: commit.mock.calls }).toEqual({ turning: { shown: '23', sent: 0 }, sent: [[23]] })
})

it('each turn of the wheel moves a slider’s value a step at least, as a slow notch on macOS turns it about 4 px', async () => {
  vi.useFakeTimers()
  const commit = vi.fn()
  const page = mount(createElement(Slider, { name: '步数', value: 20, min: 1, max: 60, step: 1, onCommit: commit }))
  await page.fire('focusin', '步数数值')
  for (const notch of notches(-4.000244140625, 0)) {
    await turnWheel(page, '步数数值', [notch])
    await page.settle(() => vi.advanceTimersByTime(200))
  }
  vi.useRealTimers()
  expect(commit.mock.calls).toEqual([[21], [22], [23]])
})

it('a slider’s value moved a step by a short turn of the wheel moves no further for a hand’s small back-and-forth in that turn', async () => {
  vi.useFakeTimers()
  const commit = vi.fn()
  const page = mount(createElement(Slider, { name: '步数', value: 20, min: 1, max: 60, step: 1, onCommit: commit }))
  await page.fire('focusin', '步数数值')
  await turnWheel(
    page,
    '步数数值',
    [-4, 3, -2, 5, -3, 4].map((deltaY) => ({ deltaY, deltaMode: 0 })),
  )
  const shown = page.valueOf('步数数值')
  await page.settle(() => vi.advanceTimersByTime(200))
  vi.useRealTimers()
  expect({ shown, sent: commit.mock.calls }).toEqual({ shown: '21', sent: [[21]] })
})

it('a slider’s value turned past its end comes back as soon as the wheel turns back', async () => {
  const page = mount(createElement(Slider, { name: '步数', value: 58, min: 1, max: 60, step: 1, onCommit: vi.fn() }))
  await page.fire('focusin', '步数数值')
  await turnWheel(page, '步数数值', [...notches(-100, 0, 5), { deltaY: 100, deltaMode: 0 }])
  expect(page.valueOf('步数数值')).toBe('59')
})

it('once Enter has sent a slider’s value, the wheel over it scrolls the panel until the value is clicked', async () => {
  const page = mount(createElement(Slider, { name: '步数', value: 20, min: 1, max: 60, step: 1, onCommit: vi.fn() }))
  await page.fire('focusin', '步数数值')
  await page.type('步数数值', '28')
  await page.press('步数数值', 'Enter')
  const sent = { held: await turnWheel(page, '步数数值', notches(-100, 0, 1)), shown: page.valueOf('步数数值') }
  await page.fire('pointerdown', '步数数值')
  const clicked = { held: await turnWheel(page, '步数数值', notches(-100, 0, 1)), shown: page.valueOf('步数数值') }
  expect({ sent, clicked }).toEqual({ sent: { held: 0, shown: '28' }, clicked: { held: 1, shown: '29' } })
})

it.each([
  ['↑', 'ArrowUp', '1048'],
  ['↓', 'ArrowDown', '1000'],
])('a whole number’s field moves by its step with each %s, and sends what it comes to once, when the key rests', async (_, key, to) => {
  vi.useFakeTimers()
  const commit = vi.fn()
  const page = mount(createElement(NumberField, { name: '宽', value: 1024, min: 64, max: 2048, step: 8, onCommit: commit }))
  const kept = []
  for (let i = 0; i < 3; i++) {
    kept.push(await page.press('宽', key))
    await page.fire('keyup', '宽', { key })
  }
  const pressed = { shown: page.valueOf('宽'), sent: commit.mock.calls.length }
  await page.settle(() => vi.advanceTimersByTime(200))
  vi.useRealTimers()
  expect({ kept, pressed, sent: commit.mock.calls }).toEqual({
    kept: [true, true, true],
    pressed: { shown: to, sent: 0 },
    sent: [[Number(to)]],
  })
})

it.each([
  ['↑ from a value off its steps goes up to the next step', 1023, 2048, 'ArrowUp', '1024', [[1024]]],
  ['↓ from a value off its steps goes down to the next step', 1023, 2048, 'ArrowDown', '1016', [[1016]]],
  ['↑ at its highest step stays there, short of a most that is off its steps', 2040, 2047, 'ArrowUp', '2040', []],
])('a whole number’s field on steps of 8: %s, which it shows and sends', async (_, value, max, key, shown, sent) => {
  vi.useFakeTimers()
  const commit = vi.fn()
  const page = mount(createElement(NumberField, { name: '宽', value, min: 64, max, step: 8, onCommit: commit }))
  await page.press('宽', key)
  await page.fire('keyup', '宽', { key })
  const pressed = page.valueOf('宽')
  await page.settle(() => vi.advanceTimersByTime(200))
  vi.useRealTimers()
  expect({ pressed, sent: commit.mock.calls }).toEqual({ pressed: shown, sent })
})

/** The field 宽 for a whole number of 64–2048 on steps of 8, showing `value`, which sends to `commit`. */
const widthField = (value: number, commit: (v: number) => void) =>
  createElement(NumberField, { name: '宽', value, min: 64, max: 2048, step: 8, onCommit: commit })

/** Presses ↑ in the field 宽 and lets it go. */
async function up(page: ReturnType<typeof mount>) {
  await page.press('宽', 'ArrowUp')
  await page.fire('keyup', '宽', { key: 'ArrowUp' })
}

it.each<[string, (page: ReturnType<typeof mount>) => Promise<void>, string]>([
  [
    '↑ pressed twice',
    async (page) => {
      await up(page)
      await up(page)
    },
    '1048',
  ],
  ['a number typed', (page) => page.type('宽', '1200'), '1200'],
])('a whole number’s field keeps %s after it sent a value, as that value comes back, and sends it', async (_, enter, to) => {
  vi.useFakeTimers()
  const commit = vi.fn()
  const page = mount(widthField(1024, commit))
  await up(page)
  await page.settle(() => vi.advanceTimersByTime(200))
  await enter(page)
  page.show(widthField(1032, commit))
  const shown = page.valueOf('宽')
  await page.press('宽', 'Enter')
  vi.useRealTimers()
  expect({ shown, sent: commit.mock.calls }).toEqual({ shown: to, sent: [[1032], [Number(to)]] })
})

it('a whole number’s field keeps the value ↑ moved it to while another value comes in, and sends it once the key rests', async () => {
  vi.useFakeTimers()
  const commit = vi.fn()
  const page = mount(widthField(1024, commit))
  await up(page)
  page.show(widthField(1100, commit))
  const shown = page.valueOf('宽')
  await page.settle(() => vi.advanceTimersByTime(200))
  vi.useRealTimers()
  expect({ shown, sent: commit.mock.calls }).toEqual({ shown: '1032', sent: [[1032]] })
})

it('a whole number’s field sends what is typed after ↑, not where ↑ moved it', async () => {
  vi.useFakeTimers()
  const commit = vi.fn()
  const page = mount(widthField(1024, commit))
  await up(page)
  await page.type('宽', '1200')
  await page.press('宽', 'Enter')
  await page.settle(() => vi.advanceTimersByTime(200))
  vi.useRealTimers()
  expect(commit.mock.calls).toEqual([[1200]])
})

it('a whole number’s field off its steps, as a size another app made, is left as it is when it goes without a change', async () => {
  const commit = vi.fn()
  const page = mount(createElement(NumberField, { name: '宽', value: 1023, min: 64, max: 2048, step: 8, onCommit: commit }))
  await page.press('宽', 'Enter')
  page.show(createElement('p'))
  expect(commit.mock.calls).toEqual([])
})

it.each([
  ['a number', '10'],
  ['the number with its sign', '10%'],
])('a percent slider’s value takes %s typed as it reads, in percent', async (_, typed) => {
  const commit = vi.fn()
  const percent = (v: number) => `${Math.round(v * 100)}%`
  const page = mount(
    createElement(Slider, { name: '强度', value: 0.25, min: 0, max: 1, step: 0.01, format: percent, scale: 100, onCommit: commit }),
  )
  await page.type('强度数值', typed)
  await page.press('强度数值', 'Enter')
  expect(commit.mock.calls).toEqual([[0.1]])
})

it('keeps what is being written as others change the text, and sends it with what it was begun on', async () => {
  const onCommit = vi.fn()
  const text = (value: string) => createElement(Text, { value, className: 'words', placeholder: '写', onCommit })
  const page = mount(text('灯塔'))
  await page.type('写', '灯塔亮了')
  page.show(text('夜里的灯塔'))
  expect(page.valueOf('写')).toBe('灯塔亮了')
  await page.fire('focusout', 'words')
  expect([onCommit.mock.calls, page.valueOf('写')]).toEqual([[['灯塔亮了', '灯塔']], '夜里的灯塔'])
})
