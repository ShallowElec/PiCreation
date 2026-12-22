import type { Capability, Choice } from '@picreation/plugin-api'
import type { BackendModel } from '@picreation/kernel/shared/api'
import type { NodeRecord } from '@picreation/core'
import { defaultRecipe, IMAGE, type Result } from '@picreation/kernel/shared/image'
import { TEXT } from '@picreation/kernel/shared/text'
import { describe, expect, it } from 'vitest'
import {
  byFamily,
  capabilityTags,
  dateTime,
  howMany,
  modelName,
  modelTitle,
  needsText,
  pasteText,
  priceText,
  runSeconds,
  shownPath,
} from './labels'

describe('priceText', () => {
  it.each([
    [{ tier: 'standard', amount: 0.04, currency: 'USD', per: 'run' as const }, 'US$0.04/次'],
    [{ tier: 'standard', amount: 0.9936, currency: 'CNY', per: 'second' as const }, '¥0.994/秒'],
    [{ tier: 'standard', amount: 0.025, currency: 'USD', per: 'megapixel' as const }, 'US$0.025/百万像素'],
  ])('shows %j as %s', (price, text) => {
    expect(priceText(price)).toBe(text)
  })
})

describe('modelTitle', () => {
  const hash = '3'.repeat(64)
  const id = `sha256:${hash}`
  const offered = { models: [{ id, name: 'SDXL Base' }] } as never
  const library = [{ id, card: { name: 'sd_xl_base_1.0' } }] as never
  const ref = { kind: 'model' as const, name: 'stabilityai/stable-diffusion-xl-base-1.0', sha256: hash }
  it.each([
    ['as a backend offers it', offered, library, [ref], 'SDXL Base'],
    ['by its file in the library when no backend offers it', { models: [] }, library, [ref], 'sd_xl_base_1.0'],
    ['by the name its recipe brought along when the library has no file of it', { models: [] }, [], [ref], ref.name],
    ['by the short hash other tools show, never the full one, when nothing names it', { models: [] }, [], [], 'AutoV2 3333333333'],
  ])('names a model %s', (_, backend, models, refs, title) => {
    expect(modelTitle(backend as never, models, { model: id, refs })).toBe(title)
  })

  it.each([
    [
      'a path, as a recipe pasted from another machine holds, by its file’s name',
      'path:/workspace/SECRETDIR/myModel.safetensors',
      'myModel',
    ],
    ['an id with a slash in it, which is no path, by the id', 'black-forest-labs/FLUX.1-dev', 'black-forest-labs/FLUX.1-dev'],
  ])('names a model nothing offers or has by %s', (_, model, title) => {
    expect(modelTitle({ models: [] } as never, [], { model, refs: [] })).toBe(title)
  })

  it.each([
    ['at its tier as a backend offers it in two', { models: [{ id, name: 'SDXL Base', tiers: ['high', 'low'] }] }, 'SDXL Base 高'],
    ['by its file in the library, as comparing names it, when no backend offers it', { models: [] }, 'sd_xl_base_1.0'],
  ])('modelName names a model %s', (_, backend, name) => {
    expect(modelName(backend as never, library, { model: id, tier: 'high', refs: [ref] })).toBe(name)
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

describe('pasteText', () => {
  it.each([
    ['API 密钥', '粘贴 API 密钥'],
    ['访问令牌', '粘贴访问令牌'],
  ])('asks for the credential %s with a space only before a Latin word', (title, text) => {
    expect(pasteText(title)).toBe(text)
  })
})

describe('runSeconds', () => {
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
  const provenance = (backend: string) => ({ app: '0.1.0', backend: { id: backend, plugin: 'p', version: '1.0.0' }, models: [] })
  const run = (of: string, ms?: number, on?: string): Result => ({
    asset: `${'0'.repeat(64)}.png`,
    width: 512,
    height: 512,
    made: {
      recipe: { ...recipe, model: of },
      inputs: [],
      seed: 0,
      ...(ms === undefined ? {} : { ms }),
      ...(on === undefined ? {} : { provenance: provenance(on) }),
    },
  })
  const runs = [run('sdxl', 4000), run('sdxl', 60000), run('sdxl', 6400), run('flux', 90000), run('sdxl'), run('sdxl', 1000, 'fal')]

  it.each<[string, BackendModel, number | undefined]>([
    ['the speed its backend declares over the measured one', model('sdxl', 'diffusers', ['text-to-image'], 2.4), 2.4],
    ['the median of its own measured runs on its backend', model('sdxl', 'diffusers', ['text-to-image']), 6.4],
    ['only the runs on its backend, once results say where they were made', model('sdxl', 'fal', ['text-to-image']), 5.2],
    ['nothing with neither', model('sd15', 'diffusers', ['text-to-image']), undefined],
  ])('tells %s', (_, m, seconds) => {
    expect(runSeconds(m, runs)).toBe(seconds)
  })

  it('tags what a model can do in a fixed order', () => {
    const can: Capability[] = ['last-frame', 'image-to-video', 'control', 'references', 'inpaint', 'image-to-image']
    expect(capabilityTags(can)).toEqual(['图生图', '局部重绘', '参考图', '构图', '图生视频', '首尾帧'])
  })

  it('distinguishes text-to-video from image-to-video', () => {
    expect(capabilityTags(['text-to-video'])).toEqual(['文生视频'])
    expect(capabilityTags(['image-to-video'])).toEqual(['图生视频'])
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

it('writes a moment as it is written in Chinese, with a 24-hour clock', () => {
  expect(dateTime(new Date(2026, 11, 2, 19, 37, 10).getTime())).toBe('2026/12/2 19:37:10')
})

describe('shownPath', () => {
  it.each([
    ['their folder itself', '/r/people/a', '我的文件夹'],
    ['a folder inside theirs', '/r/people/a/projects/海报', '我的文件夹/projects/海报'],
    ['a folder beside theirs whose name starts with it', '/r/people/ab/projects', '…/projects'],
    ['a project shared with them from another person', '/r/people/b/projects/海报', '…/海报'],
  ])('shows a person on a server %s without the server above it', (_, path, shown) => {
    expect(shownPath(path, '/r/people/a')).toBe(shown)
  })

  it.each([
    ['their folder itself', '.', '我的文件夹'],
    ['a folder inside theirs', './projects/海报', '我的文件夹/projects/海报'],
    ['a project shared with them from another person', '../b/projects/海报', '…/海报'],
  ])('shows a member %s as it is sent from their folder', (_, path, shown) => {
    expect(shownPath(path, '.')).toBe(shown)
  })

  it('shows a path whole where no folder keeps the person', () => {
    expect(shownPath('/home/me/PiCreation', undefined)).toBe('/home/me/PiCreation')
  })
})

describe('howMany', () => {
  const recipe = defaultRecipe(
    { model: 'm', tier: 'high', width: 512, height: 512, count: 1 },
    { models: [], samplers: [], schedulers: [], controls: [], capabilities: [] },
  )
  const picture = (id: string): NodeRecord => ({
    id,
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: id, recipe, results: [], current: 0, size: 260, steps: [], outputs: {} },
  })
  const video = (id: string): NodeRecord => {
    const p = picture(id)
    return { ...p, params: { ...(p.params as object), recipe: { ...recipe, output: 'video' } } }
  }
  const text = (id: string): NodeRecord => ({ id, type: TEXT, position: { x: 0, y: 0 }, params: { name: id, text: 'misty' } })

  it.each([
    ['pictures only, by 张', [picture('a'), picture('b'), picture('c'), picture('d')], '4 张'],
    ['pictures and a text, by 项, the text counted too', [picture('a'), picture('b'), picture('c'), text('t')], '4 项'],
    ['a text alone, by 项', [text('t')], '1 项'],
    ['a picture and a video, by 项, as a video is no 张', [picture('a'), video('v')], '2 项'],
    ['videos only, by 段', [video('v'), video('w')], '2 段'],
  ])('counts a selection of %s', (_, nodes, said) => {
    expect(howMany(nodes)).toBe(said)
  })
})
