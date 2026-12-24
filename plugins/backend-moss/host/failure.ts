/**
 * What moss-server says went wrong, as one sentence that names the file or size it is about, and the code the app acts
 * on. The wordings are MossInfer 2.3.1's. One that is not known here gets a sentence that says no more than its code
 * does, never a guess: the engine's own words go along with the error (`said`).
 */
import { basename } from 'node:path'
import { EngineError } from './engine.ts'
import type { EngineParams } from './request.ts'

/** The app's names of the engine's tiers. */
const TIERS: Record<string, string> = { reference: '最高', high: '高', turbo: '极速' }

/** The files a request has the engine read: the model's, its LoRAs and its control adapter. */
function filesOf({ load, generate }: EngineParams): string[] {
  const loras = (generate['loras'] as { path: string }[]).map((l) => l.path)
  const adapter = (generate['control'] as { adapter: string } | undefined)?.adapter
  return [load['dit_file'], load['text_encoder_file'], load['vae_file'], ...loras, adapter, load['model']].filter(
    (f): f is string => typeof f === 'string',
  )
}

/** The name of the one of `files` that `said` is about, or of the file in it, when it is a folder. */
function fileIn(said: string, files: string[]): string | undefined {
  const file = files.find((f) => said.includes(f))
  if (file === undefined) return
  const within = /^[\\/][^:"'\n]*?\.(?:safetensors|json)/.exec(said.slice(said.indexOf(file) + file.length))
  return basename(file + (within?.[0] ?? ''))
}

/** A driver or a card the engine does not run on, in its probe's words; undefined for anything else. */
export function unsupportedCard(said: string): string | undefined {
  const driver = /needs CUDA ([\d.]+) or newer(?: \(Linux >= ([\d.]+), Windows >= ([\d.]+)\))?/.exec(said)
  if (driver) {
    const release = process.platform === 'win32' ? driver[3] : driver[2]
    return `显卡驱动版本过低：MOSS 本地引擎需要${release ? ` ${release} 或更高版本的驱动` : `支持 CUDA ${driver[1]} 的驱动`}`
  }
  if (said.includes('no NVIDIA driver is loaded')) return '没有检测到 NVIDIA 显卡驱动，请安装后重试'
  if (/compute capability [\d.]+ is below|no kernel image for compute capability|Volta needs a CUDA 12 build/.test(said))
    return 'MOSS 本地引擎的当前版本不支持这张显卡'
}

function tierRefusal(said: string, tier: unknown): string {
  if (said.startsWith('runtime LoRAs')) return '当前显卡不能在「极速」质量下使用 LoRA，请移除 LoRA 或更换模型'
  const asked = TIERS[String(tier)] ?? String(tier)
  const wanted = /use reference or high/.test(said) ? '「高」或「最高」' : /use tier (reference|high|turbo)/.exec(said)?.[1]
  const change = !wanted ? '请更改质量' : `请把质量改为${TIERS[wanted] ? `「${TIERS[wanted]}」` : wanted}`
  return `这个模型在当前显卡上不支持「${asked}」质量，${change}`
}

function memory(said: string): { code: string; message: string } {
  const [needed, available] = [/needs (?:a )?([\d.]+) GiB/, /(?:only|over the) ([\d.]+) GiB/].map((r) => r.exec(said)?.[1])
  const amounts = needed && available ? `：至少需要 ${needed} GB，可用 ${available} GB` : ''
  // The computer's own memory, pinned by CUDA or not, which none of the app's fixes for the GPU's would free: it is no
  // `out_of_memory`.
  if (/host memory|host budget|cudaHost/.test(said))
    return { code: 'engine_error', message: `系统内存不足${amounts}，请关闭占用内存的程序后重试` }
  return { code: 'out_of_memory', message: `显存不足${amounts}` }
}

/** What a size the engine refuses should be; undefined when `said` is of something else. */
function sizeRule(said: string): string | undefined {
  if (said.startsWith('Height and width must be positive multiples of 16')) return '宽和高必须是 16 的倍数'
  const side = /^Height and width must be at most (\d+)/.exec(said)?.[1]
  if (side) return `宽和高最大 ${side}`
  if (said.startsWith('Image size must be at most 4.2 megapixels')) return '最大 420 万像素，例如 2048×2048'
}

function fileProblem(said: string, asked: EngineParams): string | undefined {
  const name = fileIn(said, filesOf(asked))
  const file = name ? `「${name}」` : ''
  if (/truncated file\?|file too small for/.test(said) || (name && said.includes('short read'))) return `模型文件${file}不完整，请重新下载`
  if (/not a readable image file|image file larger than/.test(said)) return '无法读取输入图片，请换一张'
  if (/file not found: |no such file|control adapter not found: |cannot open/.test(said))
    return `无法读取文件${file}，请确认它没有被移动或删除`
  if (said.startsWith('mi::lora: ')) {
    const loras = asked.generate['loras'] as { path: string }[]
    const lora = file || (loras.length === 1 ? `「${basename(loras[0]!.path)}」` : '')
    return /no tensor applies to this model|no module '|' is \[\d+, \d+\], got/.test(said)
      ? `LoRA${lora}不适用于这个模型，请移除它`
      : `无法使用 LoRA${lora}，请移除它或更换`
  }
  if (said.includes('is not a supported MOSS-Image')) return `${file || '这个文件'}不是 MOSS-Image 可用的模型文件，请更换模型`
  if (said.startsWith('the loaded DiT is NVFP4'))
    return `模型「${basename(String(asked.load['dit_file']))}」是 NVFP4 格式，只能在 RTX 50 系列显卡上运行，请换用 INT8 版本`
}

/** What a refusal that is not known here says: the engine's words for it stay in English behind the run's 详情. */
export const REFUSED = '「MOSS 本地引擎」不接受当前的设置'

const BY_CODE: Record<string, string> = {
  busy: 'MOSS 本地引擎正忙，请稍后重试',
  cuda: '显卡运行出错，MOSS 本地引擎将重新启动，请重试',
  exited: 'MOSS 本地引擎意外退出，请重试',
  invalid_argument: REFUSED,
  invalid_params: REFUSED,
  not_supported: REFUSED,
  start: 'MOSS 本地引擎无法启动，请在「引擎与平台」中检查',
}

/** The failure the engine told as `code` and `said` when it was asked for `asked`; `otherwise` for one not known here. */
export function explain(
  code: string,
  said: string,
  asked: EngineParams,
  otherwise = '「MOSS 本地引擎」没有完成这次生成',
): { code: string; message: string } {
  // The app's own first line says how the engine ended; the lines below it may be of an earlier run.
  if (/^.*可能是内存不足/.test(said))
    return { code: 'exited', message: 'MOSS 本地引擎意外退出，可能是内存不足，请关闭占用内存的程序后重试' }
  if (/^.*被系统或其他程序结束/.test(said))
    return { code: 'exited', message: 'MOSS 本地引擎被系统或其他程序结束，内存不足时也会这样，请重试' }
  if (code === 'exited') return { code, message: BY_CODE['exited']! }
  // CUDA running out while it makes the picture is a `cuda` error like any other.
  if (code === 'out_of_memory' || /out of memory|OUT_OF_MEMORY|OutOfMemory/.test(said)) return memory(said)
  const rule = sizeRule(said)
  if (rule) return { code, message: `MOSS 不支持 ${String(asked.generate['width'])}×${String(asked.generate['height'])}：${rule}` }
  const known = unsupportedCard(said) ?? fileProblem(said, asked)
  if (known) return { code, message: known }
  // Every refusal of a tier names it, as MossStudio tells them; a file's path may too, so files come first.
  if (/\btier\b/i.test(said)) return { code: 'incompatible_tier', message: tierRefusal(said, asked.load['tier']) }
  return { code, message: BY_CODE[code] ?? otherwise }
}

/** `error` as the app shows it when it is the engine's, which carries its own words along. */
export function told(error: unknown, asked: EngineParams): unknown {
  if (!(error instanceof EngineError)) return error
  const { code, message } = explain(error.code, error.message, asked)
  return Object.assign(new EngineError(code, message), { said: error.message })
}
