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
