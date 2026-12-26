import { assetUrl } from '@picreation/kernel/shared/api'
import { defaultRecipe } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Transparent } from './Transparent'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const recipe = defaultRecipe(
  { model: 'm', tier: '', width: 512, height: 512, count: 1 },
  { models: [], samplers: [], schedulers: [], capabilities: [], controls: [] },
  '白色背景上的猫',
)
const asset = `${'a'.repeat(64)}.png`
const ncnn = 'picreation.backend-ncnn'

it('toggles only the transparency request, guarded by the settings visible at each click', async () => {
  const edit = { set: vi.fn(), roles: () => [] }
  const before = { [ncnn]: { strength: 1 }, other: { words: '花' } }
  const page = mount(<Transparent recipe={{ ...recipe, plugins: before }} edit={edit} />)
  expect(page.said()).toEqual(['透明'])
  await page.click('透明')
  const on = { ...before, [ncnn]: { strength: 1, transparent: true } }
  expect(edit.set.mock.calls).toEqual([[{ plugins: on }, { plugins: before }]])
  const updated = { ...on, other: { words: '树' } }
  page.show(<Transparent recipe={{ ...recipe, plugins: updated }} edit={edit} />)
  await page.click('透明')
  expect(edit.set.mock.calls[1]).toEqual([{ plugins: { ...before, other: updated.other } }, { plugins: updated }])
})

it.each<[number[], string]>([
  [[255, 255], '全不透明'],
  [[255, 0], '透明 1 像素'],
  [[1, 254], '半透明 2 像素'],
  [[0, 128], '透明 1 像素 · 半透明 1 像素'],
  [[0, 0], '全透明，没有可见像素'],
])('inspects the original only on demand and reports alpha %j independently of the request', async (alpha, expected) => {
  const edit = { set: vi.fn(), roles: () => [] }
  const page = mount(<Transparent recipe={{ ...recipe, plugins: { [ncnn]: { transparent: true } } }} edit={edit} asset={asset} />)
  expect(page.tagged('img')).toEqual([])
  await page.click('检查透明度')
  expect(page.tagged('img')[0]?.src).toBe(assetUrl(asset))
  const make = document.createElement
  const data = new Uint8ClampedArray(alpha.flatMap((a) => [0, 127, 255, a]))
  const context = { drawImage() {}, clearRect() {}, getImageData: () => ({ data }) }
  vi.spyOn(document, 'createElement').mockImplementation((tag: string) =>
    Object.assign(make(tag), tag === 'canvas' ? { getContext: () => context } : {}),
  )
  await page.fire('load', 'alpha-original', {}, { naturalWidth: 2, naturalHeight: 1 })
  expect(page.text()).toContain(expected)
  expect(edit.set).not.toHaveBeenCalled()
})

it('changes only the preview background and drops the previous verdict as the picture changes', async () => {
  const edit = { set: vi.fn(), roles: () => [] }
  const page = mount(<Transparent recipe={recipe} edit={edit} asset={asset} />)
  await page.click('检查透明度')
  await page.fire('load', 'alpha-original', {}, { naturalWidth: 1, naturalHeight: 1 })
  for (const name of ['深色', '浅色', '棋盘']) {
    await page.click(name)
    expect(page.tagged('div').some((attrs) => attrs['data-background'] === name)).toBe(true)
    expect(page.text()).toContain('全透明')
  }
  page.show(<Transparent recipe={recipe} edit={edit} asset={`${'b'.repeat(64)}.png`} />)
  expect(page.text()).not.toContain('全透明')
  await page.fire('error', 'alpha-original')
  expect(page.text()).toContain('原图加载失败')
  await page.click('关闭透明度检查')
  expect(page.tagged('dialog')).toEqual([])
  expect(edit.set).not.toHaveBeenCalled()
})
