import { describe, expect, it } from 'vitest'
import { editStepContributionSchema, fieldBlocker, settingsSchema } from './editSteps'

const inpaint = {
  id: 'inpaint',
  name: '局部重绘',
  hue: 305,
  version: 1,
  media: ['image'],
  settings: {
    mask: { type: 'mask', title: '重绘区域', required: '尚未涂抹需要重绘的区域' },
    prompt: { type: 'text', title: '重绘内容', placeholder: '留空则按原图描述', required: '请填写重绘内容' },
    strength: { type: 'number', title: '重绘幅度', min: 0, max: 1, step: 0.05, format: 'percent' },
    sampler: { type: 'choice', title: '方式', options: [{ value: 'fill', title: '填充' }] },
    seed: { type: 'seed' },
    count: { type: 'count', title: '张数', max: 4 },
  },
  defaults: { mask: null, prompt: '', strength: 1, sampler: 'fill', seed: null, count: 1 },
}
const mask = '0'.repeat(64) + '.png'
const tint = {
  ...inpaint,
  id: 'tint',
  settings: { mask: inpaint.settings.mask, ink: { type: 'color', title: '颜色' } },
  defaults: { mask: null, ink: '#aabbcc' },
}

/** Where in the declaration, and why, the schema refuses `value`; [] when it parses. */
const refusals = (value: unknown) =>
  editStepContributionSchema.safeParse(value).error?.issues.map((i) => `${i.path.join('.')}: ${i.message}`) ?? []

describe('editStepContributionSchema', () => {
  it('the inpaint step parses, and its defaults are valid settings', () => {
    const step = editStepContributionSchema.parse(inpaint)
    expect(settingsSchema(step).parse(step.defaults)).toEqual(inpaint.defaults)
  })

  it('rejects an invalid colour default at the declared setting', () => {
    const bad = { ...tint, defaults: { ...tint.defaults, ink: 'red' } }
    expect(refusals(bad)).toEqual([expect.stringMatching(/^defaults\.ink: .*#RRGGBB/)])
  })

  it.each([
    [
      'a contribution whose defaults miss a field is refused',
      { defaults: { mask: null, strength: 1, sampler: 'fill', seed: null, count: 1 } },
      'defaults.prompt: no default for prompt',
    ],
    [
      'a step may bind only one overlay tool',
      {
        settings: { ...inpaint.settings, pad: { type: 'pad', title: '扩展范围' } },
        defaults: { ...inpaint.defaults, pad: { left: 0, top: 0, right: 0, bottom: 0 } },
      },
      'settings: a step binds one overlay tool at most, this one mask (mask), pad (pad)',
    ],
    [
      'a trim range needs a step that takes video',
      { settings: { range: { type: 'trim', title: '范围' } }, defaults: { range: null } },
      'settings.range: a trim range needs a step that takes video',
    ],
    ['a step id must be lower case', { id: 'Inpaint' }, 'id: a step id is lower case letters, digits and dashes, starting with a letter'],
    [
      'defaults must be valid settings',
      { defaults: { ...inpaint.defaults, strength: 2 } },
      'defaults.strength: Too big: expected number to be <=1',
    ],
  ])('%s', (_, change, reason) => {
    expect(refusals({ ...inpaint, ...change })).toEqual([reason])
  })
})

describe('settingsSchema', () => {
  it('keeps a mixed-case RGB colour beside a painted mask', () => {
    const schema = settingsSchema(editStepContributionSchema.parse(tint))
    const settings = { mask, ink: '#aB09Ff' }
    expect(schema.parse(settings)).toEqual(settings)
  })

  it.each(['#abc', '#aabbccff', 'aabbcc', '#aabbcg', ' #aabbcc', '#aabbcc\n', 123456, null])('rejects %j as a colour', (ink) => {
    const schema = settingsSchema(editStepContributionSchema.parse(tint))
    expect(schema.safeParse({ mask, ink }).success).toBe(false)
  })

  it.each([
    ['a number above its max', { strength: 1.5 }],
    ['a number below its min', { strength: -0.1 }],
    ['a choice not among its options', { sampler: 'blur' }],
    ['more variants than the step makes', { count: 5 }],
    ['a mask that is not a project asset', { mask: '../secret.png' }],
    ['a setting the step does not declare', { extra: 1 }],
  ])('settings outside what a field takes are refused: %s', (_, change) => {
    const schema = settingsSchema(editStepContributionSchema.parse(inpaint))
    expect(schema.safeParse({ ...inpaint.defaults, ...change }).success).toBe(false)
  })
})

describe('fieldBlocker', () => {
  const step = editStepContributionSchema.parse(inpaint)
  const outpaint = editStepContributionSchema.parse({
    ...inpaint,
    settings: { pad: { type: 'pad', title: '扩展范围', required: '尚未设置扩展范围' } },
    defaults: { pad: { left: 0, top: 0, right: 0, bottom: 0 } },
  })
  it.each([
    [step, { prompt: 'a cat' }, '尚未涂抹需要重绘的区域'],
    [step, { mask, prompt: '  ' }, '请填写重绘内容'],
    [step, { mask, prompt: 'a cat' }, null],
    [outpaint, {}, '尚未设置扩展范围'],
    [outpaint, { pad: { left: 64, top: 0, right: 0, bottom: 0 } }, null],
  ])('a required field left empty blocks with the field’s text: %#', (c, change, blocker) => {
    expect(fieldBlocker(c, { ...c.defaults, ...change })).toBe(blocker)
  })

  it.each([
    ['needs words of its own on a model that takes no mask', true, '', '写下选区里要画什么'],
    ['goes on there with some', true, '灯塔', null],
    ['needs none on any other', false, '', null],
  ])('a redraw that may use the picture’s words %s', (_, unmasked, prompt, blocker) => {
    const words = { type: 'text', title: '提示词', unmasked: { placeholder: '描述选区里要画什么', required: '写下选区里要画什么' } }
    const own = editStepContributionSchema.parse({ ...inpaint, settings: { ...inpaint.settings, prompt: words } })
    expect(fieldBlocker(own, { ...own.defaults, mask, prompt }, unmasked)).toBe(blocker)
  })
})
