import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { GenerateRequest } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import type { Source } from './models.ts'
import { estimate, progressOf, runError, serverCall, videoCall } from './request.ts'
import { videoRow } from './video.ts'

/** What the server says of a run it refuses as too large (python/placement.py's `refusal`). */
function serverRefusal(data: { needed: number; total: number; width: number; height: number; frames: number }): string {
  const placement = fileURLToPath(new URL('../python/placement.py', import.meta.url))
  const code = [
    'import importlib.util, json, sys',
    'spec = importlib.util.spec_from_file_location("placement", sys.argv[1])',
    'placement = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(placement)',
    'print(placement.refusal(**json.loads(sys.argv[2])))',
  ].join('\n')
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const run = spawnSync(python, ['-I', '-B', '-c', code, placement, JSON.stringify(data)], { encoding: 'utf8' })
  expect(run.status, run.stderr).toBe(0)
  return run.stdout
}

const request: GenerateRequest = {
  kind: 'image',
  prompt: 'a lighthouse',
  negative: '',
  model: '/m.safetensors',
  tier: 'standard',
  vae: '',
  loras: [],
  sampler: 'euler',
  scheduler: 'normal',
  steps: 20,
  cfg: 5,
  shift: 0,
  seed: 1,
  width: 512,
  height: 512,
  dir: '/out',
}
const sources = new Map([
  ['/m.safetensors', { path: '/m.safetensors', architecture: 'sd1', size: 1 }],
  ['/sd1-lora.safetensors', { path: '/sd1-lora.safetensors', architecture: 'sd1', size: 1 }],
  ['/sdxl-lora.safetensors', { path: '/sdxl-lora.safetensors', architecture: 'sdxl', size: 1 }],
  ['/birefnet.safetensors', { path: '/birefnet.safetensors', architecture: 'birefnet', size: 1 }],
  ['/sam2/model.safetensors', { path: '/sam2/model.safetensors', architecture: 'sam2', size: 1 }],
  ['/qwen-edit', { path: '/qwen-edit', architecture: 'qwen-image-edit', size: 1 }],
  ['/qwen-lora.safetensors', { path: '/qwen-lora.safetensors', architecture: 'qwen-image', size: 1 }],
])
/** The `generate` params of `r`. */
const serverParams = (r: GenerateRequest) => serverCall(r, sources, '/out/p.png').params

describe('the app’s request, in the server’s terms', () => {
  it('redraws a picture where its mask is white, and only with a picture to redraw', () => {
    const inpaint = serverParams({ ...request, init: { path: '/init.png', strength: 0.7 }, mask: '/mask.png' })
    expect(inpaint).toMatchObject({ init: { path: '/init.png', strength: 0.7 }, mask: '/mask.png' })
    expect(serverParams({ ...request, mask: '/mask.png' })).not.toHaveProperty('mask')
  })

  it('passes the LoRAs of the model’s family with their strengths, and refuses one of another family', () => {
    const lora = (id: string) => ({ ...request, loras: [{ id, strength: 0.8 }] })
    expect(serverParams(lora('/sd1-lora.safetensors'))).toMatchObject({
      loras: [{ path: '/sd1-lora.safetensors', strength: 0.8 }],
    })
    expect(() => serverParams(lora('/sdxl-lora.safetensors'))).toThrow('与模型的基础模型不同')
  })

  it('gives an edit model the LoRAs of the model it was trained from', () => {
    const edit = {
      ...request,
      task: 'instruct-edit',
      model: '/qwen-edit',
      media: ['/in.png'],
      loras: [{ id: '/qwen-lora.safetensors', strength: 1 }],
    }
    expect(serverParams(edit)).toMatchObject({ loras: [{ path: '/qwen-lora.safetensors', strength: 1 }] })
  })

  it.each([
    [
      'remove-background',
      { model: '/birefnet.safetensors', media: ['/in.png'] },
      { method: 'remove_background', params: { model: sources.get('/birefnet.safetensors'), input: '/in.png', output: '/out/p.png' } },
    ],
    [
      'segment',
      {
        model: '/sam2/model.safetensors',
        media: ['/in.png'],
        params: {
          points: [
            { x: 3, y: 4, include: true },
            { x: 5, y: 6, include: false },
            { x: 7, y: 8 },
          ],
        },
      },
      {
        method: 'segment',
        params: {
          model: sources.get('/sam2/model.safetensors'),
          input: '/in.png',
          points: [
            { x: 3, y: 4, include: true },
            { x: 5, y: 6, include: false },
            { x: 7, y: 8, include: true },
          ],
          output: '/out/p.png',
        },
      },
    ],
    [
      'instruct-edit',
      { model: '/qwen-edit', references: ['/in.png'], prompt: 'make it dusk' },
      {
        method: 'generate',
        params: { model: sources.get('/qwen-edit'), reference: '/in.png', prompt: 'make it dusk', steps: 40, cfg: 4, output: '/out/p.png' },
      },
    ],
    [
      'inpaint',
      { init: { path: '/in.png', strength: 0.5 }, mask: '/m.png' },
      { method: 'generate', params: { init: { path: '/in.png', strength: 0.5 }, mask: '/m.png' } },
    ],
  ] as const)('a %s request becomes the server call for that task', (task, rest, call) => {
    expect(serverCall({ ...request, task, ...rest } as GenerateRequest, sources, '/out/p.png')).toMatchObject(call)
  })

  it.each([
    ['no picture to cut out', { task: 'remove-background', model: '/birefnet.safetensors' }, '没有收到要处理的图片'],
    [
      'no point to select at',
      { task: 'segment', model: '/sam2/model.safetensors', media: ['/in.png'], params: { points: [] } },
      '点一个点',
    ],
    [
      'a point without pixels',
      { task: 'segment', model: '/sam2/model.safetensors', media: ['/in.png'], params: { points: [{ x: 1 }] } },
      '以像素计的 x 和 y',
    ],
    ['a task it has no method for', { task: 'video-upscale', media: ['/in.mp4'] }, '不支持这项任务（video-upscale）'],
  ] as const)('refuses a task request with %s, saying why', (_, rest, why) => {
    expect(() => serverCall({ ...request, ...rest } as GenerateRequest, sources, '/out/p.png')).toThrow(why)
  })
})

describe('the GPU memory a run asks for', () => {
  const GiB = 2 ** 30
  it.each([
    ['an SDXL file', 6.5 * GiB, 'image', 9.5 * GiB],
    ['a Flux folder', 31 * GiB, 'image', 34 * GiB],
    ['a video folder, whose frames need more room', 16 * GiB, 'video', 22 * GiB],
  ] as const)('is the size on disk of %s and the room the run needs besides', (_, size, kind, bytes) => {
    expect(estimate(size, kind)).toBe(bytes)
  })
})

describe('what the server says, in the app’s terms', () => {
  it.each([
    [{ phase: 'load' }, { phase: '加载模型' }],
    [
      { phase: 'sample', step: 10, steps: 20 },
      { phase: '生成中', fraction: 0.475 },
    ],
    [
      { phase: 'decode', step: 20, steps: 20 },
      { phase: '解码', fraction: 0.95 },
    ],
    [
      { phase: 'sample', step: 4, steps: 8, preview: true },
      { phase: '生成中', fraction: 0.475, preview: true },
    ],
    [{ phase: 'encode' }, { phase: '编码视频' }],
  ])('reports %o as %o, short of done until the picture is written', (event, progress) => {
    expect(progressOf({ id: 1, event: 'progress', ...event })).toEqual(progress)
  })

  it.each([
    ['gpu', [{ label: '改用省显存模式（较慢）后重试', setting: 'vram', value: 'low' }]],
    ['model', [{ label: '改用最低显存模式（很慢）后重试', setting: 'vram', value: 'lowest' }]],
    ['sequential', []],
    [undefined, []],
  ])('fails a run out of memory placed %s with only a vram mode that rules that placement out as its fix', (placed, fixes) => {
    const error = runError('out_of_memory', 'CUDA out of memory. Tried to allocate 2.00 GiB', { placed })
    expect(error).toMatchObject({ message: expect.stringMatching(/^显存不足/), code: 'out_of_memory', fixes })
  })

  it.each([
    ['model', 'no such folder', '无法加载模型：no such folder'],
    ['lora', 'bad.safetensors: no such file', '无法加载 LoRA：bad.safetensors: no such file'],
    ['encode', 'FFmpeg could not encode the video (exit code 1)', '无法编码视频：FFmpeg could not encode the video (exit code 1)'],
  ])('says in Chinese what a %s failure stopped, keeping the server’s details', (code, message, words) => {
    expect(runError(code, message, {}).message).toBe(words)
  })

  it.each([
    ['no_gpu', 'cuda'],
    ['lora', 'model'],
    ['encode', 'io'],
    ['busy', 'engine_error'],
    ['unknown_new_code', 'engine_error'],
  ])('maps the server-only %s code to the actionable app code %s', (code, expected) => {
    expect(runError(code, 'failed', {}).code).toBe(expected)
  })

  it('does not expose a local model path or credential from an engine error', () => {
    const error = runError('model', 'could not open /private/models/token-secret.safetensors; token=abc123', {})
    expect(error.message).toContain('无法加载模型：could not open 本地文件')
    expect(error.message).not.toContain('token=abc123')
    expect(error.message).not.toContain('/private/models/token-secret.safetensors')
  })

  it('offers no fix for a failure that is not running out of memory', () => {
    expect(runError('lora', 'bad.safetensors: no such file', { placed: 'gpu' })).toMatchObject({ code: 'model', fixes: [] })
  })

  it('fails a video too large for the GPU however placed as out of memory, saying what it needs, with no vram mode', () => {
    // What the server answered on an A6000 simulating a 16 GB card.
    const data = { needed: 24738472924, total: 16966462122, width: 848, height: 480, frames: 121 }
    expect(runError('too_large', 'needs about 23 GB of GPU memory', data)).toMatchObject({
      message: '这个模型在 848×480、121 帧时需要约 23 GB 显存，这块显卡只有 16 GB',
      code: 'out_of_memory',
      fixes: [],
    })
  })

  it.each([
    [22.49, 22],
    [22.5, 23],
    [23.04, 23],
    [23.5, 24],
    [24.5, 25],
  ])('says a video that needs %f GiB needs %i GB, as the server does', (gib, gb) => {
    const data = { needed: Math.round(gib * 2 ** 30), total: 16 * 2 ** 30, width: 848, height: 480, frames: 121 }
    expect(runError('too_large', '', data).message).toContain(`约 ${gb} GB 显存`)
    expect(serverRefusal(data)).toContain(`about ${gb} GB of GPU memory`)
  })
})

describe('a video request, in the server’s terms', () => {
  const folder = (path: string, cls: string, transformer: Record<string, unknown> = {}): [string, Source] => [
    path,
    { path, architecture: 'wan', size: 1, video: videoRow({ index: { _class_name: cls }, transformer })! },
  ]
  const videos = new Map([
    folder('/wan-t2v', 'WanPipeline', { num_attention_heads: 12 }),
    folder('/wan-i2v', 'WanImageToVideoPipeline'),
    folder('/wan-flf2v', 'WanImageToVideoPipeline', { pos_embed_seq_len: 514 }),
    folder('/ltx', 'LTXPipeline'),
    folder('/ltx-condition', 'LTXConditionPipeline'),
    ['/m.safetensors', sources.get('/m.safetensors')!],
  ])
  const video: GenerateRequest = { ...request, kind: 'video', model: '/wan-t2v', width: 832, height: 480, duration: 5, fps: 16, shift: 0 }
  const files = { output: '/out/video.mp4', poster: '/out/poster.png' }
  const params = (rest: Partial<GenerateRequest>) => videoCall({ ...video, ...rest }, videos, files).params

  it('asks a Wan text-to-video model for 81 frames of 5 s at 16 fps, written to the request folder with a poster', () => {
    expect(videoCall(video, videos, files)).toEqual({
      method: 'generate_video',
      params: {
        model: { path: '/wan-t2v', cls: 'WanPipeline' },
        prompt: 'a lighthouse',
        negative: '',
        steps: 20,
        cfg: 5,
        flow_shift: 3,
        seed: 1,
        width: 832,
        height: 480,
        frames: 81,
        fps: 16,
        output: '/out/video.mp4',
        poster: '/out/poster.png',
      },
    })
  })

  it.each([
    ['a Wan FLF2V model starts and ends on pictures', '/wan-flf2v', { model: { path: '/wan-flf2v', cls: 'WanImageToVideoPipeline' } }],
    [
      'an LTX condition model takes both frames as its conditions',
      '/ltx-condition',
      { model: { path: '/ltx-condition', cls: 'LTXConditionPipeline' } },
    ],
  ])('%s', (_, model, call) => {
    expect(params({ model, firstFrame: '/first.png', lastFrame: '/last.png' })).toMatchObject({
      ...call,
      first: '/first.png',
      last: '/last.png',
    })
  })

  it('loads an LTX folder with its image-to-video pipeline when the request starts from a picture', () => {
    expect(params({ model: '/ltx', firstFrame: '/first.png' })).toMatchObject({
      model: { cls: 'LTXImageToVideoPipeline' },
      first: '/first.png',
    })
    expect(params({ model: '/ltx' })).toMatchObject({ model: { cls: 'LTXPipeline' } })
  })

  it.each([
    ['an image model', { model: '/m.safetensors' }, '未找到该视频模型的文件'],
    ['a first frame for a text-to-video model', { firstFrame: '/first.png' }, '不支持首帧'],
    ['no first frame for an image-to-video model', { model: '/wan-i2v' }, '需要首帧'],
    ['a last frame for a model that cannot end on one', { model: '/wan-i2v', firstFrame: '/f.png', lastFrame: '/l.png' }, '不支持尾帧'],
    ['a LoRA', { loras: [{ id: '/sd1-lora.safetensors', strength: 1 }] }, '不能使用 LoRA'],
  ])('refuses %s, saying why', (_, rest, why) => {
    expect(() => params(rest)).toThrow(why)
  })
})
