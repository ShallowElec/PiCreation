/**
 * What the server (python/server.py) says went wrong, as one sentence that names the file or size it is about, and the
 * code and fix the app acts on. The wordings are those of the versions python/uv.lock pins: diffusers 0.43, transformers
 * 5.24, PyTorch 2.14 and safetensors 0.8. One that is not known here gets a sentence that says no more than its code
 * does, never a guess: the server's own words go along with the error (`said`).
 */
import { basename } from 'node:path'
import type { PluginFix, RunError } from '@picreation/plugin-api'

/**
 * For each placement the server reports with running out of memory, the `vram` mode that rules it out: `low` keeps
 * the whole pipeline off the GPU, `lowest` every whole model. A run already layer by layer has no mode left that helps.
 */
const RULE_OUT: Record<string, PluginFix> = {
  gpu: { label: '改用省显存模式（较慢）后重试', setting: 'vram', value: 'low' },
  model: { label: '改用最低显存模式（很慢）后重试', setting: 'vram', value: 'lowest' },
}

interface Known {
  code: string
  message: string
}

const engine = (message: string): Known => ({ code: 'engine_error', message })

/**
 * The computer's own memory, which none of the app's fixes for the GPU's would free: Python's, NumPy's and PyTorch's
 * words, and the system's numbers for a file it cannot map, whose words are in its language (1455 is Windows' paging file).
 */
const SYSTEM_MEMORY =
  /(?<!\w)MemoryError\b|DefaultCPUAllocator|Unable to allocate .+ for an array|(?:os error|Errno) 12\b|(?:os error|WinError) 1455\b/

/** A weights file that is not whole; the last is what diffusers says of a Git LFS pointer in place of one. */
const BROKEN = /Error while deserializing|PytorchStreamReader failed|invalid load key|without having git-lfs installed/

/** Weights that are not of the model they are loaded into. */
const MISMATCH = /Error\(s\) in loading state_dict|expected shape .+ but got|in the checkpoint but shape/

/** What the server says of a file it lacks: the file's name and folder, or its folder and name. */
const LACKS = /no file named (\S+?),?(?: or \S+?,)? found in directory (.+?)\.?$/m
const LACKS_PART = /^(?:\w+: )?(.+) does not appear to have a file named (\S+) which is required/m

/** The part of a pipeline that a single file holds no weights for, by diffusers' or transformers' class of it. */
const partOf = (cls: string) => (cls.startsWith('Autoencoder') ? ' VAE' : /T5|CLIP|Text/.test(cls) ? '文本编码器' : ` ${cls}`)

/** What went wrong with the model at `path`; undefined when `said` is of something else. */
function modelProblem(said: string, path: string): string | undefined {
  const name = basename(path)
  /** `file` as its folder in the model's has it, such as `vae/config.json`: several there have the same name. */
  const inModel = (file: string) => (file.startsWith(path) ? file.slice(path.length + 1).replaceAll('\\', '/') : basename(file))
  if (BROKEN.test(said)) {
    const at = said.indexOf(path)
    const inside = at < 0 ? undefined : /^[\\/][^:"'\n]+?\.(?:safetensors|bin)/.exec(said.slice(at + path.length))?.[0]
    return `${inside ? `模型「${name}」的文件「${inModel(path + inside)}」` : `模型文件「${name}」`}不完整或已损坏，请重新下载`
  }
  const [, file, folder] = LACKS.exec(said) ?? []
  const [, whole, part] = LACKS_PART.exec(said) ?? []
  const lacking = file ? `${folder}/${file}` : part && `${whole}/${part}`
  if (lacking) return `模型「${name}」缺少文件「${inModel(lacking)}」，请重新下载`
  const component = /Failed to load (\w+)\. Weights for this component appear to be missing/.exec(said)?.[1]
  if (component) return `模型文件「${name}」里没有${partOf(component)}，请更换模型`
  // A single file has no configs of its own, which diffusers fetches once.
  if (/couldn't connect to 'https?:|check your internet connection|specific connection error when trying to load/.test(said))
    return `无法从 Hugging Face 下载模型「${name}」需要的配置文件，请检查网络后重试`
  if (MISMATCH.test(said)) return `Diffusers 不支持模型「${name}」，请更换模型`
}

function loraProblem(said: string, name: string): string {
  if (BROKEN.test(said)) return `LoRA「${name}」不完整或已损坏，请重新下载`
  if (MISMATCH.test(said) || /not found in the base model/.test(said)) return `LoRA「${name}」不适用于这个模型，请移除它`
  return `无法使用 LoRA「${name}」，请移除它或更换`
}

const BY_CODE: Record<string, Known> = {
  busy: engine('Diffusers 本地引擎正忙，请稍后重试'),
  cancelled: engine('Diffusers 本地引擎取消了这次生成'),
  encode: { code: 'io', message: '无法编码视频，请重试' },
  exited: { code: 'exited', message: 'Diffusers 本地引擎意外退出，请重试' },
  no_gpu: { code: 'cuda', message: '没有可用的 NVIDIA 显卡，或驱动过旧' },
  start: engine('Diffusers 本地引擎无法启动，请在「引擎与平台」中检查'),
}

/** The failure the server told as `code` and `said`, with its `data`, when it was asked for `params`. */
function explain(code: string, said: string, data: Record<string, unknown>, params: Record<string, unknown>): Known {
  if (code === 'studio') return engine(said)
  if (code === 'too_large') {
    // To the nearest GB, halves up, as the server's placement.gb says them in its own message.
    const gb = (bytes: unknown) => Math.floor(Number(bytes) / 2 ** 30 + 0.5)
    const run = `${Number(data['width'])}×${Number(data['height'])}、${Number(data['frames'])} 帧`
    const message = `这个模型在 ${run}时需要约 ${gb(data['needed'])} GB 显存，这块显卡只有 ${gb(data['total'])} GB`
    return { code: 'out_of_memory', message }
  }
  // The app's own first line says how it ended; its last lines below may be of an earlier run, so they say nothing certain.
  if (/^.*可能是内存不足/.test(said))
    return { code: 'exited', message: 'Diffusers 本地引擎意外退出，可能是内存不足，请关闭占用内存的程序后重试' }
  if (/^.*被系统或其他程序结束/.test(said))
    return { code: 'exited', message: 'Diffusers 本地引擎被系统或其他程序结束，内存不足时也会这样，请重试' }
  if (code === 'exited') return BY_CODE['exited']!
  if (SYSTEM_MEMORY.test(said)) return engine('系统内存不足，请关闭占用内存的程序后重试')
  if (code === 'out_of_memory' || /out of memory|OUT_OF_MEMORY|OutOfMemory/.test(said))
    return { code: 'out_of_memory', message: '显存不足' }
  if (said.includes('no kernel image is available')) return engine('「Diffusers 运行环境」的 PyTorch 版本不支持这张显卡')
  // The server names the LoRA first.
  if (code === 'lora') return { code: 'model', message: loraProblem(said, said.slice(0, said.indexOf(': '))) }
  const size = /`height` and `width` have to be divisible by (\d+) but are (\d+) and (\d+)/.exec(said)
  if (size) return engine(`Diffusers 不支持 ${size[3]}×${size[2]}：宽和高必须是 ${size[1]} 的倍数`)
  const model = (params['model'] as { path: string } | undefined)?.path
  const problem = model === undefined ? undefined : modelProblem(said, model)
  if (problem) return { code: 'model', message: problem }
  if (code === 'model') return { code, message: `Diffusers 无法加载模型${model === undefined ? '' : `「${basename(model)}」`}` }
  return BY_CODE[code] ?? engine('「Diffusers 本地引擎」没有完成这次生成')
}

/**
 * A server error, with its `data`, as the run of `params` fails with it: in words for the user, with its code, and when
 * the GPU ran out of memory with the `vram` mode that rules out how the server had `placed` the model as its fix. A mode
 * that would place it the same way would load it again only to run out of memory again. A video the server refused as too
 * large for the GPU however placed fails as out of memory too, without a mode to try, so that the app offers its own
 * fixes: a smaller size, a shorter video.
 */
export function runError(code: string, said: string, data: Record<string, unknown> = {}, params: Record<string, unknown> = {}): RunError {
  const { message, ...known } = explain(code, said, data, params)
  const placed = data['placed']
  const fix = code === 'out_of_memory' && typeof placed === 'string' && Object.hasOwn(RULE_OUT, placed) ? RULE_OUT[placed] : undefined
  return Object.assign(new Error(message), { ...known, fixes: fix ? [fix] : [], said })
}
