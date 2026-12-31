import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GenerateRequest } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { readFolder, snapFrames, snapSide, videoRow, videoShape, type FolderConfig, type VideoRow } from './video.ts'

/** The row of a folder with model_index.json `_class_name` `cls`, and these other configs. */
const row = (cls: string, rest: Omit<FolderConfig, 'index'> & { index?: Record<string, unknown> } = {}): VideoRow =>
  videoRow({ ...rest, index: { _class_name: cls, ...rest.index } })!

const WAN_13B = row('WanPipeline', { transformer: { num_attention_heads: 12 } })

const request = (rest: Partial<GenerateRequest>): GenerateRequest => ({
  kind: 'video',
  prompt: 'a ferret',
  negative: '',
  model: '/wan',
  tier: 'standard',
  vae: '',
  loras: [],
  sampler: 'euler',
  scheduler: 'normal',
  steps: 30,
  cfg: 5,
  shift: 0,
  seed: 1,
  width: 832,
  height: 480,
  duration: 5,
  fps: 16,
  dir: '/out',
  ...rest,
})

describe('the frames a video pipeline takes', () => {
  it.each([
    ['Wan, 4k+1', WAN_13B, 80, 81],
    ['Wan, 4k+1', WAN_13B, 48, 49],
    ['Wan, at most 81', WAN_13B, 200, 81],
    ['Wan, at least 5', WAN_13B, 1, 5],
    ['LTX-Video, 8k+1', row('LTXPipeline'), 120, 121],
    ['LTX-Video, at most 257', row('LTXPipeline'), 400, 257],
    ['CogVideoX, 49 only', row('CogVideoXPipeline'), 24, 49],
  ])('%s: %i wanted is %i', (_, r, wanted, frames) => {
    expect(snapFrames(wanted, r.frames)).toBe(frames)
  })
})

describe('the sides of a video', () => {
  it.each([
    [850, 16, 848],
    [720, 32, 704],
    [10, 16, 16],
  ])('%i on a grid of %i is %i', (side, grid, snapped) => {
    expect(snapSide(side, grid)).toBe(snapped)
  })
})

describe("a folder's pipeline", () => {
  it.each<[string, VideoRow, Partial<VideoRow>]>([
    [
      'Wan 2.1 1.3B draws 480p at 16 fps',
      WAN_13B,
      {
        name: 'Wan 2.1',
        limits: {
          sizes: [
            { width: 832, height: 480 },
            { width: 480, height: 832 },
          ],
          fps: [16],
          durations: [1, 2, 3, 4, 5],
        },
      },
    ],
    [
      'Wan 2.2 TI2V 5B, told by its VAE, draws 1280×704 at 24 fps and starts from a picture through the image pipeline',
      row('WanPipeline', { index: { expand_timesteps: true, transformer_2: [null, null] }, vae: { z_dim: 48 } }),
      {
        name: 'Wan 2.2',
        fromImage: 'WanImageToVideoPipeline',
        capabilities: ['text-to-video', 'image-to-video'],
        grid: 32,
        frames: { mult: 4, plus: 1, min: 5, max: 121 },
      },
    ],
    [
      'Wan 2.1 FLF2V, told by its positional embedding, also ends on a picture',
      row('WanImageToVideoPipeline', { transformer: { pos_embed_seq_len: 514 } }),
      { capabilities: ['image-to-video', 'last-frame'] },
    ],
    ['Wan 2.1 I2V starts from a picture only', row('WanImageToVideoPipeline', { transformer: {} }), { capabilities: ['image-to-video'] }],
    [
      'CogVideoX 1.5, told by its temporal patch, draws 1360×768 at 16 fps',
      row('CogVideoXPipeline', { transformer: { patch_size_t: 2 } }),
      { name: 'CogVideoX 1.5', limits: { sizes: [{ width: 1360, height: 768 }], fps: [16], durations: [1, 2, 3, 4, 5] } },
    ],
    [
      'a HunyuanVideo 1.5 480p checkpoint, told by its target size of 640, draws 480p only',
      row('HunyuanVideo15Pipeline', { transformer: { target_size: 640 } }),
      {
        limits: {
          sizes: [
            { width: 848, height: 480 },
            { width: 480, height: 848 },
          ],
          fps: [24],
          durations: [1, 2, 3, 4, 5],
        },
      },
    ],
    [
      'a HunyuanVideo 1.5 720p checkpoint, told by its target size of 960, draws 720p only',
      row('HunyuanVideo15ImageToVideoPipeline', { transformer: { target_size: 960 } }),
      {
        capabilities: ['image-to-video'],
        limits: {
          sizes: [
            { width: 1280, height: 720 },
            { width: 720, height: 1280 },
          ],
          fps: [24],
          durations: [1, 2, 3, 4, 5],
        },
      },
    ],
  ])('%s', (_, r, expected) => {
    expect(r).toMatchObject(expected)
  })

  it.each(['WanVACEPipeline', 'LTX2Pipeline', 'FluxPipeline'])('is not offered when it is a %s', (cls) => {
    expect(videoRow({ index: { _class_name: cls } })).toBeNull()
  })

  it('draws 720p too with a 14B Wan transformer', () => {
    const sizes = row('WanPipeline', { transformer: { num_attention_heads: 40 } }).limits.sizes
    expect(sizes).toContainEqual({ width: 1280, height: 720 })
    expect(WAN_13B.limits.sizes).not.toContainEqual({ width: 1280, height: 720 })
  })
})

describe('the configs read from a diffusers folder', () => {
  it('are its model index with the VAE, transformer and guider configs it has, and none without a model index', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-video-'))
    try {
      await mkdir(join(dir, 'wan', 'vae'), { recursive: true })
      await writeFile(join(dir, 'wan', 'model_index.json'), '{"_class_name": "WanPipeline"}')
      await writeFile(join(dir, 'wan', 'vae', 'config.json'), '{"z_dim": 48}')
      await mkdir(join(dir, 'wan', 'guider'))
      await writeFile(join(dir, 'wan', 'guider', 'guider_config.json'), '{"guidance_scale": 1.0}')
      expect(await readFolder(join(dir, 'wan'))).toEqual({
        index: { _class_name: 'WanPipeline' },
        vae: { z_dim: 48 },
        guider: { guidance_scale: 1 },
      })
      expect(await readFolder(dir)).toBeNull()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('a video request in the terms of its pipeline', () => {
  it.each([
    ['5 s at 16 fps is 81 frames', { duration: 5 }, { frames: 81, fps: 16 }],
    ['3 s at 16 fps is 49 frames', { duration: 3 }, { frames: 49 }],
    ['an over-long one is capped at the most it takes', { duration: 10 }, { frames: 81 }],
    ['a frame rate it does not make is its own', { fps: 24, duration: 5 }, { frames: 81, fps: 16 }],
    ['the size is snapped down to its grid', { width: 850, height: 490 }, { width: 848, height: 480 }],
  ])('%s', (_, rest, shape) => {
    expect(videoShape(request(rest), WAN_13B)).toMatchObject(shape)
  })

  it.each<[string, VideoRow, Partial<GenerateRequest>, number | null]>([
    ["the recipe's, even a new recipe's 5 on Wan at 480p", WAN_13B, { shift: 5 }, 5],
    ["the recipe's over HunyuanVideo's folder's", row('HunyuanVideoPipeline'), { shift: 5 }, 5],
    ["Wan's at 480p, 3, for a recipe whose shift is 0", WAN_13B, {}, 3],
    ["Wan's at 720p, 5, for a recipe whose shift is 0", WAN_13B, { width: 1280, height: 720 }, 5],
    ["HunyuanVideo's folder's for a recipe whose shift is 0", row('HunyuanVideoPipeline'), {}, null],
    ["CogVideoX's scheduler takes none, whatever the recipe says", row('CogVideoXPipeline'), { shift: 8 }, null],
  ])('the flow shift: %s', (_, r, rest, shift) => {
    expect(videoShape(request(rest), r).flowShift).toBe(shift)
  })
})
