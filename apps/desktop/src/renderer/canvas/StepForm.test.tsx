import type { BackendInfo, Contribution, Session } from '@picreation/kernel/shared/api'
import type { StepCheck } from '@picreation/kernel/shared/steps'
import { expect, it, onTestFinished, vi } from 'vitest'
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

const typing = { onType: vi.fn(), onLeave: vi.fn() }

const settings = (onChange: (patch: Record<string, unknown>) => void = () => undefined, models: BackendInfo = offering) => (
  <StepSettings
    store={store(models)}
    step={cutOut}
    settings={{ model: 'rmbg' }}
    input={null}
    check={undefined}
    models={models}
    {...typing}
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
      {...typing}
      onChange={() => undefined}
    />,
  )
  expect(page.tagged('button').find((b) => b.class === 'chip')?.['data-tip']).toBe('模型：自动（RMBG）')
})

it.each([
  ['may use the picture’s words and shows 重绘幅度', 'the step’s model takes a mask', 'sdxl', 'klein', '留空则使用原图的提示词', true],
  ['asks for words and has no 重绘幅度', 'the step’s model is shown what to redraw', 'klein', 'sdxl', '描述选区里要画什么', false],
  ['asks for words and has no 重绘幅度', 'the picture’s own is, and the step names none', '', 'klein', '描述选区里要画什么', false],
])('a redraw %s where %s', (_, __, model, own, hint, there) => {
  const redraw = {
    ...cutOut,
    data: {
      name: '局部重绘',
      version: 1,
      settings: {
        prompt: {
          type: 'text',
          title: '提示词',
          placeholder: '留空则使用原图的提示词',
          unmasked: { placeholder: '描述选区里要画什么', required: '写下选区里要画什么' },
        },
        strength: { type: 'number', title: '重绘幅度', min: 0.1, max: 1, format: 'percent', strength: true },
        model: { type: 'model', title: '模型', task: 'inpaint' },
      },
    },
  } as unknown as Contribution<'editSteps'>
  const shown = { redraw: { as: 'fill', colour: '#ff00ff', words: 'Paint {prompt}.' } }
  const models = {
    ...offering,
    models: [
      { ...cutter('sdxl', 'SDXL', 'local'), capabilities: ['inpaint'] },
      { ...cutter('klein', 'klein', 'local'), capabilities: ['instruct-edit', 'inpaint'], selection: shown },
    ],
  } as unknown as BackendInfo
  const page = mount(
    <StepSettings
      store={store(models)}
      step={redraw}
      settings={{ prompt: '', strength: 1, model }}
      input={null}
      check={undefined}
      models={models}
      own={own}
      {...typing}
      onChange={() => undefined}
    />,
  )
  expect(page.tagged('textarea').map((t) => t.placeholder)).toEqual([hint])
  expect(page.tagged('input').some((i) => i['aria-label'] === '重绘幅度')).toBe(there)
})

it.each<[string, StepCheck | undefined, BackendInfo['models'], boolean]>([
  ['before its check answers, so that nothing moves as it does', undefined, offering.models, true],
  ['not once that knows of none', { id: 's', costs: [] }, offering.models, false],
  ['not while no model can do it', undefined, [], false],
])('keeps a place for where 自动 runs %s', (_, check, models, kept) => {
  const page = mount(
    <StepSettings
      store={store({ ...offering, models })}
      step={cutOut}
      settings={{ model: '' }}
      input={null}
      check={check}
      models={{ ...offering, models }}
      {...typing}
      onChange={() => undefined}
    />,
  )
  expect(page.text().includes('运行于')).toBe(kept)
})

it('a step can select its only capable place directly without changing its model or authorizing another task', async () => {
  const runOn = vi.spyOn(api, 'runOn').mockResolvedValue(undefined)
  onTestFinished(() => runOn.mockRestore())
  const onChange = vi.fn()
  const models = offering.models.map((m) => (m.id === 'rmbg' && m.backend === 'local' ? { ...m, capabilities: ['inpaint'] } : m))
  const page = mount(settings(onChange, { ...offering, models }))
  expect(page.text()).toContain('价格未知')
  expect(runOn).not.toHaveBeenCalled()
  await page.click('选用云端「云端」，价格未知')
  expect(runOn.mock.calls).toEqual([['rmbg', 'cloud']])
  expect(onChange).not.toHaveBeenCalled()
})

it('where a step’s model runs is a chip of its own, whose menu tells the kernel the place chosen', async () => {
  const runOn = vi.spyOn(api, 'runOn').mockResolvedValue(undefined)
  const page = mount(settings())
  await page.settle()
  await page.click('未选运行位置')
  await page.click('云端')
  expect(runOn).toHaveBeenCalledWith('rmbg', 'cloud')
})

it.each([
  ['a platform’s', { backend: 'cloud' }],
  ['one that is shown what to do', { selection: { erase: { as: 'fill', colour: '#ff00ff', words: 'Fill it.' } } }],
])('a small tool’s one model, %s, is chosen from the menu where an engine here could do it, as nothing else takes it', async (_, of) => {
  const onChange = vi.fn()
  const task = 'erase'
  const item = { id: 'b', kind: 'model', name: 'LaMa', state: 'available', capabilities: [task] }
  const engine = { id: 'onnx', name: 'ONNX Runtime', plugin: 'l', ready: false, library: { items: [item] } }
  const models = {
    ...offering,
    models: [{ ...cutter('e', 'Eraser', 'local'), capabilities: [task], ...of }],
    backends: [engine, ...offering.backends],
  } as unknown as BackendInfo
  const erase = { ...cutOut, data: { ...cutOut.data, settings: { model: { type: 'model', title: '模型', task } } } }
  const page = mount(
    <StepSettings
      store={store(models)}
      step={erase as unknown as typeof cutOut}
      settings={{ model: '' }}
      input={null}
      check={undefined}
      models={models}
      {...typing}
      onChange={onChange}
    />,
  )
  await page.click('自动')
  await page.click('Eraser')
  expect(onChange.mock.calls).toEqual([[{ model: 'e' }]])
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
      {...typing}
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
  ['the picture’s model, for a step that takes that', {}, {}, [{ model: 'SDXL', backend: '本机' }], '模型SDXL运行于本机'],
  ['nothing while no engine is known to run it', {}, {}, [], ''],
  ['the one model there is, at its one place', cutOut.data.settings, { model: 'birefnet' }, [], '模型BiRefNet运行于本机'],
])('a step that leaves nothing of it to choose says in words what runs it: %s', (_, fields, values, runs, said) => {
  const models = { ...offering, models: [cutter('birefnet', 'BiRefNet', 'local')] }
  const page = mount(
    <StepSettings
      store={store(models)}
      step={{ ...cutOut, data: { ...cutOut.data, settings: fields } }}
      settings={values}
      input={null}
      check={{ id: 's', costs: [], runs }}
      models={models}
      {...typing}
      onChange={() => undefined}
    />,
  )
  expect([page.text(), page.said()]).toEqual([said, []])
})

/** What the form of a step with `fields` set to `values` sends once `press` is done on it. */
async function sent(fields: object, values: Record<string, unknown>, press: (page: ReturnType<typeof mount>) => Promise<void>) {
  const onChange = vi.fn()
  const step = { ...cutOut, data: { ...cutOut.data, settings: fields } } as typeof cutOut
  const page = mount(
    <StepSettings
      store={store()}
      step={step}
      settings={values}
      input={{ width: 400, height: 300, kind: 'image' }}
      check={undefined}
      models={offering}
      {...typing}
      onChange={onChange}
    />,
  )
  await press(page)
  return { page, changes: onChange.mock.calls.map(([patch]) => patch as object) }
}

const turning = {
  crop: { type: 'crop', title: '裁剪范围' },
  rotate: { type: 'choice', title: '旋转', options: [] },
  flip: { type: 'boolean' },
}
// The step turns the picture before it mirrors it, so what a mirrored one shows turns the other way.
it.each([
  ['左转 90°', { rotate: 0, flip: false }, { rotate: 270, flip: false }],
  ['右转 90°', { rotate: 270, flip: false }, { rotate: 0, flip: false }],
  ['左转 90°', { rotate: 0, flip: true }, { rotate: 90, flip: true }],
  ['右转 90°', { rotate: 0, flip: true }, { rotate: 270, flip: true }],
])('%s turns the picture that way as it shows, set to %o', async (way, from, to) => {
  expect((await sent(turning, { crop: null, ...from }, (page) => page.click(way))).changes).toEqual([to])
})

it('a slider with 0 between its ends fills from there, and a double press takes it back there', async () => {
  const tone = { type: 'number', title: '亮度', min: -1, max: 1, step: 0.05, format: 'signed' }
  const { page, changes } = await sent({ brightness: tone }, { brightness: 0.5 }, async (page) => {
    expect(page.styleOf('signed')).toMatchObject({ '--zero': 0.5, '--at': 0.75 })
    await page.fire('dblclick', '亮度')
  })
  expect(changes).toEqual([{ brightness: 0 }])
  expect(page.styleOf('signed')).toMatchObject({ '--at': 0.5 })
  const plain = await sent({ strength: { ...tone, min: 0 } }, { strength: 0.5 }, (page) => page.fire('dblclick', '亮度'))
  expect([plain.changes, plain.page.styleOf('signed')]).toEqual([[], undefined])
})

it.each([
  ['widens a square picture by the same on each side', 1024, 1024, [[{ pad: { left: 398, right: 398, top: 0, bottom: 0 } }]]],
  ['keeps a visible border around a picture 16:9 already', 1920, 1080, [[{ pad: { left: 480, right: 480, top: 270, bottom: 270 } }]]],
  [
    'keeps a visible border around the app’s own 16:9 size, 1344×768',
    1344,
    768,
    [[{ pad: { left: 336, right: 336, top: 192, bottom: 192 } }]],
  ],
])('扩图选择 16:9 %s', async (_, width, height, changes) => {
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
      {...typing}
      onChange={onChange}
    />,
  )
  await page.click('16:9')
  expect(onChange.mock.calls).toEqual(changes)
})

it('adds a visible border when 16:9 is selected for a 16:9 picture', async () => {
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
      input={{ width: 1920, height: 1080, kind: 'image' }}
      check={undefined}
      models={offering}
      {...typing}
      onChange={onChange}
    />,
  )
  await page.click('16:9')
  expect(onChange).toHaveBeenCalledWith({ pad: { left: 480, right: 480, top: 270, bottom: 270 } })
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
      {...typing}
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
      {...typing}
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
        {...typing}
        onChange={onChange}
      />,
    )
    await page.click(label)
    const made = (onChange.mock.calls[0]?.[0] as { crop: Crop } | undefined)?.crop
    return made && { crop: made, pixels: `${Math.round(made.w * input.width)}×${Math.round(made.h * input.height)}` }
  }
  const upright = await clicked(null, '3:4')
  const turned = await clicked(upright?.crop ?? null, '横竖对调')
  expect([upright?.pixels, turned?.pixels]).toEqual(['864×1152', '896×672'])
})

it('a crop’s 横竖对调 shows its name beside its icon, not only in its tip', () => {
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
      {...typing}
      onChange={() => undefined}
    />,
  )
  expect(page.text()).toContain('横竖对调')
})

it.each([
  ['has no known size', null, '不支持：尺寸未知'],
  ['is square', { width: 1024, height: 1024, kind: 'image' as const }, '不支持：正方形不分横竖'],
])('a crop’s 横竖对调 is greyed with its state, and says why, while the picture %s', (_, input, tip) => {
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
      {...typing}
      onChange={() => undefined}
    />,
  )
  const swap = page.tagged('button').find((b) => b.class?.includes('link unavailable'))
  expect({ disabled: swap?.['aria-disabled'], tip: swap?.['data-tip'] }).toEqual({ disabled: 'true', tip })
})

it.each([
  ['free with no crop', null, '自由'],
  ['the crop ratio with one', { x: 0.1, y: 0.1, w: 0.5, h: 0.5 }, '1:1'],
])('a crop keeps a ratio choice visible: %s', (_, crop, selected) => {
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
      {...typing}
      onChange={() => undefined}
    />,
  )
  expect(page.text()).toContain(selected)
})
