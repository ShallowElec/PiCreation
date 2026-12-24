/**
 * What the WebUI says went wrong, as one sentence for the user and the code the app acts on. A run fails with the
 * exception that ended it (`handle_exception` in A1111's and Forge's modules/api/api.py), so the wordings are mostly
 * those of PyTorch and safetensors. One that is not known here gets the general sentence, never a guess: the WebUI's own
 * words go along with the error (`said`).
 */

export interface Answer {
  /** The exception's class, such as `OutOfMemoryError`. */
  type: string
  said: string
}

/** What a field the WebUI refuses is and why, without the `input` it echoes. */
const refused = (field: { loc?: unknown[]; msg?: unknown }) => `${(field.loc ?? []).join('.')}: ${String(field.msg)}`

/**
 * The words of an error answer of `status`: its exception and what that said, or the fields it refuses. Its `body` and
 * the fields' `input` are left out, as they hold the prompt and the pictures sent; an answer that is no JSON, as a
 * proxy's, is kept whole.
 */
export function answerOf(status: number, text: string): Answer {
  let answer: { error?: unknown; errors?: unknown; detail?: unknown } | null
  try {
    answer = JSON.parse(text) as typeof answer
  } catch {
    return { type: '', said: `HTTP ${status} ${text}`.trim() }
  }
  const { error, errors, detail } = answer ?? {}
  const words = errors || (Array.isArray(detail) ? detail.map(refused).join('; ') : detail)
  return { type: String(error ?? ''), said: [`HTTP ${status}`, error, words].filter(Boolean).join(' ') }
}

/** The name of the weights file `said` gives the path of. */
const weightsIn = (said: string) => /(?:^|[\\/'"])([^\\/'"\n]+\.(?:safetensors|sft|ckpt|pth?|gguf))/.exec(said)?.[1]

/** What ended a run on `model`, the checkpoint's file; `vae` when it loads a VAE of its own too. */
export function explain({ type, said }: Answer, model: string, vae: boolean): { code: string; message: string } {
  const engine = (message: string) => ({ code: 'engine_error', message })
  if (type === 'MemoryError' || /DefaultCPUAllocator|Unable to allocate .+ for an array/.test(said))
    return engine('运行 WebUI 的电脑系统内存不足，请关闭占用内存的程序后重试')
  if (/out of memory|OUT_OF_MEMORY|OutOfMemory/.test(`${type} ${said}`)) return { code: 'out_of_memory', message: '显存不足' }
  if (/NVIDIA driver on your system is too old/.test(said)) return engine('显卡驱动版本过低，请更新驱动后重启 WebUI')
  if (/no kernel image is available/.test(said)) return engine('WebUI 的 PyTorch 版本不支持这张显卡')
  if (/deserializing header|not a safetensors file|PytorchStreamReader failed|invalid load key/.test(said)) {
    const file = weightsIn(said) ?? (vae ? undefined : model)
    return { code: 'model', message: `${file ? `模型文件「${file}」` : '模型或 VAE 文件'}不完整或已损坏，请重新下载` }
  }
  // Forge tells a checkpoint's family from its tensors, and names no file when it knows none like it.
  if (/Failed to recognize model type!/.test(said))
    return { code: 'model', message: `Forge 不支持模型「${model}」，或文件不完整，请更换模型` }
  if (/Error\(s\) in loading state_dict for (?!Autoencoder)/.test(said))
    return { code: 'model', message: `WebUI 无法加载模型「${model}」，请更换模型` }
  return engine('「AUTOMATIC1111 / Forge」没有完成这次生成')
}
