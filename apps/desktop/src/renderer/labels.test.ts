import type { Capability, Choice } from '@picreation/plugin-api'
import type { BackendInfo, BackendModel } from '@picreation/kernel/shared/api'
import { defaultRecipe, type Result } from '@picreation/kernel/shared/image'
import { describe, expect, it } from 'vitest'
import { byFamily, modelTags, money, needsText, priceText } from './labels'

describe('money', () => {
  it.each([
    [{ amount: 0.5, currency: 'CNY' }, '¥0.50'],
    [{ amount: 0.035, currency: 'USD' }, 'US$0.035'],
    [{ amount: 12.5, currency: 'CNY' }, '¥12.50'],
    [{ amount: 120, currency: 'credits' }, '120 credits'],
  ])('shows %j as %s', (cost, text) => {
    expect(money(cost)).toBe(text)
  })
})

describe('priceText', () => {
  it.each([
    [{ tier: 'standard', amount: 0.04, currency: 'USD', per: 'run' as const }, 'US$0.04/次'],
    [{ tier: 'standard', amount: 0.9936, currency: 'CNY', per: 'second' as const }, '¥0.994/秒'],
    [{ tier: 'standard', amount: 0.025, currency: 'USD', per: 'megapixel' as const }, 'US$0.025/百万像素'],
  ])('shows %j as %s', (price, text) => {
    expect(priceText(price)).toBe(text)
  })
})

describe('needsText', () => {
  it.each([
    ['API 密钥', '需要 API 密钥'],
    ['区域', '需要区域'],
  ])('says what a backend needs from the credential %s', (missing, text) => {
    expect(needsText(missing)).toBe(text)
  })
})

describe('modelTags', () => {
  const backends = [
    { id: 'diffusers', name: 'Diffusers', plugin: 'p', ready: true },
    { id: 'fal', name: 'fal', plugin: 'q', ready: true, cloud: true },
  ] as BackendInfo['backends']
  const model = (id: string, backend: string, capabilities: Capability[], seconds?: number): BackendModel => ({
    id,
    name: id,
    tiers: ['standard'],
    backend,
    capabilities,
    ...(seconds === undefined ? {} : { seconds }),
  })
  const recipe = defaultRecipe(
    { model: '', tier: '', width: 512, height: 512, count: 1 },
    { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
  )
  const run = (of: string, ms?: number): Result => ({
    asset: `${'0'.repeat(64)}.png`,
    width: 512,
    height: 512,
    made: { recipe: { ...recipe, model: of }, inputs: [], seed: 0, ...(ms === undefined ? {} : { ms }) },
  })
  const runs = [run('sdxl', 4000), run('sdxl', 60000), run('sdxl', 6400), run('flux', 90000), run('sdxl')]

  it.each<[string, BackendModel, string[]]>([
    ['the speed its backend declares over the measured one', model('sdxl', 'diffusers', ['text-to-image'], 2.4), ['本机', '≈2 秒']],
    ['the median of its own measured runs', model('sdxl', 'diffusers', ['text-to-image']), ['本机', '≈6 秒']],
    ['no speed with neither', model('sd15', 'diffusers', ['text-to-image']), ['本机']],
    ['a cloud backend as 云端', model('seedream', 'fal', ['text-to-image']), ['云端']],
    [
      'capabilities in a fixed order',
      model('wan', 'diffusers', ['last-frame', 'image-to-video', 'control', 'references', 'inpaint', 'image-to-image']),
      ['本机', '图生图', '局部重绘', '参考图', '构图', '视频', '首尾帧'],
    ],
  ])('tags %s', (_, m, tags) => {
    expect(modelTags(m, backends, runs)).toEqual(tags)
  })
})

describe('byFamily', () => {
  const choices: Choice[] = [
    { id: 'flux-lora', name: 'Flux LoRA', family: 'flux' },
    { id: 'sdxl-lora', name: 'SDXL LoRA', family: 'sdxl' },
    { id: 'any', name: 'Unknown' },
  ]
  it.each<[string, string | undefined, boolean, string | undefined, [string, boolean][], number]>([
    [
      'lists those of the family and of none, hiding the rest',
      'sdxl',
      false,
      undefined,
      [
        ['sdxl-lora', false],
        ['any', false],
      ],
      1,
    ],
    [
      'adds the others after them, marked, with 显示全部',
      'sdxl',
      true,
      undefined,
      [
        ['sdxl-lora', false],
        ['any', false],
        ['flux-lora', true],
      ],
      1,
    ],
    [
      'keeps the picked one of another family',
      'sdxl',
      false,
      'flux-lora',
      [
        ['sdxl-lora', false],
        ['any', false],
        ['flux-lora', true],
      ],
      1,
    ],
    [
      'lists everything for a model of no known family',
      undefined,
      false,
      undefined,
      [
        ['flux-lora', false],
        ['sdxl-lora', false],
        ['any', false],
      ],
      0,
    ],
  ])('%s', (_, family, all, keep, shown, others) => {
    const list = byFamily(choices, family, all, keep)
    expect(list.shown.map((s) => [s.choice.id, s.other])).toEqual(shown)
    expect(list.others).toBe(others)
  })
})
