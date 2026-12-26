import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { GenerateRequest, PluginContext, RunSpec } from '@picreation/plugin-api'
import { decodePng, png, requestFor } from '@picreation/provider-kit/testing'
import { expect, it, onTestFinished } from 'vitest'
import { generateImage, imageChoices, imageProblem } from './images.ts'
import type { Pack } from './types.ts'

const installed = new Set<Pack>([
  'z-image-turbo',
  'z-image',
  'z-image-control',
  'z-image-control-tile',
  'qwenimage21',
  'qwenimage21-turbo',
  'qwen-control',
  'h3image',
])
const mask = { init: { path: 'canvas.png', strength: 1 }, mask: 'margins.png' }
const control = { adapter: 'z-image-control', kind: 'pose', path: 'control map.png', strength: 0.8, start: 0, end: 1 }
const tile = { ...control, adapter: 'z-image-control-tile', kind: 'tile-upscale' }
const qwen = { ...control, adapter: 'qwen-control', kind: 'lineart' }

async function image(input: Partial<GenerateRequest>) {
  const request = await requestFor({ model: 'z-image-turbo', ...input })
  onTestFinished(() => rm(request.dir, { recursive: true, force: true }))
  return request
}

async function generate(input: Partial<GenerateRequest>, bytes = png(7, 5)) {
  const request = await image(input)
  expect(imageProblem(request, installed)).toBeUndefined()
  let args: string[] = []
  const value = (flag: string) => args[args.indexOf(flag) + 1]
  const run = async (spec: RunSpec) => {
    args = spec.args
    await writeFile(value('-o')!, bytes)
    return { code: 0, tail: [] }
  }
  const ctx = { process: { run } } as unknown as PluginContext
  const job = { signal: new AbortController().signal, credentials: {}, progress: () => {}, submitted: () => {} }
  const root = join(request.dir, 'models', 'ncnn')
  const made = await generateImage({ ctx, request, job, command: 'ncnn', root, seed: request.seed ?? 41, cpu: true })
  return { args, value, made, request }
}

it('offers each complete model without requiring an unused sibling transformer or an unrelated adapter', () => {
  const { models, controls } = imageChoices(new Set(['z-image', 'qwenimage21-turbo', 'qwen-control', 'z-image-control']), false)
  expect(models.map((m) => m.id)).toEqual(['z-image', 'qwenimage21-turbo'])
  expect(models[0]?.capabilities).not.toContain('control')
  expect(models[1]?.capabilities).toContain('control')
  expect(models[1]?.takes).not.toContain('steps')
  expect(controls.map((c) => c.id)).toEqual(['qwen-control'])
  expect(models[1]?.creative?.studio).toBeUndefined()
  expect(imageChoices(new Set(['z-image-turbo']), true).models[0]?.capabilities).not.toContain('control')
})

it('offers native transparency only on Qwen and the drawing studio only with a matching non-Tile adapter', () => {
  const { models, controls } = imageChoices(installed, true)
  expect(models.filter((m) => m.creative?.studio?.kind === 'annotate').map((m) => m.id)).toEqual(['qwenimage21', 'qwenimage21-turbo'])
  expect(models.filter((m) => m.creative?.transparent).map((m) => m.id)).toEqual(['qwenimage21', 'qwenimage21-turbo'])
  expect(models.filter((m) => m.creative?.drawing).map((m) => m.id)).toEqual(['z-image-turbo', 'qwenimage21', 'qwenimage21-turbo'])
  expect(models.every((m) => !m.creative?.motion)).toBe(true)
  expect(models.find((m) => m.id === 'z-image-turbo')?.creative?.drawing).toEqual({
    kinds: ['pose', 'scribble', 'canny', 'depth'],
    fullRange: true,
  })
  expect(models.find((m) => m.id === 'qwenimage21')?.creative?.drawing).toEqual({
    kinds: ['pose', 'scribble', 'lineart', 'canny', 'depth'],
    fullRange: true,
  })
  expect(controls.filter((a) => a.matchSize).map((a) => a.id)).toEqual(['z-image-control'])
  expect(controls.every((a) => a.fullRange)).toBe(true)
  const limited = imageChoices(new Set(['z-image-turbo', 'z-image-control-tile', 'qwenimage21']), true)
  expect(limited.models[0]?.capabilities).toContain('control')
  expect(limited.models[0]?.creative).toBeUndefined()
  expect(limited.models[1]?.creative).toEqual({ transparent: true, studio: { kind: 'annotate', maxInputs: 10 } })
})

it.each([
  { model: 'qwenimage21', references: [] },
  { model: 'qwenimage21-turbo', references: ['layer.png'] },
])('asks $model for RGBA without changing the recipe or flattening the image', async ({ model, references }) => {
  const prompt = '一只玻璃瓶'
  const { request, made, value } = await generate({ model, references, prompt, creation: { transparent: true } })
  expect(value('-p')).toBe(
    'This is an RGBA image with transparency. 一只玻璃瓶. The image has alpha channel and the background is transparent.',
  )
  expect(request.prompt).toBe(prompt)
  expect(imageChoices(installed, true).models.find((m) => m.id === model)?.plainInputs).toBe(false)
  expect(decodePng(await readFile(made.outputs[0]!.file)).rgba[3]).toBe(200)
})

it.each(['qwenimage21', 'qwenimage21-turbo'])('uses the approved annotated raster and caption, in native order on %s', async (model) => {
  const mark = {
    shape: 'circle' as const,
    points: [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ],
    diameter: 0.01,
    text: '换成参考图的杯子',
    color: '#aaff00',
    reference: 1,
  }
  const creation = { studio: { kind: 'annotate' as const, mode: 'guide' as const, marks: [mark] } }
  const input = { model, prompt: '图 1 绿色圈内换成图 2 的杯子。', media: ['marked original.png', 'cup.webp'], creation }
  const { args, value } = await generate(input)
  expect(args.filter((_, i) => args[i - 1] === '-i')).toEqual(input.media)
  expect(value('-p')).toBe(input.prompt)
  expect(args).not.toContain('-k')
  for (const change of [
    { media: ['marked.png'] },
    { media: ['marked.png', 'voice.wav'] },
    { model: 'h3image' },
    { references: ['unmarked.png'] },
    { control: qwen },
  ]) {
    expect(imageProblem(await image({ ...input, ...change }), installed)).toBeTruthy()
  }
})

it.each(['h3image', 'z-image-turbo'])('does not ask %s for Qwen transparency', async (model) => {
  const { value } = await generate({ model, prompt: '风筝', creation: { transparent: true } })
  expect(value('-p')).toBe('风筝')
})

it('does not read a legacy plugin setting as a transparency request', async () => {
  const plugins = { 'picreation.backend-ncnn': { transparent: true } }
  const { value } = await generate({ model: 'qwenimage21', prompt: '风筝', plugins })
  expect(value('-p')).toBe('风筝')
})

it('runs a masked redraw of the already extended canvas, preserving the full unsigned seed through Z-Image', async () => {
  const { value, args, made } = await generate({ model: 'z-image', negative: 'glare', steps: 45, seed: 0xffffffff, ...mask })
  expect(value('-m')).toBe('z-image')
  expect(value('-n')).toBe('glare')
  expect(value('-l')).toBe('45')
  expect(value('-i')).toBe(mask.init.path)
  expect(value('-k')).toBe(mask.mask)
  expect(args).not.toContain('-x')
  expect(value('-r')).toBe('-1')
  expect(made.seed).toBe(0xffffffff)
})

it('uses the Z-Image control weight flag and only selects Tile for low-resolution input', async () => {
  const { dir } = await image({})
  const path = join(dir, control.path)
  await writeFile(path, png(128, 64))
  const normal = await generate({ control: { ...control, path }, width: 128, height: 64, ...mask })
  expect(normal.value('-c')).toBe(path)
  expect(normal.value('-w')).toBe('0.8')
  expect(normal.args).not.toContain('-t')
  const upscale = await generate({ control: { ...tile, path }, width: 2048 })
  expect(upscale.args).toContain('-t')
  expect(upscale.value('-s')).toBe('2048,1024')
})

it('checks the actual Z-Image control size at generation, not the planned placeholder', async () => {
  const { dir } = await image({})
  const path = join(dir, control.path)
  const input = { control: { ...control, path }, width: 128, height: 64 }
  expect(imageProblem(await image({ ...input, planning: true }), installed)).toBeUndefined()
  await writeFile(path, png(128, 96))
  await expect(generate(input)).rejects.toThrow(/控制图.*128×96.*128×64/)
})

it('keeps Qwen reference order, separates true CFG from ControlNet strength and returns the actual transparent PNG', async () => {
  const references = ['front view.webp', 'back.jpg']
  const { args, value, made } = await generate({ model: 'qwenimage21', control: qwen, references, negative: 'fog', cfg: 4, seed: null })
  expect(args.filter((_, i) => args[i - 1] === '-i')).toEqual(references)
  expect(value('-c')).toBe(qwen.path)
  expect(value('--control-scale')).toBe('0.8')
  expect(value('-w')).toBe('4')
  expect(value('-n')).toBe('fog')
  expect(value('-r')).toBe('41')
  expect(made.seed).toBe(41)
  expect(made.outputs[0]).toMatchObject({ file: value('-o'), mime: 'image/png', width: 7, height: 5 })
  expect(decodePng(await readFile(made.outputs[0]!.file)).rgba[3]).toBe(200)
})

it.each([
  { model: 'qwenimage21-turbo', steps: '8' },
  { model: 'h3image', steps: '6' },
])('uses the fixed $model schedule even when the recipe carries hidden settings from another model', async ({ model, steps }) => {
  const references = Array<string>(10).fill('ref.png')
  const { args, value, made } = await generate({ model, task: 'instruct-edit', references, negative: 'fog' })
  expect(value('-l')).toBe(steps)
  expect(args).not.toContain('-w')
  expect(args).not.toContain('-n')
  expect(made.note).toContain('反向提示词')
})

it('checks image edit plans before the words and actual input files exist, using the correct size grid', async () => {
  expect(imageProblem(await image({ prompt: '', ...mask }), installed)).toBeUndefined()
  expect(imageProblem(await image({ model: 'qwenimage21', width: 1040 }), installed)).toBeUndefined()
  expect(imageProblem(await image({ model: 'h3image', width: 369 }), installed)).toBeUndefined()
  expect(imageProblem(await image({ control }), new Set(['z-image-turbo']))).toContain('ControlNet')
})

it.each([
  { width: 2064 },
  { width: 64, height: 64 },
  { steps: 1 },
  { references: ['ref.png'] },
  { mask: 'mask.png' },
  { init: mask.init },
  { ...mask, init: { ...mask.init, strength: 0.5 } },
  { control: tile, ...mask },
  { control: { ...control, end: 0.5 } },
  { model: 'z-image', control },
  { model: 'z-image-turbo', control: { ...control, kind: 'lineart' } },
  { model: 'qwenimage21', control },
  { model: 'qwenimage21', width: 1040, references: ['ref.png'] },
  { model: 'qwenimage21', negative: 'fog', cfg: 1 },
  { model: 'qwenimage21-turbo', ...mask },
  { model: 'h3image', references: Array<string>(11).fill('ref.png') },
  { model: 'h3image', height: 31 },
  { model: 'h3image', control: qwen },
  { model: 'h3image', task: 'instruct-edit' },
  { media: ['video.mp4'] },
])('refuses incompatible image inputs before starting NCNN: %j', async (input) => {
  expect(imageProblem(await image(input), installed)).toBeTruthy()
})

it('does not report a truncated PNG as a successful run', async () => {
  await expect(generate({}, png(7, 5).subarray(0, -8))).rejects.toThrow('PNG')
})
