import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { editStepContributionSchema, settingsSchema, stepTitles } from './contributions/editSteps'
import { explainIssues } from './issues'

const step = editStepContributionSchema.parse({
  id: 'turn',
  name: '旋转',
  hue: 30,
  version: 1,
  media: ['image'],
  settings: {
    angle: { type: 'choice', title: '旋转', options: [0, 90, 180, 270].map((value) => ({ value, title: `${value}°` })) },
    strength: { type: 'number', title: '强度', min: 0, max: 1 },
    prompt: { type: 'text', title: '描述' },
    seed: { type: 'seed' },
    border: { type: 'pad', title: '扩边' },
  },
  defaults: { angle: 0, strength: 0.5, prompt: '', seed: null, border: { left: 0, top: 0, right: 0, bottom: 0 } },
})

describe('explainIssues', () => {
  it.each<[string, Record<string, unknown>, string]>([
    ['a value that is not one of the choices', { angle: 45 }, '「旋转」要从选项里选一个'],
    ['a number below its minimum', { strength: -0.5 }, '「强度」不能小于 0'],
    ['a number above its maximum', { strength: 2 }, '「强度」不能大于 1'],
    ['a field left out', { prompt: undefined }, '「描述」还没有填'],
    ['a value of the wrong type', { prompt: 3 }, '「描述」要填文字'],
    ['the seed, which has no title of its own', { seed: -1 }, '「种子」不能小于 0'],
    ['a field inside a field', { border: { left: -1, top: 0, right: 0, bottom: 0 } }, '「扩边 › 左」不能小于 0'],
  ])('names the step setting by its title, and what is wrong in the app’s words, for %s', (_, change, sentence) => {
    const read = settingsSchema(step).safeParse({ ...step.defaults, ...change })
    expect(explainIssues(read.error ?? { issues: [] }, stepTitles(step))).toBe(sentence)
  })

  it('joins the titles on a nested path, numbering a place in a list', () => {
    const schema = z.object({ pictures: z.array(z.object({ recipe: z.object({ steps: z.int().max(200) }) })) })
    const read = schema.safeParse({ pictures: [{ recipe: { steps: 1 } }, { recipe: { steps: 500 } }] })
    const titles = { pictures: { title: '图片', fields: { recipe: { title: '配方', fields: { steps: '步数' } } } } }
    expect(explainIssues(read.error ?? { issues: [] }, titles)).toBe('「图片 › 第 2 项 › 配方 › 步数」不能大于 200')
  })

  it.each<[string, z.ZodType, unknown, string]>([
    ['a field left out', z.object({ name: z.string() }), {}, '「name」还没有填'],
    ['a whole number', z.object({ n: z.int() }), { n: 1.5 }, '「n」要填整数'],
    ['a bound left out of the range', z.object({ n: z.number().gt(0) }), { n: 0 }, '「n」要大于 0'],
    ['a text left empty', z.object({ name: z.string().min(1) }), { name: '' }, '「name」还没有填'],
    ['a text too long', z.object({ name: z.string().max(20) }), { name: 'x'.repeat(21) }, '「name」最多 20 个字'],
    ['a list too long', z.object({ tags: z.array(z.string()).max(2) }), { tags: ['a', 'b', 'c'] }, '「tags」最多 2 项'],
    ['the one value a field takes', z.object({ v: z.literal(1) }), { v: 2 }, '「v」只能是 1'],
    ['a key the value may not have', z.strictObject({}), { extra: 1 }, '没有「extra」这一项'],
    ['a pattern', z.object({ id: z.string().regex(/^a/) }), { id: 'b' }, '「id」格式不对'],
    [
      'the schema’s own sentence',
      z.object({ id: z.string().refine(() => false, '两个步骤用了同一个 id') }),
      { id: 'x' },
      'id：两个步骤用了同一个 id',
    ],
  ])('words %s in the app’s words, whatever language zod speaks', (_, schema, value, sentence) => {
    z.config(z.locales.zhCN())
    try {
      expect(explainIssues(schema.safeParse(value).error ?? { issues: [] })).toBe(sentence)
    } finally {
      z.config(z.locales.en())
    }
  })
})
