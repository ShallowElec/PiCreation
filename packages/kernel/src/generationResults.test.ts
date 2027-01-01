import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Made, StudioSpec } from '@picreation/plugin-api'
import sharp from 'sharp'
import { expect, it, onTestFinished } from 'vitest'
import { encodeMp4 } from '../../../plugins/fake-backend/host/mp4.ts'
import { unused } from './fixtures/dispatching'
import { filmTools } from './fixtures/filmTools'
import { GenerationResults } from './generationResults'
import { triangle } from './fakeMesh'
import { newScene } from './shared/scene3d'
import { defaultRecipe, NOTHING_OFFERED, resultSchema } from './shared/image'
import { studioOutput, type StudioMedia } from './shared/studio'

const first: StudioMedia = { kind: 'image', width: 96, height: 64, asset: '1'.repeat(64) + '.png' }
const second = { ...first, asset: '2'.repeat(64) + '.png' }
const box: [number, number, number, number] = [0.2, 0.3, 0.7, 0.9]
const query = { kind: 'concept' as const, query: 'window', threshold: 0.4, limit: 3 }
const camera = (x: number) => ({ intrinsics: [150, 0, 48, 0, 150, 32, 0, 0, 1], extrinsics: [1, 0, 0, x, 0, 1, 0, 0, 0, 0, 1, 0] })
const path = { kind: 'spatial' as const, path: 'slide' as const, seconds: 1, amount: 0.25 }

async function setup() {
  const {
    session: { project, bus },
  } = await filmTools()
  const dir = await mkdtemp(join(tmpdir(), 'studio-results-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const results = new GenerationResults({
    project,
    edits: { bus, closed: false, onDisk: unused, system: unused },
    backends: {
      current: () => undefined,
      provenance: () => undefined,
      offering: () => NOTHING_OFFERED,
      embed: unused,
      used: () => undefined,
    },
    kept: { finish: unused, written: unused },
    paid: { find: unused, told: unused },
    error: unused,
    redrawn: unused,
  })
  const picture = async (color: string) => {
    const file = join(dir, color + '.png')
    await sharp({ create: { width: 96, height: 64, channels: 4, background: color } })
      .png()
      .toFile(file)
    return { kind: 'image' as const, file, width: 96, height: 64, mime: 'image/png' }
  }
  const store = (spec: StudioSpec, made: Made, media = [first]) => {
    const studio = { spec, media }
    const base = defaultRecipe({ model: 'model', width: 96, height: 64, tier: '', count: 1 }, NOTHING_OFFERED)
    const recipe = { ...base, output: studioOutput(studio), creation: { studio } }
    return results.storePaid(undefined, { node: 'test', recipe, inputs: [] }, made, performance.now())
  }
  return { store, dir, picture, project }
}

it('stores the editable model next to the rendered result, not as another picture', async () => {
  const { store, dir, project } = await setup()
  const spec = newScene()
  spec.width = 128
  spec.height = 128
  const mesh = join(dir, 'scene.glb')
  const file = join(dir, 'render.png')
  await sharp({ create: { width: 128, height: 128, channels: 4, background: '#404040' } })
    .png()
    .toFile(file)
  const media = [{ ...first, mesh: 'a'.repeat(64) + '.glb' }]
  const outputs = [{ kind: 'image' as const, width: 128, height: 128, file, mime: 'image/png' }]
  await expect(store(spec, { outputs }, media)).rejects.toThrow('GLB')
  await writeFile(mesh, triangle())
  await expect(store(spec, { outputs: [{ ...outputs[0]!, width: 130 }], mesh }, media)).rejects.toThrow('渲染')
  await expect(store({ kind: 'ink', style: 0 }, { outputs, mesh })).rejects.toThrow('模型附件')
  const result = await store(spec, { outputs, mesh }, media)
  expect(result).toHaveLength(1)
  const stored = resultSchema.parse(result[0])
  expect(stored.asset).toMatch(/\.png$/)
  expect(stored.mesh).toMatch(/\.glb$/)
  expect(project.assetPath(stored.mesh!)).toEqual(join(project.dir, 'assets', stored.mesh!))
  expect(stored.made?.recipe.creation?.studio?.media[0]?.mesh).toEqual(media[0]!.mesh)
})

it('keeps manga annotations with their own pages and does not count the reference bank as another output', async () => {
  const { store, picture } = await setup()
  const spec = { kind: 'manga' as const, names: ['舟'], ocr: true }
  const pages = [
    { panels: [box], characters: [{ box, name: '舟' }], dialogue: [{ box, panel: 0, text: '再见', speaker: '舟' }] },
    { panels: [], characters: [], dialogue: [] },
  ]
  const outputs = [await picture('black'), await picture('blue')]
  const media = [first, second, { ...first, asset: '3'.repeat(64) + '.png' }]
  const result = await store(spec, { outputs, studioData: { pages } }, media)
  expect(result).toMatchObject([{ studioData: { pages }, extras: [{ kind: 'image', width: 96, height: 64 }] }])
  await expect(store(spec, { outputs, studioData: { pages: pages.slice(0, 1) } }, media)).rejects.toThrow('原页')
})

it('retains the visibility of each pin on its actual frame and refuses incomplete tracks', async () => {
  const { store, dir } = await setup()
  const file = join(dir, 'pins.mp4')
  await writeFile(file, encodeMp4(Array<Uint8Array>(12).fill(new Uint8Array(96 * 64 * 4)), 96, 64, 12))
  const outputs = [{ kind: 'video' as const, file, mime: 'video/mp4', duration: 1, width: 96, height: 64, fps: 12 }]
  const source = { ...first, asset: 'a'.repeat(64) + '.mp4', kind: 'video' as const, duration: 1, fps: 12 }
  const spec = { kind: 'pins' as const, mode: 'points' as const, points: [{ x: 0.25, y: 0.4 }], opacity: 0.9, size: 0.25 }
  const pinFrames = Array.from({ length: 12 }, (_, i) => [[0.25 + i / 24, 0.4, i !== 6] as [number, number, boolean]])
  await expect(store(spec, { outputs, studioData: { pinFrames: pinFrames.slice(1) } }, [source])).rejects.toThrow('未对齐')
  expect(await store(spec, { outputs, studioData: { pinFrames } }, [source])).toMatchObject([{ kind: 'video', studioData: { pinFrames } }])
})

it('stores only the validated vector geometry even if the provider also sent unrelated data', async () => {
  const { store, picture } = await setup()
  const inputs = [await picture('orange')]
  const art = {
    width: 96,
    height: 64,
    paths: [{ d: 'M 0 0 L 48 64 L 96 0 Z', stroke: 'none', fill: '#ff8800', weight: 0, opacity: 1, rule: 'nonzero' as const }],
  }
  const results = await store({ kind: 'vector' }, { outputs: inputs, studioData: { art, lines: [{ text: 'private', score: 1, box }] } })
  expect(results[0]?.studioData).toEqual({ art })
})

it('binds a mask to each editable selection without treating the cutouts as alternate generations', async () => {
  const { store, picture, project } = await setup()
  const outputs = await Promise.all(['black', 'red', 'green', 'white', 'gray'].map(picture))
  const instances = [
    { box, score: 0.85 },
    { box, score: 0.62 },
  ]
  const result = await store(query, { outputs, studioData: { instances } })
  expect(result).toHaveLength(1)
  const { layers, extras, studioData } = resultSchema.parse(result[0])
  expect(studioData).toEqual({ instances })
  const colors = []
  for (const { asset } of [...layers!, ...extras!])
    colors.push([...(await sharp(project.assetPath(asset)!).raw().toBuffer()).subarray(0, 3)])
  expect(colors).toEqual([
    [255, 0, 0],
    [0, 128, 0],
    [255, 255, 255],
    [128, 128, 128],
  ])
})

it('retains both calibrated views with the one rendered camera move and its ordered depth images', async () => {
  const { dir, store, picture } = await setup()
  const file = join(dir, 'clip.mp4')
  await writeFile(file, encodeMp4(Array<Uint8Array>(24).fill(new Uint8Array(96 * 64 * 4)), 96, 64, 24))
  const cameras = [camera(0), camera(0.1)]
  const result = await store(
    path,
    {
      studioData: { cameras },
      outputs: [
        { kind: 'video', file, mime: 'video/mp4', width: 96, height: 64, duration: 1, fps: 24 },
        await picture('black'),
        await picture('white'),
      ],
    },
    [first, second],
  )
  expect(result).toMatchObject([{ kind: 'video', duration: 1, studioData: { cameras }, extras: [{ kind: 'image' }, { kind: 'image' }] }])
  expect(result[0]!.extras![0]!.asset).not.toEqual(result[0]!.extras![1]!.asset)
})

it('stores verified text boxes without embedding the transcript into the exported picture', async () => {
  const { store, picture } = await setup()
  const lines = [{ text: '一朵云', box, score: 0.93 }]
  const spec = { kind: 'retype' as const, edits: [{ box, text: '一朵云' }], verify: true, repairs: 1 }
  const outputs = [await picture('skyblue')]
  expect(await store(spec, { outputs, studioData: { lines, passes: 2 } })).toMatchObject([{ studioData: { lines, passes: 2 } }])
  await expect(store(spec, { outputs, studioData: { lines, passes: 3 } })).rejects.toThrow('复检')
})

it('rejects a selection missing its companion mask before storing a misleading result', async () => {
  const { store, picture } = await setup()
  await expect(
    store(query, { studioData: { instances: [{ box, score: 0.8 }] }, outputs: [await picture('blue'), await picture('green')] }),
  ).rejects.toThrow('蒙版')
})
