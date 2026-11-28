import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GpuDevice } from '@picreation/plugin-api'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { countModels, cudaDevice, fits } from './firstRun'

const GiB = 2 ** 30
const MiB = 2 ** 20
const KiB = 2 ** 10

const nvidia = (name: string, totalBytes: number, more: Partial<GpuDevice> = {}): GpuDevice => ({
  index: 0,
  name,
  vendor: 'nvidia',
  totalBytes,
  ...more,
})

it.each<[string, GpuDevice[], string | undefined]>([
  ['no GPU', [], undefined],
  [
    'an Apple chip, whose memory is the system’s',
    [{ index: 0, name: 'Apple M3 Max', vendor: 'apple', totalBytes: 64 * GiB, unified: true }],
    undefined,
  ],
  ['an NVIDIA device that reports no memory of its own', [nvidia('Jetson', 32 * GiB, { unified: true })], undefined],
  ['the NVIDIA card with the most memory', [nvidia('RTX 3060', 12 * GiB), nvidia('RTX 4090', 24 * GiB, { index: 1 })], 'RTX 4090'],
])('with %s the plans are fitted to the right GPU', (_, devices, name) => {
  expect(cudaDevice(devices)?.name).toBe(name)
})

it.each<[string, { vramGb: number; ramGb?: number }, number, number, boolean]>([
  ['12 GB as the card reports it', { vramGb: 12 }, 12_282 * MiB, 16 * GiB, true],
  ['8 GB on a 6 GB card', { vramGb: 8 }, 6 * GiB, 16 * GiB, false],
  ['a plan that offloads, with enough system memory', { vramGb: 24, ramGb: 32 }, 24_564 * MiB, 31.9 * GiB, true],
  ['a plan that offloads, on 32 GB as Linux reports it', { vramGb: 24, ramGb: 32 }, 24_564 * MiB, 32_650_936 * KiB, true],
  ['a plan that offloads, short of system memory', { vramGb: 24, ramGb: 32 }, 24 * GiB, 16 * GiB, false],
])('a plan fits %s only with the memory it needs', (_, plan, vram, ram, fit) => {
  expect(fits(plan, vram, ram)).toBe(fit)
})

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-first-run-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

it('counts each model file once, through links as in the Hugging Face cache, and a diffusers folder as one', async () => {
  await mkdir(join(dir, 'blobs'))
  await writeFile(join(dir, 'blobs/abc'), 'weights')
  await mkdir(join(dir, 'models/loras'), { recursive: true })
  await writeFile(join(dir, 'models/loras/film.safetensors'), '')
  await writeFile(join(dir, 'models/loras/notes.txt'), '')
  await symlink(join(dir, 'blobs/abc'), join(dir, 'models/loras/linked.safetensors'))
  await mkdir(join(dir, 'models/sdxl/unet'), { recursive: true })
  await writeFile(join(dir, 'models/sdxl/model_index.json'), '{}')
  await writeFile(join(dir, 'models/sdxl/unet/diffusion_pytorch_model.safetensors'), '')
  expect(await countModels(join(dir, 'models'))).toBe(3)
})
