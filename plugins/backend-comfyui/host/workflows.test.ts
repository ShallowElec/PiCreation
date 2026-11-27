import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { capabilitiesOf, fill, type Asked, type Graph } from './workflows.ts'

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../test/fixtures/${name}.json`, import.meta.url), 'utf8')) as Graph
const WAN_T2V = fixture('wan-t2v')
const WAN_FLF2V = fixture('wan-flf2v')
/** LTX-Video's image to video as ComfyUI's example exports it. */
const LTX_I2V: Graph = {
  '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'ltx-video-2b-v0.9.5.safetensors' } },
  '2': { class_type: 'CLIPLoader', inputs: { clip_name: 't5xxl_fp16.safetensors', type: 'ltxv', device: 'default' } },
  '3': { class_type: 'CLIPTextEncode', inputs: { text: 'a woman walking', clip: ['2', 0] } },
  '4': { class_type: 'CLIPTextEncode', inputs: { text: 'worst quality', clip: ['2', 0] } },
  '5': { class_type: 'LoadImage', inputs: { image: 'start.png' } },
  '6': {
    class_type: 'LTXVImgToVideo',
    inputs: {
      positive: ['3', 0],
      negative: ['4', 0],
      vae: ['1', 2],
      image: ['5', 0],
      width: 768,
      height: 512,
      length: 97,
      batch_size: 1,
      strength: 1,
    },
  },
  '7': { class_type: 'LTXVConditioning', inputs: { positive: ['6', 0], negative: ['6', 1], frame_rate: 25 } },
  '8': {
    class_type: 'KSampler',
    inputs: {
      seed: 1,
      steps: 30,
      cfg: 3,
      sampler_name: 'euler',
      scheduler: 'normal',
      denoise: 1,
      model: ['1', 0],
      positive: ['7', 0],
      negative: ['7', 1],
      latent_image: ['6', 2],
    },
  },
  '9': { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['1', 2] } },
  '10': { class_type: 'SaveWEBM', inputs: { images: ['9', 0], filename_prefix: 'ComfyUI', codec: 'vp9', fps: 24, crf: 32 } },
}
/** Wan text to video saving a GIF through VideoHelperSuite, which the app does not take as a video. */
const WAN_GIF: Graph = {
  ...WAN_T2V,
  '50': { class_type: 'VHS_VideoCombine', inputs: { images: ['8', 0], frame_rate: 16, format: 'image/gif', loop_count: 0 } },
}

const asked = (r: Partial<Asked> = {}): Asked => ({
  prompt: 'a lighthouse at dusk',
  negative: 'text',
  steps: 20,
  cfg: 5,
  width: 832,
  height: 480,
  seed: 3,
  duration: 5,
  fps: 16,
  ...r,
})

describe('a workflow in API format', () => {
  it.each([
    ['Wan text to video', WAN_T2V, ['text-to-video']],
    ['Wan first and last frame to video', WAN_FLF2V, ['image-to-video', 'last-frame']],
    ['LTX-Video image to video', LTX_I2V, ['image-to-video']],
    ['a video saved as a GIF', WAN_GIF, ['text-to-image']],
  ])('offers what %s can do', (_, graph, capabilities) => {
    expect(capabilitiesOf(graph)).toEqual(capabilities)
  })

  it.each([
    ['Wan’s, four frames a step, 5 s at 16 fps', WAN_T2V, '40', 5, 16, 81],
    ['Wan’s, four frames a step, 2 s at 24 fps', WAN_FLF2V, '67', 2, 24, 49],
    ['LTX-Video’s, eight frames a step, 5 s at 24 fps', LTX_I2V, '6', 5, 24, 121],
  ])('counts the frames by the latent node’s rule: %s', (_, graph, node, duration, fps, length) => {
    expect(fill(graph, asked({ duration, fps }), {})[node]?.inputs['length']).toBe(length)
  })

  it('gives the frame rate asked to every node that takes one', () => {
    const graph = fill(LTX_I2V, asked({ fps: 24 }), {})
    expect([graph['7']?.inputs['frame_rate'], graph['10']?.inputs['fps']]).toEqual([24, 24])
  })

  it('puts the first and last frames into the LoadImage nodes that feed the start and end images', () => {
    const graph = fill(WAN_FLF2V, asked(), { first: 'picreation/first.png', last: 'picreation/last.png' })
    expect([graph['72']?.inputs['image'], graph['52']?.inputs['image']]).toEqual(['picreation/first.png', 'picreation/last.png'])
  })
})
