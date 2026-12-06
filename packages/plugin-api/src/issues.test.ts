import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { editStepContributionSchema, settingsSchema, stepTitles } from './contributions/editSteps'
import { chineseIssues, explainIssues } from './issues'

beforeAll(chineseIssues)
afterAll(() => z.config(z.locales.en()))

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
    ['a value that is not one of the choices', { angle: 45 }, '旋转：无效选项：期望以下之一 0|90|180|270'],
    ['a number below its minimum', { strength: -0.5 }, '强度：数值过小：期望 number >=0'],
    ['a number above its maximum', { strength: 2 }, '强度：数值过大：期望 number <=1'],
    ['a field left out', { prompt: undefined }, '描述：无效输入：期望 string，实际接收 undefined'],
    ['a value of the wrong type', { prompt: 3 }, '描述：无效输入：期望 string，实际接收 数字'],
    ['the seed, which has no title of its own', { seed: -1 }, '种子：数值过小：期望 number >=0'],
    ['a field inside a field', { border: { left: -1, top: 0, right: 0, bottom: 0 } }, '扩边 › 左：数值过小：期望 number >=0'],
  ])('names the step setting by its title in Chinese for %s', (_, change, sentence) => {
    const read = settingsSchema(step).safeParse({ ...step.defaults, ...change })
    expect(explainIssues(read.error ?? { issues: [] }, stepTitles(step))).toBe(sentence)
  })

  it('joins the titles on a nested path, numbering a place in a list', () => {
    const schema = z.object({ pictures: z.array(z.object({ recipe: z.object({ steps: z.int().max(200) }) })) })
    const read = schema.safeParse({ pictures: [{ recipe: { steps: 1 } }, { recipe: { steps: 500 } }] })
    const titles = { pictures: { title: '图片', fields: { recipe: { title: '配方', fields: { steps: '步数' } } } } }
    expect(explainIssues(read.error ?? { issues: [] }, titles)).toBe('图片 › 第 2 项 › 配方 › 步数：数值过大：期望 number <=200')
  })
})
