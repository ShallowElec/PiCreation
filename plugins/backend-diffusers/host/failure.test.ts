import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { runError } from './failure.ts'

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

const FLUX = '/data/models/flux1-dev-fp8.safetensors'
const FLUX_CALL = { model: { path: FLUX, architecture: 'flux' } }
const WAN_CALL = { model: { path: '/data/models/Wan2.2-TI2V-5B', cls: 'WanPipeline' } }
/** What safetensors 0.8.0 answers for a file whose last bytes are missing. */
const CUT = 'SafetensorError: Error while deserializing header: incomplete metadata, file not fully covered'
const SIZES =
  'size mismatch for conv_in.weight: copying a param with shape torch.Size([320, 9, 3, 3]) from checkpoint, the shape in current model is torch.Size([320, 4, 3, 3]).'
const OOM = 'CUDA out of memory. Tried to allocate 2.00 GiB. GPU 0 has a total capacity of 23.69 GiB of which 1.20 GiB is free.'
/** What the server says of `file` when diffusers could not read it because of `cause`. */
const unread = (file: string, cause: string) =>
  `OSError: Unable to load weights from checkpoint file for '${file}' at '${file}'. \nUnicodeDecodeError: 'utf-8' codec can't decode byte 0xd0 in position 0: invalid continuation byte\n${cause}`

describe('a failure of the server', () => {
  it.each([
    ['gpu', [{ label: '改用省显存模式（较慢）后重试', setting: 'vram', value: 'low' }]],
    ['model', [{ label: '改用最低显存模式（很慢）后重试', setting: 'vram', value: 'lowest' }]],
    ['sequential', []],
    [undefined, []],
  ])('fails a run out of memory placed %s with only a vram mode that rules that placement out as its fix', (placed, fixes) => {
    const error = runError('out_of_memory', OOM, { placed })
    expect(error).toMatchObject({ message: '显存不足', code: 'out_of_memory', fixes, said: OOM })
  })

  it.each<[what: string, code: string, said: string, params: object, sentence: string, known: string]>([
    // diffusers' load_state_dict (models/model_loading_utils.py), and below it the error it came from (python/said.py).
    ['a file cut short', 'model', unread(FLUX, CUT), FLUX_CALL, '模型文件「flux1-dev-fp8.safetensors」不完整或已损坏，请重新下载', 'model'],
    [
      'one file of a folder cut short',
      'model',
      unread('/data/models/Wan2.2-TI2V-5B/transformer/diffusion_pytorch_model-00002-of-00003.safetensors', CUT),
      WAN_CALL,
      '模型「Wan2.2-TI2V-5B」的文件「transformer/diffusion_pytorch_model-00002-of-00003.safetensors」不完整或已损坏，请重新下载',
      'model',
    ],
    // safetensors' own, which the SAM 2.1 and BiRefNet loads pass on.
    ['a file that is no weights', 'error', CUT, FLUX_CALL, '模型文件「flux1-dev-fp8.safetensors」不完整或已损坏，请重新下载', 'model'],
    // diffusers' _get_model_file (utils/hub_utils.py) and transformers' _get_resolved_checkpoint_files (modeling_utils.py).
    [
      'a folder that lacks a file',
      'model',
      'OSError: Error no file named diffusion_pytorch_model.safetensors found in directory /data/models/Wan2.2-TI2V-5B/transformer.',
      WAN_CALL,
      '模型「Wan2.2-TI2V-5B」缺少文件「transformer/diffusion_pytorch_model.safetensors」，请重新下载',
      'model',
    ],
    [
      'a folder that lacks a file of either format',
      'model',
      'OSError: Error no file named model.safetensors, or pytorch_model.bin, found in directory /data/models/Wan2.2-TI2V-5B/text_encoder.',
      WAN_CALL,
      '模型「Wan2.2-TI2V-5B」缺少文件「text_encoder/model.safetensors」，请重新下载',
      'model',
    ],
    [
      'a folder that lacks a part of a file',
      'model',
      'FileNotFoundError: /data/models/Wan2.2-TI2V-5B/transformer does not appear to have a file named diffusion_pytorch_model-00003-of-00003.safetensors which is required according to the checkpoint index.',
      WAN_CALL,
      '模型「Wan2.2-TI2V-5B」缺少文件「transformer/diffusion_pytorch_model-00003-of-00003.safetensors」，请重新下载',
      'model',
    ],
    // loaders/single_file.py, for a file with the transformer only.
    [
      'a file without the text encoder',
      'error',
      'SingleFileComponentError: Failed to load CLIPTextModel. Weights for this component appear to be missing in the checkpoint.',
      FLUX_CALL,
      '模型文件「flux1-dev-fp8.safetensors」里没有文本编码器，请更换模型',
      'model',
    ],
    // huggingface_hub's snapshot_download (_snapshot_download.py), for the configs of a single file.
    [
      'configs it cannot fetch',
      'model',
      'LocalEntryNotFoundError: Got: ConnectError: [Errno 111] Connection refused\nAn error happened while trying to locate the files on the Hub, and we cannot find the appropriate snapshot folder for the specified revision on the local disk. Please check your internet connection and try again.',
      FLUX_CALL,
      '无法从 Hugging Face 下载模型「flux1-dev-fp8.safetensors」需要的配置文件，请检查网络后重试',
      'model',
    ],
    // PyTorch's load_state_dict.
    [
      'weights of another model',
      'model',
      `RuntimeError: Error(s) in loading state_dict for UNet2DConditionModel:\n\t${SIZES}`,
      FLUX_CALL,
      'Diffusers 不支持模型「flux1-dev-fp8.safetensors」，请更换模型',
      'model',
    ],
    [
      'a load that failed otherwise',
      'model',
      "KeyError: 'time_embed'",
      FLUX_CALL,
      'Diffusers 无法加载模型「flux1-dev-fp8.safetensors」',
      'model',
    ],
    [
      'a LoRA cut short',
      'lora',
      `ink.safetensors: ${unread('/data/loras/ink.safetensors', CUT)}`,
      FLUX_CALL,
      'LoRA「ink.safetensors」不完整或已损坏，请重新下载',
      'model',
    ],
    [
      'a LoRA of another model',
      'lora',
      `ink.safetensors: RuntimeError: Error(s) in loading state_dict for UNet2DConditionModel:\n\t${SIZES}`,
      FLUX_CALL,
      'LoRA「ink.safetensors」不适用于这个模型，请移除它',
      'model',
    ],
    [
      'a LoRA it cannot use',
      'lora',
      'ink.safetensors: ValueError: `network_alphas` is wrong',
      FLUX_CALL,
      '无法使用 LoRA「ink.safetensors」，请移除它或更换',
      'model',
    ],
    // c10/core/impl/alloc_cpu.cpp, NumPy, and the system's numbers for a file it cannot map, in the words of any language.
    [
      'too little system memory',
      'model',
      "RuntimeError: [enforce fail at alloc_cpu.cpp:125] err == 0. DefaultCPUAllocator: can't allocate memory: you tried to allocate 536870912 bytes. Error code 12 (Cannot allocate memory)",
      FLUX_CALL,
      '系统内存不足，请关闭占用内存的程序后重试',
      'engine_error',
    ],
    ['too little memory for Python', 'error', 'MemoryError: ', FLUX_CALL, '系统内存不足，请关闭占用内存的程序后重试', 'engine_error'],
    [
      'a paging file too small for a model',
      'model',
      unread(FLUX, 'OSError: 页面文件太小，无法完成操作。 (os error 1455)'),
      FLUX_CALL,
      '系统内存不足，请关闭占用内存的程序后重试',
      'engine_error',
    ],
    // pipelines/stable_diffusion/pipeline_stable_diffusion.py's check_inputs.
    [
      'a size it cannot make',
      'error',
      'ValueError: `height` and `width` have to be divisible by 8 but are 516 and 900.',
      FLUX_CALL,
      'Diffusers 不支持 900×516：宽和高必须是 8 的倍数',
      'engine_error',
    ],
    [
      'a card its PyTorch lacks',
      'error',
      'AcceleratorError: CUDA error: no kernel image is available for execution on the device',
      FLUX_CALL,
      '「Diffusers 运行环境」的 PyTorch 版本不支持这张显卡',
      'engine_error',
    ],
    [
      'no GPU',
      'no_gpu',
      'PyTorch cannot reach a CUDA GPU',
      FLUX_CALL,
      'PyTorch 无法使用显卡：检查 NVIDIA 驱动，或在「引擎与平台」中修复「Diffusers 运行环境」',
      'cuda',
    ],
    ['a video it cannot encode', 'encode', 'FFmpeg could not encode the video (exit code 1)', WAN_CALL, '无法编码视频，请重试', 'io'],
    [
      'what is not known here',
      'error',
      'RuntimeError: cuDNN error: CUDNN_STATUS_INTERNAL_ERROR',
      FLUX_CALL,
      '「Diffusers 本地引擎」没有完成这次生成',
      'engine_error',
    ],
  ])('says of %s what it is, and keeps the server’s words', (_, code, said, params, message, known) => {
    expect(runError(code, said, {}, params as Record<string, unknown>)).toMatchObject({ message, code: known, fixes: [], said })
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
