/** What each engine says of the failures a person meets, in its own words, and what a page then shows of it. */
import type { RunError } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { answerOf, explain as explainWebUi } from '../../../plugins/backend-a1111/host/failure.ts'
import { nodeFailure, startFailure, type NodeFailure } from '../../../plugins/backend-comfyui/host/failure.ts'
import { runError } from '../../../plugins/backend-diffusers/host/failure.ts'
import { explain as explainMoss } from '../../../plugins/backend-moss/host/failure.ts'
import { ended as sdcppEnded } from '../../../plugins/backend-sdcpp/host/failure.ts'
import type { GenerateHooks, Job } from './backend'
import { gpuRunner } from './gpu/fixes'
import { PluginError } from './pluginHost'
import type { RunFailure } from './runs'
import { saidBy, shownSaid } from './said'
import type { Recipe } from './shared/image'

const HOME = '/home/ada'
const MODELS = '/mnt/ada/models'
const PROMPT = 'a lighthouse for Mr Lee, in heavy fog at dawn'

const moss = (code: string, said: string): RunError & { said?: string } => {
  const asked = { load: { model: `${MODELS}/MOSS`, tier: 'high', dit_file: `${MODELS}/moss.safetensors` }, generate: { loras: [] } }
  const { message, ...known } = explainMoss(code, said, asked)
  return Object.assign(new Error(message), known, { said })
}

/** As `handle_exception` of modules/api/api.py answers, whose `body` is the request. */
const webui = (error: string, errors: string): RunError & { said?: string } => {
  const answer = answerOf(500, JSON.stringify({ error, detail: '', body: JSON.stringify({ prompt: PROMPT }), errors }))
  const { message, ...known } = explainWebUi(answer, 'dreamshaper_8.safetensors', false)
  return Object.assign(new Error(message), known, { said: answer.said })
}

const comfy = (exception_type: string, exception_message: string, node: NodeFailure = { node_id: '3', node_type: 'KSampler' }) =>
  nodeFailure({ ...node, exception_type, exception_message, current_inputs: { text: [PROMPT] } })

const diffusers = (code: string, said: string, data = {}) =>
  runError(code, said, data, { model: { path: `${MODELS}/flux1-dev.safetensors` }, prompt: PROMPT })

const OLD_DRIVER =
  'The NVIDIA driver on your system is too old (found version 11040). Please update your GPU driver by downloading and installing a new version from the URL: http://www.nvidia.com/Download/index.aspx'
const NO_KERNEL = 'CUDA error: no kernel image is available for execution on the device'
const CPU_ALLOCATOR =
  "[enforce fail at alloc_cpu.cpp:125] err == 0. DefaultCPUAllocator: can't allocate memory: you tried to allocate 536870912 bytes. Error code 12 (Cannot allocate memory)"
const OOM = 'CUDA out of memory. Tried to allocate 4.50 GiB. GPU 0 has a total capacity of 8.00 GiB of which 1.02 GiB is free.'
const CUDA_OOM = 'CUDA error: out of memory'

/** `error` as a page hears of it: through the plugin host, which cuts its words, and the kernel's fixes. */
async function shown(error: RunError & { said?: string }): Promise<RunFailure> {
  const said = saidBy(error.said)
  const plugin = 'picreation.backend-diffusers'
  const failure = new PluginError(
    error.message,
    plugin,
    error.code ?? 'engine_error',
    error.fixes,
    said === undefined ? undefined : shownSaid(said, [HOME, MODELS]),
  )
  const runner = gpuRunner(
    { generate: () => Promise.reject(failure) },
    {
      model: () => ({ cloud: false }),
      settings: () => [{ plugin, key: 'vram', type: 'choice', title: '显存', options: [{ value: 'low', title: '省显存' }], value: 'auto' }],
      gpu: () => ({ devices: [], holders: [], others: [], pressure: 'high' }),
    },
  )
  const job = { recipe: { model: 'any', output: 'image', width: 1024, height: 1024 } as Recipe } as Job
  return runner.generate(job, {} as GenerateHooks).then(
    () => expect.unreachable(),
    (failed: RunFailure) => failed,
  )
}

const SMALLER = '改为 832×832 后重试'

describe('a page shows of', () => {
  it.each<[what: string, error: RunError, message: string, code: string, fixes: string[], said: string]>([
    // MossInfer 2.3.1: planner.cpp:693 and :701, probe.cpp:148, safetensors.cpp:145 and model_index.cpp.
    [
      'MOSS without enough GPU memory',
      moss(
        'out_of_memory',
        'not enough GPU memory for 1024x1024 in any mode: the leanest plan needs a 6.12 GiB arena (DiT streamed), but only 1.40 GiB is available (budget 1.90 GiB). Close other GPU applications, raise the budget or lower the resolution.',
      ),
      '显存不足：至少需要 6.12 GB，可用 1.40 GB',
      'out_of_memory',
      [SMALLER],
      'not enough GPU memory for 1024x1024 in any mode: the leanest plan needs a 6.12 GiB arena (DiT streamed), but only 1.40 GiB is available (budget 1.90 GiB). Close other GPU applications, raise the budget or lower the resolution.',
    ],
    [
      'MOSS without enough system memory',
      moss(
        'out_of_memory',
        'not enough host memory for 1024x1024 in any mode: the leanest plan that fits the GPU needs 14.20 GiB of private host memory, over the 9.50 GiB limit. Close other applications or raise the host budget.',
      ),
      '系统内存不足：至少需要 14.20 GB，可用 9.50 GB，请关闭占用内存的程序后重试',
      'engine_error',
      [],
      'not enough host memory for 1024x1024 in any mode: the leanest plan that fits the GPU needs 14.20 GiB of private host memory, over the 9.50 GiB limit. Close other applications or raise the host budget.',
    ],
    [
      'MOSS whose GPU memory runs out while it makes the picture',
      moss('cuda', 'CUDA error cudaErrorMemoryAllocation (out of memory) in cudaMalloc(&ptr_, bytes) at cuda_check.cpp:35'),
      '显存不足',
      'out_of_memory',
      [SMALLER],
      'CUDA error cudaErrorMemoryAllocation (out of memory) in cudaMalloc(&ptr_, bytes) at cuda_check.cpp:35',
    ],
    [
      'MOSS whose system memory runs out while it loads a model',
      moss('cuda', 'CUDA error cudaErrorMemoryAllocation (out of memory) in cudaHostAlloc(&raw, total) at upload.cpp:265'),
      '系统内存不足，请关闭占用内存的程序后重试',
      'engine_error',
      [],
      'CUDA error cudaErrorMemoryAllocation (out of memory) in cudaHostAlloc(&raw, total) at upload.cpp:265',
    ],
    [
      'MOSS that something else killed',
      moss('exited', 'moss-server 被系统或其他程序结束，内存不足时也会这样（信号 SIGKILL）'),
      'MOSS 本地引擎被系统或其他程序结束，内存不足时也会这样，请重试',
      'exited',
      [],
      'moss-server 被系统或其他程序结束，内存不足时也会这样（信号 SIGKILL）',
    ],
    [
      'MOSS that the system killed',
      moss('exited', 'moss-server 意外退出，可能是内存不足（信号 SIGKILL）\nloaded in 8.1 s'),
      'MOSS 本地引擎意外退出，可能是内存不足，请关闭占用内存的程序后重试',
      'exited',
      [],
      'moss-server 意外退出，可能是内存不足（信号 SIGKILL）\nloaded in 8.1 s',
    ],
    [
      'MOSS that ended after a run it had no memory for',
      moss('exited', 'moss-server 已退出（代码 1）\nCUDA error cudaErrorMemoryAllocation (out of memory)'),
      'MOSS 本地引擎意外退出，请重试',
      'exited',
      [],
      'moss-server 已退出（代码 1）\nCUDA error cudaErrorMemoryAllocation (out of memory)',
    ],
    [
      'MOSS on an old driver',
      moss('cuda', 'the driver supports CUDA 12.4, this cu13 build needs CUDA 13.0 or newer'),
      '显卡驱动版本过低：MOSS 本地引擎需要支持 CUDA 13.0 的驱动',
      'cuda',
      [],
      'the driver supports CUDA 12.4, this cu13 build needs CUDA 13.0 or newer',
    ],
    [
      'MOSS with a file cut short',
      moss('model', `${MODELS}/moss.safetensors: header length 81920 exceeds file size 4096 (truncated file?)`),
      '模型文件「moss.safetensors」不完整，请重新下载',
      'model',
      [],
      'moss.safetensors: header length 81920 exceeds file size 4096 (truncated file?)',
    ],
    [
      'MOSS for a reason not known here',
      moss('internal', `cannot write ${HOME}/.cache/moss/plan.json`),
      '「MOSS 本地引擎」没有完成这次生成',
      'engine_error',
      [],
      'cannot write plan.json',
    ],
    // PyTorch's and safetensors' words, as the WebUI's handler answers them.
    [
      'the WebUI without enough GPU memory',
      webui('OutOfMemoryError', OOM),
      '显存不足',
      'out_of_memory',
      [SMALLER],
      `HTTP 500 OutOfMemoryError ${OOM}`,
    ],
    [
      'the WebUI without enough system memory',
      webui('RuntimeError', CPU_ALLOCATOR),
      '运行 WebUI 的电脑系统内存不足，请关闭占用内存的程序后重试',
      'engine_error',
      [],
      `HTTP 500 RuntimeError ${CPU_ALLOCATOR}`,
    ],
    [
      'the WebUI on an old driver',
      webui('RuntimeError', OLD_DRIVER),
      '显卡驱动版本过低，请更新驱动后重启 WebUI',
      'engine_error',
      [],
      `HTTP 500 RuntimeError ${OLD_DRIVER}`,
    ],
    // modules/sd_models.py:292.
    [
      'the WebUI with a file that is no weights',
      webui('AssertionError', `${MODELS}/Stable-diffusion/juggernaut.safetensors is not a safetensors file`),
      '模型文件「juggernaut.safetensors」不完整或已损坏，请重新下载',
      'model',
      [],
      'HTTP 500 AssertionError juggernaut.safetensors is not a safetensors file',
    ],
    [
      'the WebUI whose GPU memory runs out in a CUDA call',
      webui('RuntimeError', CUDA_OOM),
      '显存不足',
      'out_of_memory',
      [SMALLER],
      `HTTP 500 RuntimeError ${CUDA_OOM}`,
    ],
    // Forge: backend/loader.py's split_state_dict.
    [
      'Forge with a model of a family it does not know',
      webui('ValueError', 'Failed to recognize model type!'),
      'Forge 不支持模型「dreamshaper_8.safetensors」，或文件不完整，请更换模型',
      'model',
      [],
      'HTTP 500 ValueError Failed to recognize model type!',
    ],
    [
      'the WebUI for a reason not known here',
      webui('HTTPError', '403 Client Error: Forbidden for url: https://cdn.example.com/vae.pt?X-Amz-Signature=0f3c'),
      '「AUTOMATIC1111 / Forge」没有完成这次生成',
      'engine_error',
      [],
      'HTTP 500 HTTPError 403 Client Error: Forbidden for url: https://cdn.example.com/vae.pt?…',
    ],
    // ComfyUI: execution.py's handle_execution_error, and comfy/utils.py:127 for the file.
    [
      'ComfyUI without enough GPU memory',
      comfy('torch.OutOfMemoryError', OOM),
      'ComfyUI 显存不足，请减小图片尺寸后重试',
      'out_of_memory',
      [SMALLER],
      `KSampler (3): torch.OutOfMemoryError: ${OOM}`,
    ],
    [
      'ComfyUI whose GPU memory runs out in a CUDA call',
      comfy('torch.AcceleratorError', CUDA_OOM),
      'ComfyUI 显存不足，请减小图片尺寸后重试',
      'out_of_memory',
      [SMALLER],
      `KSampler (3): torch.AcceleratorError: ${CUDA_OOM}`,
    ],
    [
      'ComfyUI that something else killed',
      startFailure(new Error('ComfyUI 被系统或其他程序结束，内存不足时也会这样（信号 SIGKILL）')) as RunError,
      'ComfyUI 被系统或其他程序结束，内存不足时也会这样，请重试',
      'exited',
      [],
      'ComfyUI 被系统或其他程序结束，内存不足时也会这样（信号 SIGKILL）',
    ],
    [
      'its own ComfyUI that the system killed as it started',
      startFailure(new Error('ComfyUI 意外退出，可能是内存不足（信号 SIGKILL）')) as RunError,
      'ComfyUI 意外退出，可能是内存不足，请关闭占用内存的程序后重试',
      'exited',
      [],
      'ComfyUI 意外退出，可能是内存不足（信号 SIGKILL）',
    ],
    [
      'ComfyUI without enough system memory',
      comfy('RuntimeError', CPU_ALLOCATOR),
      '运行 ComfyUI 的电脑系统内存不足，请关闭占用内存的程序后重试',
      'engine_error',
      [],
      `KSampler (3): RuntimeError: ${CPU_ALLOCATOR}`,
    ],
    [
      'ComfyUI that an old driver keeps from starting',
      startFailure(
        new Error(`ComfyUI 已退出（代码 1）\n  File "${HOME}/comfyui/main.py", line 201, in <module>\nRuntimeError: ${OLD_DRIVER}`),
      ) as RunError,
      '显卡驱动版本过低，请更新驱动后重启 ComfyUI',
      'engine_error',
      [],
      `ComfyUI 已退出（代码 1）\n  File "main.py", line 201, in <module>\nRuntimeError: ${OLD_DRIVER}`,
    ],
    [
      'ComfyUI with a file cut short',
      comfy(
        'ValueError',
        `The safetensors header is incomplete.\n\nFile path: ${MODELS}/checkpoints/juggernaut.safetensors\n\nThe safetensors file is corrupt/incomplete. Check the file size and make sure you have copied/downloaded it correctly.`,
        { node_id: '4', node_type: 'CheckpointLoaderSimple' },
      ),
      '模型文件「juggernaut.safetensors」不完整或已损坏，请重新下载',
      'model',
      [],
      'CheckpointLoaderSimple (4): ValueError: The safetensors header is incomplete.\n\nFile path: juggernaut.safetensors\n\nThe safetensors file is corrupt/incomplete. Check the file size and make sure you have copied/downloaded it correctly.',
    ],
    [
      'ComfyUI for a reason not known here',
      comfy('PermissionError', `[Errno 13] Permission denied: '${HOME}/ComfyUI/temp/x.png'`, { node_id: '9', node_type: 'SaveImage' }),
      'ComfyUI 的节点「SaveImage」出错，没有完成这次生成',
      'engine_error',
      [],
      "SaveImage (9): PermissionError: [Errno 13] Permission denied: 'x.png'",
    ],
    [
      'a ComfyUI node that repeats the prompt it was given',
      comfy('ValueError', `Unknown wildcard in: ${PROMPT}`, { node_id: '7', node_type: 'WildcardPrompt' }),
      'ComfyUI 的节点「WildcardPrompt」出错，没有完成这次生成',
      'engine_error',
      [],
      'WildcardPrompt (7): ValueError: Unknown wildcard in: …',
    ],
    // The diffusers server, whose words are its libraries' (python/said.py).
    [
      'Diffusers without enough GPU memory',
      diffusers('out_of_memory', OOM, { placed: 'gpu' }),
      '显存不足',
      'out_of_memory',
      ['改用省显存模式（较慢）后重试', SMALLER],
      OOM,
    ],
    [
      'Diffusers whose GPU memory runs out in a library',
      diffusers('error', 'RuntimeError: cuBLASLt: CUDA_ERROR_OUT_OF_MEMORY'),
      '显存不足',
      'out_of_memory',
      [SMALLER],
      'RuntimeError: cuBLASLt: CUDA_ERROR_OUT_OF_MEMORY',
    ],
    [
      'stable-diffusion.cpp that something else killed',
      sdcppEnded('stable-diffusion.cpp 被系统或其他程序结束，内存不足时也会这样（信号 SIGKILL）'),
      'stable-diffusion.cpp 被系统或其他程序结束，内存不足时也会这样，请重试',
      'exited',
      [],
      'stable-diffusion.cpp 被系统或其他程序结束，内存不足时也会这样（信号 SIGKILL）',
    ],
    [
      'stable-diffusion.cpp that the system killed',
      sdcppEnded('stable-diffusion.cpp 意外退出，可能是内存不足（信号 SIGKILL）'),
      'stable-diffusion.cpp 意外退出，可能是内存不足：关闭其他程序后重试',
      'exited',
      [],
      'stable-diffusion.cpp 意外退出，可能是内存不足（信号 SIGKILL）',
    ],
    [
      'Diffusers that the system killed',
      diffusers('exited', 'diffusers 意外退出，可能是内存不足（信号 SIGKILL）'),
      'Diffusers 本地引擎意外退出，可能是内存不足，请关闭占用内存的程序后重试',
      'exited',
      [],
      'diffusers 意外退出，可能是内存不足（信号 SIGKILL）',
    ],
    [
      'Diffusers without enough system memory',
      diffusers('model', `RuntimeError: ${CPU_ALLOCATOR}`),
      '系统内存不足，请关闭占用内存的程序后重试',
      'engine_error',
      [],
      `RuntimeError: ${CPU_ALLOCATOR}`,
    ],
    [
      'Diffusers on a card its PyTorch lacks',
      diffusers('error', `AcceleratorError: ${NO_KERNEL}`),
      '「Diffusers 运行环境」的 PyTorch 版本不支持这张显卡',
      'engine_error',
      [],
      `AcceleratorError: ${NO_KERNEL}`,
    ],
    [
      'Diffusers with a file cut short',
      diffusers(
        'model',
        `OSError: Unable to load weights from checkpoint file for '${MODELS}/flux1-dev.safetensors'\nSafetensorError: Error while deserializing header: incomplete metadata, file not fully covered`,
      ),
      '模型文件「flux1-dev.safetensors」不完整或已损坏，请重新下载',
      'model',
      [],
      "OSError: Unable to load weights from checkpoint file for 'flux1-dev.safetensors'\nSafetensorError: Error while deserializing header: incomplete metadata, file not fully covered",
    ],
    [
      'Diffusers for a reason not known here',
      diffusers('error', `OSError: 401 Client Error, token=hf_abcDEF123, cache ${HOME}`),
      '「Diffusers 本地引擎」没有完成这次生成',
      'engine_error',
      [],
      'OSError: 401 Client Error, token=••••, cache <folder>',
    ],
  ])('%s', async (_, error, message, code, fixes, said) => {
    const failure = await shown(error)
    expect(failure).toMatchObject({ message, code, detail: said })
    expect(failure.fixes.map((fix) => fix.label)).toEqual(fixes)
    expect(`${failure.message}\n${failure.detail}`).not.toMatch(/\bada\b|Lee|0f3c|hf_abc/)
  })
})
