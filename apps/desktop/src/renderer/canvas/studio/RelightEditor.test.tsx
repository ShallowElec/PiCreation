import { IMAGE } from '@picreation/kernel/shared/image'
import { studioProblem, type StudioMedia } from '@picreation/kernel/shared/studio'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { openProject } from '../../fakeProject'
import type { EditorProps } from './fields'
import { RelightEditor } from './RelightEditor'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => {
  vi.restoreAllMocks()
})

type Draft = Pick<EditorProps<'relight'>, 'spec' | 'media'>
const source: StudioMedia = { kind: 'image', asset: `${'a'.repeat(64)}.png`, width: 400, height: 800 }
const background: StudioMedia = { kind: 'image', asset: `${'b'.repeat(64)}.png`, width: 1280, height: 720 }
const cutout: StudioMedia = { kind: 'image', asset: `${'c'.repeat(64)}.png`, width: 600, height: 400 }
const start: Draft = { spec: { kind: 'relight', mode: 'light', x: 0.3, y: 0.1, strength: 0.5, color: '#EEFFBB' }, media: [source] }

function editor() {
  const params = { name: '湖畔', recipe: null, current: 0, results: [background], size: 240 }
  const nodes = {
    b: { id: 'b', type: IMAGE, position: { x: 0, y: 0 }, params },
    c: { id: 'c', type: IMAGE, position: { x: 240, y: 0 }, params: { ...params, name: '商品抠图', results: [cutout] } },
  }
  const { store } = openProject([], { nodes, edges: {} }, { principal: { scopes: ['view', 'edit'] } })
  const saved: Draft[] = []
  function Panel() {
    const [draft, update] = useState(start)
    const [prompt, write] = useState('陶瓷杯')
    return (
      <>
        <RelightEditor
          {...draft}
          store={store}
          tool={{ kind: 'relight' }}
          prompt={prompt}
          setPrompt={write}
          set={(spec, media = draft.media, text = prompt) => {
            const next = { spec, media }
            saved.push(next)
            update(next)
            write(text)
          }}
        />
        <textarea aria-label="全局提示词" value={prompt} onChange={(e) => write(e.target.value)} />
      </>
    )
  }
  const page = mount(<Panel />)
  const pointer = (type: string, clientX: number, clientY: number) =>
    page.fire(
      type,
      '光源位置',
      { pointerId: 1, isPrimary: true, button: 0, clientX, clientY },
      { getBoundingClientRect: () => ({ left: 80, top: 20, width: 200, height: 400 }) },
    )
  return { page, pointer, saved, current: () => saved.at(-1)! }
}

it('normalizes on a portrait, drops cancelled light drags and commits a release outside the image once', async () => {
  const { page, pointer, saved, current } = editor()
  await page.fire('load', 'studio-surface-source')
  await pointer('pointerdown', 130, 320)
  expect(page.styleOf('relight-source')).toMatchObject({ left: '25%', top: '75%' })
  await page.key('Escape')
  await pointer('pointerup', 150, 110)
  expect(page.styleOf('relight-source')).toMatchObject({ left: '30%', top: '10%' })
  await pointer('pointerdown', 180, 220)
  await pointer('pointermove', 100, 200)
  await pointer('pointerup', 70, 120)
  expect(saved).toEqual([{ media: [source], spec: { ...start.spec, x: 0, y: 0.25 } }])
  await page.key('ArrowRight')
  expect(current().spec).toMatchObject({ x: 0.01, y: 0.25 })
})

it('does not allow placing the light over an unreadable foreground', async () => {
  const { page, pointer, saved } = editor()
  await page.fire('error', 'studio-surface-source')
  await pointer('pointerdown', 180, 220)
  await pointer('pointerup', 190, 260)
  expect(saved).toEqual([])
  expect(page.text()).toContain('原图无法读取')
})

it('guides backlighting in the same edit as its light, preserving manually edited prompt text on preset changes', async () => {
  const { page, current, saved } = editor()
  await page.click('逆光')
  expect(saved).toHaveLength(1)
  const hint = page.valueOf('全局提示词')
  expect(hint).toContain('陶瓷杯')
  expect(hint).toContain('backlighting')
  expect(current().spec.y).toBeLessThan(0.5)
  await page.click('逆光')
  expect(page.valueOf('全局提示词')).toBe(hint)
  await page.click('左侧光')
  expect(page.valueOf('全局提示词')).toBe('陶瓷杯')
  await page.click('逆光')
  await page.type('全局提示词', `${hint}, mist`)
  await page.click('冷月')
  expect(page.valueOf('全局提示词')).toBe(`${hint}, mist`)
})

it('fits the board to a new cutout without dropping the previously chosen backdrop', async () => {
  const { page, current } = editor()
  await page.click('添加背景图')
  await page.click('选择素材：湖畔')
  await page.click('更换前景图')
  await page.click('选择素材：商品抠图')
  expect(current()).toEqual({ spec: { ...start.spec, mode: 'background' }, media: [cutout, background] })
  expect(page.styleOf('studio-surface-board')?.aspectRatio).toBe('600 / 400')
})

it('applies presets and custom light settings without losing the background, then removes only that input', async () => {
  const { page, current } = editor()
  await page.click('添加背景图')
  await page.click('选择素材：湖畔')
  await page.click('暖阳')
  expect(current().spec).toMatchObject({ mode: 'background', x: 0.85, y: 0.22 })
  await page.click('左侧光')
  await page.type('光源颜色', '#44ccff')
  await page.type('光照强度', '0.35')
  await page.fire('pointerup', '光照强度')
  const light = { ...start.spec, x: 0, y: 0.5, color: '#44CCFF', strength: 0.35 }
  expect(current()).toEqual({ spec: { ...light, mode: 'background' }, media: [source, background] })
  expect(studioProblem(current(), { kind: 'relight' }, 'image')).toBeNull()
  await page.click('移除背景图')
  expect(current()).toEqual({ spec: light, media: [source] })
})
