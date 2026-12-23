import type { BackendInfo, Contribution, Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import type { Crop } from './CropTool'
import { StepSettings } from './StepForm'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test. Where a chip's menu
// opens is measured against the window.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('innerWidth', 1920)
  vi.stubGlobal('innerHeight', 1080)
})

/** A step whose one setting is the model that cuts the subject out. */
const cutOut = {
  plugin: 'p',
  kind: 'editSteps',
  id: 'cut',
  data: { name: '去背景', version: 1, settings: { model: { type: 'model', title: '模型', task: 'remove-background' } } },
} as unknown as Contribution<'editSteps'>

const cutter = (id: string, name: string, backend: string) => ({
  id,
  name,
  backend,
  tiers: ['standard'],
  capabilities: ['remove-background'],
})

/** `rmbg`, offered by this machine's backend and by a platform, with no backend chosen for it yet, and `birefnet` here. */
const offering = {
  models: [cutter('rmbg', 'RMBG', 'local'), cutter('rmbg', 'RMBG', 'cloud'), cutter('birefnet', 'BiRefNet', 'local')],
  runsOn: {},
  backends: [
    { id: 'local', name: '本机', plugin: 'l', ready: true },
    { id: 'cloud', name: '云端', plugin: 'c', ready: true, cloud: true },
  ],
} as unknown as BackendInfo

const store = (backend: BackendInfo = offering) =>
  new Store(
    {
      project: { name: '海', dir: '/projects/sea' },
      document: { nodes: {}, edges: {} },
      rev: 0,
      runs: [],
      backend,
      settings: { model: '', tier: '', width: 512, height: 384, count: 1 },
      models: { models: [] },
      preferences: { taskModels: {} },
      contributions: { entries: [] },
      plugins: { plugins: [], problems: [] },
      gpu: { devices: [], holders: [], others: [], pressure: 'ok' },
      downloads: { downloads: [] },
      principal: { scopes: ['view', 'edit', 'run'] },
    } as unknown as Session,
    { state: 'idle' },
  )

const settings = (onChange: (patch: Record<string, unknown>) => void = () => undefined, models: BackendInfo = offering) => (
  <StepSettings
    store={store(models)}
    step={cutOut}
    settings={{ model: 'rmbg' }}
    input={null}
    check={undefined}
    models={models}
    cannotSelect={undefined}
    onChange={onChange}
  />
)

it('a step’s model is one chip, whose menu lists each model that can do the step once, to pick from', async () => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ models: [] } as never)
  const onChange = vi.fn()
  const page = mount(settings(onChange))
  await page.settle()
  expect(page.said()).not.toContain('BiRefNet')
  await page.click('RMBG')
  expect(page.said().filter((s) => s === 'RMBG')).toHaveLength(2)
  await page.click('BiRefNet')
  expect(onChange).toHaveBeenCalledWith({ model: 'birefnet' })
})

it('a step’s 自动 model names the model its check says it runs on in its tip', () => {
  const page = mount(
    <StepSettings
      store={store()}
      step={cutOut}
      settings={{ model: '' }}
      input={null}
      check={{ id: 's', costs: [], runs: [{ model: 'RMBG', backend: '本机' }] }}
      models={offering}
      cannotSelect={undefined}
      onChange={() => undefined}
    />,
  )
  expect(page.tagged('button').find((b) => b.class === 'chip')?.['data-tip']).toBe('模型：自动（RMBG）')
})

it('where a step’s model runs is a chip of its own, whose menu tells the kernel the place chosen', async () => {
  const runOn = vi.spyOn(api, 'runOn').mockResolvedValue(undefined)
  const page = mount(settings())
  await page.settle()
  await page.click('选择位置')
  await page.click('云端')
  expect(runOn).toHaveBeenCalledWith('rmbg', 'cloud')
})

it('a small tool’s one model, a platform’s, is chosen from the menu where an engine here could do it, as nothing else takes it', async () => {
  const onChange = vi.fn()
  const item = { id: 'b', kind: 'model', name: 'BiRefNet', state: 'available', capabilities: ['remove-background'] }
  const engine = { id: 'local', name: '本机', plugin: 'l', ready: false, library: { items: [item] } }
  const models = {
    ...offering,
    models: [cutter('cloud:cloud:c', 'BiRefNet v2', 'cloud')],
    backends: [engine, offering.backends[1]],
  } as unknown as BackendInfo
  const page = mount(
    <StepSettings
      store={store(models)}
      step={cutOut}
      settings={{ model: '' }}
      input={null}
      check={undefined}
      models={models}
      cannotSelect={undefined}
      onChange={onChange}
    />,
  )
  await page.click('自动')
  await page.click('BiRefNet v2')
  expect(onChange.mock.calls).toEqual([[{ model: 'cloud:cloud:c' }]])
})

it('自动 taken again ends the platform the card had the tool run on, for the next such step too', async () => {
  const saved = vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined)
  const model = 'cloud:cloud:c'
  const models = { ...offering, models: [cutter(model, 'BiRefNet v2', 'cloud')] } as unknown as BackendInfo
  const onChange = vi.fn()
  const page = store(models)
  const taskModels = { 'remove-background': { on: 'cloud', model }, segment: { on: 'cloud', model: 'sam' } }
  page.set({ preferences: { taskModels } as unknown as Session['preferences'] })
  const form = mount(
    <StepSettings
      store={page}
      step={cutOut}
      settings={{ model }}
      input={null}
      check={undefined}
      models={models}
      cannotSelect={undefined}
      onChange={onChange}
    />,
  )
  await form.click('BiRefNet v2')
  await form.click('自动')
  expect({ step: onChange.mock.calls, saved: saved.mock.calls.map(([p]) => p.taskModels) }).toEqual({
    step: [[{ model: '' }]],
    saved: [{ 'remove-background': null }],
  })
})

it('a step kept on a model no longer offered can still pick the one model that can do it', async () => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ models: [] } as never)
  const onChange = vi.fn()
  const page = mount(settings(onChange, { ...offering, models: [cutter('birefnet', 'BiRefNet', 'local')] }))
  await page.settle()
  await page.click('rmbg')
  await page.click('BiRefNet')
  expect(onChange).toHaveBeenCalledWith({ model: 'birefnet' })
})

it.each([
  ['widens a square picture by the same on each side', 1024, 1024, [[{ pad: { left: 398, right: 398, top: 0, bottom: 0 } }]]],
  ['does nothing to a picture 16:9 already', 1920, 1080, []],
  ['does nothing to the app’s own 16:9 size, 1344×768', 1344, 768, []],
])('扩展为 16:9 %s', async (_, width, height, changes) => {
  const outpaint = {
    plugin: 'p',
    kind: 'editSteps',
    id: 'outpaint',
    data: { name: '扩图', version: 1, settings: { pad: { type: 'pad', title: '扩展范围' } } },
  } as unknown as Contribution<'editSteps'>
  const onChange = vi.fn()
  const page = mount(
    <StepSettings
      store={store()}
      step={outpaint}
      settings={{ pad: { left: 0, top: 0, right: 0, bottom: 0 } }}
      input={{ width, height, kind: 'image' }}
      check={undefined}
      models={offering}
      cannotSelect={undefined}
      onChange={onChange}
    />,
  )
  await page.click('扩展为 16:9')
  expect(onChange.mock.calls).toEqual(changes)
})

it('greys 扩展为 16:9 on a picture 16:9 already, with its state and why in its tip', () => {
  const outpaint = {
    plugin: 'p',
    kind: 'editSteps',
    id: 'outpaint',
    data: { name: '扩图', version: 1, settings: { pad: { type: 'pad', title: '扩展范围' } } },
  } as unknown as Contribution<'editSteps'>
  const page = mount(
    <StepSettings
      store={store()}
      step={outpaint}
      settings={{ pad: { left: 0, top: 0, right: 0, bottom: 0 } }}
      input={{ width: 1920, height: 1080, kind: 'image' }}
      check={undefined}
      models={offering}
      cannotSelect={undefined}
      onChange={() => undefined}
    />,
  )
  const button = page.tagged('button').find((b) => b['aria-label'] === '扩展为 16:9')
  expect({ disabled: button?.['aria-disabled'], tip: button?.['data-tip'] }).toEqual({
    disabled: 'true',
    tip: '不支持：图片已是 16:9 或更宽',
  })
})

it.each([
  ['the ratio the stored crop has, before any is chosen', { x: 0.25, y: 0, w: 0.5, h: 1 }, { width: 2048, height: 1024 }, null, '1:1'],
  ['自由 after a ratio is chosen while the picture’s size is not known, as nothing was cut', null, null, '1:1', '自由'],
])('a crop’s ratios show %s', async (_, crop, size, click, shown) => {
  const adjust = {
    plugin: 'p',
    kind: 'editSteps',
    id: 'adjust',
    data: { name: '裁剪与调整', version: 1, settings: { crop: { type: 'crop', title: '裁剪' } } },
  } as unknown as Contribution<'editSteps'>
  const page = mount(
    <StepSettings
      store={store()}
      step={adjust}
      settings={{ crop }}
      input={size && { ...size, kind: 'image' }}
      check={undefined}
      models={offering}
      cannotSelect={undefined}
      onChange={() => undefined}
    />,
  )
  if (click) await page.click(click)
  // Buttons in the same order as their names.
  const checked = page.tagged('button').findIndex((b) => b.role === 'radio' && String(b['aria-checked']) === 'true')
  expect(page.said()[checked]).toBe(shown)
})

it('a crop’s 原比例 gives back the whole picture, whatever the crop was cut to', async () => {
  const adjust = {
    plugin: 'p',
    kind: 'editSteps',
    id: 'adjust',
    data: { name: '裁剪与调整', version: 1, settings: { crop: { type: 'crop', title: '裁剪' } } },
  } as unknown as Contribution<'editSteps'>
  const onChange = vi.fn()
  const page = mount(
    <StepSettings
      store={store()}
      step={adjust}
      settings={{ crop: { x: 0, y: (1 - 9 / 16) / 2, w: 1, h: 9 / 16 } }}
      input={{ width: 1536, height: 1536, kind: 'image' }}
      check={undefined}
      models={offering}
      cannotSelect={undefined}
      onChange={onChange}
    />,
  )
  await page.click('原比例')
  expect(onChange.mock.calls).toEqual([[{ crop: null }]])
})

it('a portrait picture’s 4:3 reads and crops as 3:4, and 对调横竖 turns that crop to 4:3', async () => {
  const adjust = {
    plugin: 'p',
    kind: 'editSteps',
    id: 'adjust',
    data: { name: '裁剪与调整', version: 1, settings: { crop: { type: 'crop', title: '裁剪' } } },
  } as unknown as Contribution<'editSteps'>
  const input = { width: 896, height: 1152, kind: 'image' as const }
  /** The crop the panel over crop `crop` makes when `label` is clicked, in pixels. */
  const clicked = async (crop: Crop | null, label: string) => {
    const onChange = vi.fn()
    const page = mount(
      <StepSettings
        store={store()}
        step={adjust}
        settings={{ crop }}
        input={input}
        check={undefined}
        models={offering}
        cannotSelect={undefined}
        onChange={onChange}
      />,
    )
    await page.click(label)
    const made = (onChange.mock.calls[0]?.[0] as { crop: Crop } | undefined)?.crop
    return made && { crop: made, pixels: `${Math.round(made.w * input.width)}×${Math.round(made.h * input.height)}` }
  }
  const upright = await clicked(null, '3:4')
  const turned = await clicked(upright?.crop ?? null, '对调横竖')
  expect([upright?.pixels, turned?.pixels]).toEqual(['864×1152', '896×672'])
})

it('a crop’s 对调横竖 shows its name beside its icon, not only in its tip', () => {
  const adjust = {
    plugin: 'p',
    kind: 'editSteps',
    id: 'adjust',
    data: { name: '裁剪与调整', version: 1, settings: { crop: { type: 'crop', title: '裁剪' } } },
  } as unknown as Contribution<'editSteps'>
  const page = mount(
    <StepSettings
      store={store()}
      step={adjust}
      settings={{ crop: null }}
      input={{ width: 896, height: 1152, kind: 'image' }}
      check={undefined}
      models={offering}
      cannotSelect={undefined}
      onChange={() => undefined}
    />,
  )
  expect(page.text()).toContain('对调横竖')
})

it.each([
  ['has no known size', null, '不支持：尺寸未知'],
  ['is square', { width: 1024, height: 1024, kind: 'image' as const }, '不支持：正方形不分横竖'],
])('a crop’s 对调横竖 is greyed with its state, and says why, while the picture %s', (_, input, tip) => {
  const adjust = {
    plugin: 'p',
    kind: 'editSteps',
    id: 'adjust',
    data: { name: '裁剪与调整', version: 1, settings: { crop: { type: 'crop', title: '裁剪' } } },
  } as unknown as Contribution<'editSteps'>
  const page = mount(
    <StepSettings
      store={store()}
      step={adjust}
      settings={{ crop: null }}
      input={input}
      check={undefined}
      models={offering}
      cannotSelect={undefined}
      onChange={() => undefined}
    />,
  )
  const swap = page.tagged('button').find((b) => b.class?.includes('crop-turn'))
  expect({ disabled: swap?.['aria-disabled'], tip: swap?.['data-tip'] }).toEqual({ disabled: 'true', tip })
})

it.each([
  ['greyed with no crop', null, true],
  ['ready with one', { x: 0.1, y: 0.1, w: 0.5, h: 0.5 }, false],
])('a crop’s 重置 is always there, so the panel does not shift: %s', (_, crop, disabled) => {
  const adjust = {
    plugin: 'p',
    kind: 'editSteps',
    id: 'adjust',
    data: { name: '裁剪与调整', version: 1, settings: { crop: { type: 'crop', title: '裁剪' } } },
  } as unknown as Contribution<'editSteps'>
  const page = mount(
    <StepSettings
      store={store()}
      step={adjust}
      settings={{ crop }}
      input={{ width: 1024, height: 1024, kind: 'image' }}
      check={undefined}
      models={offering}
      cannotSelect={undefined}
      onChange={() => undefined}
    />,
  )
  expect(
    page
      .tagged('button')
      .filter((b) => b.class === 'chip')
      .map((b) => 'disabled' in b),
  ).toEqual([disabled])
})
