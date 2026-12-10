import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Chip as Tag } from '../ui/labels'
import { besideBar, Chip, Choice, MenuAction, MenuItem } from './controls'

// React checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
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
    'beside its bar low in the window, with room to grow only down to the window’s bottom',
    box(500, 560, 560, 584),
    box(400, 300, 920, 600),
    { width: 380, height: 120 },
    DESKTOP,
    { x: 928, top: 560, height: 324 },
  ],
  [
    'beside its bar at the window’s top, scrolling, when it is taller than the window',
    box(500, 420, 560, 444),
    box(400, 300, 920, 600),
    { width: 380, height: 1200 },
    DESKTOP,
    { x: 928, top: 16, height: 868 },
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

it('a menu action that cannot be picked now stays reachable with its reason as its tip, and a click does nothing', async () => {
  const picked: string[] = []
  const why = '拼图需要选中至少两张图片'
  const page = mount(createElement(MenuAction, { icon: null, label: '拼图', disabled: why, onPick: () => picked.push('拼图') }))
  await page.click('拼图')
  expect({ row: page.tagged('button')[0], picked }).toMatchObject({ row: { 'aria-disabled': 'true', 'data-tip': why }, picked: [] })
})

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
